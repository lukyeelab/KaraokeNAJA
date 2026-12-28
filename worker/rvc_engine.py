"""RVC v2 Voice Cloning Engine wrapper powered by Applio CLI (`worker/applio/core.py`).

Supports:
- Importing existing RVC v2 `.pth` (+ optional `.index`) models for instant use
- Training custom personal voice models from 5-15 min clean voice datasets on GTX 1060 6GB (or 12GB)
- Converting an entire separated `vocals` stem into a personal AI voice (`vocals_voice_{voice_id}.flac`)
- Mixing `vocals_voice + guitar + drums + others` into a full downloadable studio cover (MP3 320k / FLAC)
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from audio_fetcher import probe_duration_sec
from config import AudioFormat, WorkerConfig, resolve_binary
from drive_uploader import upload_voice_model_to_drive
from stem_separator import FORMAT_SPEC, release_gpu_memory
from vocal_postprocess import match_vocal_loudness_and_mix

VOICE_ID_RE = re.compile(r"^[a-z0-9_-]{2,48}$")
COVER_ID_RE = re.compile(r"^[a-z0-9_-]{2,64}$")
EPOCH_RE = re.compile(r"Epoch\s*[:=]?\s*(\d+)", re.IGNORECASE)
_META_LOCK = threading.RLock()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _has_clean_dataset(vdir: Path) -> bool:
    clean_dir = vdir / "dataset_clean"
    return clean_dir.exists() and any(clean_dir.glob("*.wav"))


def _has_extracted_features(applio_log_dir: Path) -> bool:
    sliced = applio_log_dir / "sliced_audios"
    extracted = applio_log_dir / "extracted"
    f0 = applio_log_dir / "f0"
    filelist = applio_log_dir / "filelist.txt"
    return (
        sliced.exists()
        and any(sliced.glob("*.wav"))
        and extracted.exists()
        and any(extracted.iterdir())
        and f0.exists()
        and any(f0.iterdir())
        and filelist.exists()
        and filelist.stat().st_size > 0
    )


def _has_studio_cleaned_dataset(vdir: Path) -> dict[str, Any] | None:
    studio_dir = vdir / "dataset_studio"
    marker = studio_dir / ".done.json"
    if not studio_dir.exists() or not marker.exists() or not any(studio_dir.glob("*.wav")):
        return None
    data = _read_json_with_retry(marker)
    if isinstance(data, dict) and data.get("ok"):
        return data
    return None


def _format_eta_th(remaining_sec: float) -> str:
    rem = max(0, int(remaining_sec))
    if rem < 60:
        return "< 1 นาที"
    mins = (rem + 30) // 60
    if mins < 60:
        return f"~{mins} นาที"
    hours = mins // 60
    rem_mins = mins % 60
    if rem_mins == 0:
        return f"~{hours} ชม."
    return f"~{hours} ชม. {rem_mins} นาที"


def validate_voice_id(voice_id: str) -> str:
    cleaned = voice_id.strip().lower()
    if not VOICE_ID_RE.match(cleaned) or ".." in cleaned:
        raise ValueError("Invalid voice_id")
    return cleaned


def validate_cover_id(cover_id: str) -> str:
    cleaned = cover_id.strip().lower()
    if not COVER_ID_RE.match(cleaned) or ".." in cleaned:
        raise ValueError("Invalid cover_id")
    return cleaned


def slugify_voice_id(name: str) -> str:
    ascii_part = re.sub(r"[^a-z0-9]+", "_", name.strip().lower()).strip("_")
    prefix = ascii_part[:24] if len(ascii_part) >= 2 else "voice"
    suffix = uuid.uuid4().hex[:6]
    return f"{prefix}_{suffix}"


def _meta_path(config: WorkerConfig, voice_id: str) -> Path:
    return config.voices_dir / validate_voice_id(voice_id) / "meta.json"


def _read_json_with_retry(path: Path, attempts: int = 6) -> dict[str, Any] | None:
    for attempt in range(attempts):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (PermissionError, OSError):
            if attempt + 1 < attempts:
                time.sleep(0.03 * (attempt + 1))
                continue
            return None
        except Exception:
            return None
    return None


def read_voice_meta(config: WorkerConfig, voice_id: str) -> dict[str, Any] | None:
    p = _meta_path(config, voice_id)
    with _META_LOCK:
        if not p.exists():
            return None
        return _read_json_with_retry(p)


def write_voice_meta(config: WorkerConfig, voice_id: str, data: dict[str, Any]) -> dict[str, Any]:
    vid = validate_voice_id(voice_id)
    vdir = config.voices_dir / vid
    vdir.mkdir(parents=True, exist_ok=True)
    now = _now_iso()
    data = {
        "createdAt": data.get("createdAt") or now,
        **data,
        "id": vid,
        "updatedAt": now,
    }
    payload_text = json.dumps(data, ensure_ascii=False, indent=2)
    target = vdir / "meta.json"

    with _META_LOCK:
        tmp = vdir / f"meta.{uuid.uuid4().hex[:6]}.tmp"
        try:
            tmp.write_text(payload_text, encoding="utf-8")
            last_exc: Exception | None = None
            replaced = False
            for attempt in range(12):
                try:
                    tmp.replace(target)
                    replaced = True
                    break
                except (PermissionError, OSError) as exc:
                    last_exc = exc
                    time.sleep(0.05 * (attempt + 1))

            if not replaced:
                for attempt in range(5):
                    try:
                        target.write_text(payload_text, encoding="utf-8")
                        replaced = True
                        break
                    except (PermissionError, OSError) as exc:
                        last_exc = exc
                        time.sleep(0.1 * (attempt + 1))

            if not replaced and last_exc is not None:
                raise last_exc
        finally:
            try:
                tmp.unlink(missing_ok=True)
            except Exception:
                pass

    return data


def update_voice_meta(config: WorkerConfig, voice_id: str, **patch: Any) -> dict[str, Any]:
    with _META_LOCK:
        cur = read_voice_meta(config, voice_id) or {"id": voice_id, "createdAt": _now_iso()}
        cur.update(patch)
        return write_voice_meta(config, voice_id, cur)


def _is_applio_2026_layout(applio_dir: Path) -> bool:
    return (applio_dir / "backend" / "infer" / "infer.py").exists()


def _find_rmvpe_path(applio_dir: Path) -> Path | None:
    for p in (
        applio_dir / "models" / "predictors" / "rmvpe.pt",
        applio_dir / "rvc" / "models" / "predictors" / "rmvpe.pt",
        applio_dir / "assets" / "rmvpe" / "rmvpe.pt",
    ):
        if p.exists() and p.stat().st_size > 0:
            return p
    return None


def _find_contentvec_dir(applio_dir: Path) -> Path | None:
    for d in (
        applio_dir / "models" / "embedders" / "contentvec",
        applio_dir / "rvc" / "models" / "embedders" / "contentvec",
    ):
        if d.exists() and ((d / "model.safetensors").exists() or (d / "pytorch_model.bin").exists()):
            return d
    return None


def _ensure_applio_prerequisites(config: WorkerConfig) -> None:
    """Self-heals missing Applio base models (`rmvpe.pt` / `contentvec`) on both Applio 2026 and legacy layouts."""
    core_py = config.applio_dir / "core.py"
    if not core_py.exists():
        return
    if _find_rmvpe_path(config.applio_dir) is not None and _find_contentvec_dir(config.applio_dir) is not None:
        return

    if _is_applio_2026_layout(config.applio_dir):
        cmd = [
            sys.executable,
            str(core_py),
            "prerequisites",
            "--pretraineds-hifigan",
            "--models",
            "--no-exe",
        ]
    else:
        cmd = [
            sys.executable,
            str(core_py),
            "prerequisites",
            "--models",
            "True",
            "--exe",
            "False",
        ]

    print(f"[RVC] Downloading missing Applio base models (rmvpe/contentvec): {' '.join(cmd)}", flush=True)
    res = subprocess.run(
        cmd,
        cwd=str(config.applio_dir),
        env=_applio_env(config),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        timeout=600,
    )
    if res.returncode != 0:
        print(
            f"[WARN] Applio prerequisites returned rc={res.returncode}: {(res.stderr or res.stdout or '')[-300:]}",
            file=sys.stderr,
            flush=True,
        )


def is_rvc_available(config: WorkerConfig) -> dict[str, Any]:
    core_py = config.applio_dir / "core.py"
    is_new_layout = _is_applio_2026_layout(config.applio_dir)
    required_mods = (
        ("faiss", "librosa", "transformers", "scipy", "soxr", "click")
        if is_new_layout
        else ("faiss", "librosa", "transformers", "scipy")
    )
    missing: list[str] = []
    for mod in required_mods:
        try:
            __import__(mod)
        except Exception:
            missing.append(mod)

    rmvpe_ready = _find_rmvpe_path(config.applio_dir) is not None
    try:
        import audio_separator  # noqa: F401

        uvr_cleanup_ready = True
    except Exception:
        uvr_cleanup_ready = False

    return {
        "ready": core_py.exists() and len(missing) == 0,
        "applioInstalled": core_py.exists(),
        "applioLayout": "backend_2026" if is_new_layout else "rvc_legacy",
        "rmvpeReady": rmvpe_ready,
        "uvrCleanupReady": uvr_cleanup_ready,
        "missingPackages": missing,
        "vramProfile": config.vram_profile,
        "recommendedBatchSize": 8 if config.vram_profile == "12gb" else 4,
    }


def list_voices(config: WorkerConfig) -> list[dict[str, Any]]:
    voices: list[dict[str, Any]] = []
    if not config.voices_dir.exists():
        return voices
    with _META_LOCK:
        for child in config.voices_dir.iterdir():
            if not child.is_dir():
                continue
            meta_file = child / "meta.json"
            if not meta_file.exists():
                continue
            meta = _read_json_with_retry(meta_file)
            if meta is None:
                continue
            meta["hasPth"] = (child / "model.pth").exists()
            meta["hasIndex"] = (child / "model.index").exists()
            meta["canResume"] = bool(
                meta.get("status") == "failed"
                and meta.get("source") != "imported"
                and _has_clean_dataset(child)
            )
            voices.append(meta)
    voices.sort(key=lambda item: str(item.get("createdAt") or ""), reverse=True)
    return voices


def recover_interrupted_trainings(config: WorkerConfig) -> int:
    """Marks any voice left in `training` status after a worker restart as resumable `failed`."""
    recovered = 0
    if not config.voices_dir.exists():
        return 0
    for child in config.voices_dir.iterdir():
        if not child.is_dir():
            continue
        meta_file = child / "meta.json"
        if not meta_file.exists():
            continue
        with _META_LOCK:
            meta = _read_json_with_retry(meta_file)
            if not meta or meta.get("status") != "training":
                continue
            vid = str(meta.get("id") or child.name)
            try:
                update_voice_meta(
                    config,
                    vid,
                    status="failed",
                    stage="การเทรนถูกขัดจังหวะ (Worker รีสตาร์ท)",
                    errorMessage="ไฟล์เสียงและจุดเซฟล่าสุดยังอยู่ครบ กด 'เทรนต่อจากไฟล์เดิม' เพื่อเทรนต่อได้ทันที",
                )
                recovered += 1
            except Exception:
                continue
    return recovered


def sync_voice_model_to_drive(config: WorkerConfig, voice_id: str) -> dict[str, Any]:
    vid = validate_voice_id(voice_id)
    vdir = config.voices_dir / vid
    meta = read_voice_meta(config, vid)
    if not meta:
        raise FileNotFoundError(f"ไม่พบข้อมูลโมเดลเสียง {vid}")
    if not (vdir / "model.pth").exists():
        raise FileNotFoundError(f"ไม่พบไฟล์ model.pth ของ {vid}")
    backup = upload_voice_model_to_drive(config, vid, vdir, meta)
    return update_voice_meta(config, vid, driveBackup=backup)


def import_voice_model(
    config: WorkerConfig,
    name: str,
    pth_bytes: bytes,
    pth_filename: str,
    index_bytes: bytes | None = None,
    index_filename: str | None = None,
) -> dict[str, Any]:
    if not pth_bytes:
        raise ValueError("ไฟล์โมเดล .pth ว่างเปล่า")
    if not pth_filename.lower().endswith(".pth"):
        raise ValueError("กรุณาอัปโหลดไฟล์นามสกุล .pth สำหรับโมเดล RVC v2")

    display_name = name.strip() or Path(pth_filename).stem
    voice_id = slugify_voice_id(display_name)
    vdir = config.voices_dir / voice_id
    vdir.mkdir(parents=True, exist_ok=True)

    (vdir / "model.pth").write_bytes(pth_bytes)
    has_index = False
    if index_bytes and index_filename and index_filename.lower().endswith(".index"):
        (vdir / "model.index").write_bytes(index_bytes)
        has_index = True

    meta = {
        "id": voice_id,
        "name": display_name[:60],
        "status": "ready",
        "source": "imported",
        "hasPth": True,
        "hasIndex": has_index,
        "sampleRate": 40000,
        "epochs": 0,
        "datasetDurationSec": 0.0,
        "progressPct": 100,
        "stage": "พร้อมใช้งาน!",
        "errorMessage": None,
        "createdAt": _now_iso(),
    }
    saved = write_voice_meta(config, voice_id, meta)
    if config.gas_webapp_url and config.gas_shared_secret:
        try:
            saved = sync_voice_model_to_drive(config, voice_id)
        except Exception as drive_exc:
            saved = update_voice_meta(
                config,
                voice_id,
                driveBackup={"error": str(drive_exc)[:300]},
            )
    return saved


def delete_voice_model(config: WorkerConfig, voice_id: str) -> bool:
    vid = validate_voice_id(voice_id)
    vdir = config.voices_dir / vid
    existed = vdir.exists()
    if existed:
        shutil.rmtree(vdir, ignore_errors=True)
    applio_log_dir = config.applio_dir / "logs" / vid
    if applio_log_dir.exists():
        shutil.rmtree(applio_log_dir, ignore_errors=True)
    return existed


def prepare_training_dataset(
    config: WorkerConfig,
    voice_id: str,
    uploaded_files: list[tuple[str, bytes]],
    sample_rate: int = 40000,
) -> tuple[Path, float]:
    vid = validate_voice_id(voice_id)
    vdir = config.voices_dir / vid
    raw_dir = vdir / "dataset_raw"
    clean_dir = vdir / "dataset_clean"
    raw_dir.mkdir(parents=True, exist_ok=True)
    clean_dir.mkdir(parents=True, exist_ok=True)

    ffmpeg = resolve_binary("ffmpeg")
    total_sec = 0.0
    valid_count = 0
    skipped_silent = 0

    import numpy as np
    import soundfile as sf

    for idx, (orig_name, content) in enumerate(uploaded_files):
        if not content:
            continue
        ext = Path(orig_name or f"clip_{idx}.wav").suffix.lower() or ".wav"
        if ext not in (".wav", ".mp3", ".m4a", ".flac", ".ogg", ".webm", ".aac", ".opus"):
            ext = ".wav"
        raw_path = raw_dir / f"clip_{idx:03d}{ext}"
        raw_path.write_bytes(content)

        clean_wav = clean_dir / f"clip_{idx:03d}.wav"
        cmd = [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(raw_path),
            "-ac",
            "1",
            "-ar",
            str(sample_rate),
            "-c:a",
            "pcm_s16le",
            str(clean_wav),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if res.returncode == 0 and clean_wav.exists() and clean_wav.stat().st_size > 1000:
            try:
                data, sr_read = sf.read(clean_wav, dtype="float32")
                if data.ndim > 1:
                    data = data.mean(axis=1)
                max_amp = float(np.max(np.abs(data))) if len(data) > 0 else 0.0
                rms = float(np.sqrt(np.mean(data ** 2))) if len(data) > 0 else 0.0
                if max_amp < 0.008 or rms < 0.001:
                    clean_wav.unlink(missing_ok=True)
                    skipped_silent += 1
                    continue
                # Automatically normalize soft audible singing/speech up to -3 dBFS (0.70 peak)
                if max_amp < 0.35:
                    gain = min(20.0, 0.70 / max_amp)
                    boosted = np.clip(data * gain, -0.98, 0.98)
                    sf.write(clean_wav, boosted, sr_read, subtype="PCM_16")
            except Exception:
                pass
            dur = probe_duration_sec(clean_wav)
            total_sec += max(0.0, dur)
            valid_count += 1

    if valid_count == 0 and skipped_silent > 0:
        raise ValueError(
            "ไม่พบเสียงพูดหรือเสียงร้องในไฟล์ที่ส่งมา (เสียงเบามาก/ไม่มีสัญญาณเข้าไมค์) — กรุณาเลือกไมโครโฟนให้ถูกตัว ดูแถบระดับเสียงให้ขยับ และกดฟังตัวอย่างก่อนเริ่มเทรนครับ"
        )

    if valid_count == 0 or total_sec < 10.0:
        raise ValueError(
            f"ไฟล์เสียงไม่เพียงพอสำหรับเทรน (รวมได้ {total_sec:.1f} วินาที — แนะนำเสียงพูด/ร้องชัดๆ ไม่มีดนตรีอย่างน้อย 1–15 นาที)"
        )

    return clean_dir, round(total_sec, 1)


def _ensure_contentvec_safetensors(config: WorkerConfig) -> None:
    """Converts Applio's local contentvec pytorch_model.bin -> model.safetensors once so
    transformers 4.57+ loads ContentVec safely on PyTorch 2.5.1+cu124 without CVE-2025-32434 errors."""
    for cdir in (
        config.applio_dir / "models" / "embedders" / "contentvec",
        config.applio_dir / "rvc" / "models" / "embedders" / "contentvec",
    ):
        bin_path = cdir / "pytorch_model.bin"
        st_path = cdir / "model.safetensors"
        if not bin_path.exists() or st_path.exists():
            continue
        import torch
        from safetensors.torch import save_file

        try:
            sd = torch.load(bin_path, map_location="cpu", weights_only=True)
        except Exception:
            sd = torch.load(bin_path, map_location="cpu", weights_only=False)
        if not isinstance(sd, dict):
            continue
        tensors = {
            str(k): v.detach().cpu().contiguous().clone()
            for k, v in sd.items()
            if isinstance(v, torch.Tensor)
        }
        if not tensors:
            continue
        tmp_path = cdir / "model.safetensors.tmp"
        save_file(tensors, str(tmp_path))
        tmp_path.replace(st_path)


def _gpu_arg() -> str:
    try:
        import torch

        if torch.cuda.is_available():
            return "0"
    except Exception:
        pass
    return "-"


def _applio_env(config: WorkerConfig) -> dict[str, str]:
    env = os.environ.copy()
    cache_root = config.voices_dir.parent
    env["TORCH_HOME"] = str(cache_root / "torch")
    env["HF_HOME"] = str(cache_root / "huggingface")
    env["XDG_CACHE_HOME"] = str(cache_root)
    applio_cfg_dir = cache_root / "applio_config"
    applio_cfg_file = applio_cfg_dir / "config.json"
    if not applio_cfg_file.exists():
        applio_cfg_dir.mkdir(parents=True, exist_ok=True)
        applio_cfg_file.write_text("{}\n", encoding="utf-8")
    env["APPLIO_CONFIG_DIR"] = str(applio_cfg_dir)
    env["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"
    env["PYTHONUTF8"] = "1"
    ffmpeg_dir = str(Path(resolve_binary("ffmpeg")).parent)
    venv_dir = str(Path(sys.executable).parent)
    env["PATH"] = f"{venv_dir};{ffmpeg_dir};{env.get('PATH', '')}"
    return env


def _find_trained_artifacts(applio_log_dir: Path, voice_id: str) -> tuple[Path | None, Path | None]:
    pth_candidates: list[Path] = []
    search_roots = [
        applio_log_dir,
        applio_log_dir.parent,
        applio_log_dir.parent.parent / "assets" / "weights",
    ]
    seen: set[Path] = set()
    for root in search_roots:
        if not root.exists():
            continue
        pattern = "*.pth" if root == applio_log_dir else f"{voice_id}*.pth"
        for p in root.glob(pattern):
            if p in seen or not p.is_file():
                continue
            seen.add(p)
            name_lower = p.name.lower()
            if name_lower.startswith(("g_", "d_", "f0g", "f0d")):
                continue
            pth_candidates.append(p)

    best_pth: Path | None = None
    if pth_candidates:
        exact = [p for p in pth_candidates if p.stem == voice_id]
        if exact:
            best_pth = max(exact, key=lambda p: p.stat().st_mtime)
        else:
            best_pth = max(pth_candidates, key=lambda p: p.stat().st_mtime)

    index_candidates = list(applio_log_dir.glob("*.index")) if applio_log_dir.exists() else []
    best_index = max(index_candidates, key=lambda p: p.stat().st_mtime) if index_candidates else None
    return best_pth, best_index


APPLIO_FAILURE_MARKERS = (
    "failed for model",
    "did you run the preprocessing step",
    "config file not found",
    "no audio files found",
    "out of memory",
    "traceback (most recent call last)",
)


def train_voice_model_sync(
    config: WorkerConfig,
    voice_id: str,
    dataset_dir: Path,
    epochs: int = 150,
    sample_rate: int = 40000,
    batch_size: int | None = None,
    resume_existing: bool = False,
    auto_cleanup: bool = True,
    force_reclean: bool = False,
) -> dict[str, Any]:
    vid = validate_voice_id(voice_id)
    vdir = config.voices_dir / vid
    log_path = vdir / "train.log"
    core_py = config.applio_dir / "core.py"
    if not core_py.exists():
        raise RuntimeError("ยังไม่ได้ติดตั้ง Applio RVC engine ที่ worker/applio")

    _ensure_applio_prerequisites(config)
    _ensure_contentvec_safetensors(config)
    bs = batch_size or (8 if config.vram_profile == "12gb" else 4)
    gpu_arg = _gpu_arg()
    cpu_cores = str(min(4, max(1, os.cpu_count() or 2)))
    env = _applio_env(config)
    applio_log_dir = config.applio_dir / "logs" / vid

    if force_reclean:
        shutil.rmtree(vdir / "dataset_studio", ignore_errors=True)
        shutil.rmtree(applio_log_dir, ignore_errors=True)

    try:
        log_mode = "a" if (resume_existing or force_reclean) else "w"
        with log_path.open(log_mode, encoding="utf-8", errors="replace") as logf:
            if force_reclean:
                logf.write(f"\n\n=== RE-CLEAN & RETRAIN ({_now_iso()}) ===\n")
                logf.flush()
            elif resume_existing:
                logf.write(f"\n\n=== RESUME TRAINING ({_now_iso()}) ===\n")
                logf.flush()

            def _safe_update_meta(**patch: Any) -> None:
                try:
                    update_voice_meta(config, vid, **patch)
                except Exception as meta_exc:
                    logf.write(f"\n[WARN] Non-fatal meta update skipped: {meta_exc}\n")
                    logf.flush()

            def run_step(step_name: str, pct: int, cmd: list[str], parse_epochs: bool = False) -> None:
                _safe_update_meta(status="training", progressPct=pct, stage=step_name, errorMessage=None)
                logf.write(f"\n=== {step_name} ===\n{' '.join(cmd)}\n")
                logf.flush()
                proc = subprocess.Popen(
                    cmd,
                    cwd=str(config.applio_dir),
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                )
                assert proc.stdout is not None
                tail: list[str] = []
                detected_error_line: str | None = None
                train_started_at: float | None = None
                first_ep: int | None = None
                last_reported_ep = -1

                try:
                    for line in proc.stdout:
                        logf.write(line)
                        logf.flush()
                        stripped = line.rstrip()
                        tail.append(stripped)
                        if len(tail) > 40:
                            tail.pop(0)
                        low = stripped.lower()
                        if any(marker in low for marker in APPLIO_FAILURE_MARKERS):
                            detected_error_line = stripped
                        if parse_epochs:
                            m = EPOCH_RE.search(line)
                            if m:
                                ep = min(epochs, max(1, int(m.group(1))))
                                if ep > last_reported_ep:
                                    now_mono = time.monotonic()
                                    if first_ep is None or train_started_at is None:
                                        first_ep = ep
                                        train_started_at = now_mono
                                        stage_text = f"กำลังเทรนโมเดลเสียง (Epoch {ep}/{epochs})"
                                    else:
                                        elapsed = now_mono - train_started_at
                                        sec_per_ep = elapsed / max(1, ep - first_ep)
                                        rem_sec = sec_per_ep * max(0, epochs - ep)
                                        stage_text = (
                                            f"กำลังเทรนโมเดลเสียง (Epoch {ep}/{epochs} • "
                                            f"เหลืออีก {_format_eta_th(rem_sec)})"
                                        )
                                    last_reported_ep = ep
                                    ep_pct = 45 + int((ep / max(1, epochs)) * 47)
                                    _safe_update_meta(
                                        status="training",
                                        progressPct=min(92, ep_pct),
                                        stage=stage_text,
                                    )
                except BaseException:
                    try:
                        proc.terminate()
                        proc.wait(timeout=5)
                    except Exception:
                        try:
                            proc.kill()
                        except Exception:
                            pass
                    raise

                rc = proc.wait()
                if rc != 0 or detected_error_line is not None:
                    err_tail = detected_error_line or " | ".join(tail[-6:])[-420:]
                    raise RuntimeError(f"{step_name} ล้มเหลว: {err_tail[:420]}")

            effective_dataset_dir = dataset_dir
            if auto_cleanup:
                studio_dir = vdir / "dataset_studio"
                done_info = None if force_reclean else _has_studio_cleaned_dataset(vdir)
                if done_info is not None:
                    effective_dataset_dir = studio_dir
                    logf.write(
                        f"Reusing already cleaned studio dataset ({done_info.get('label', 'UVR5')})\n"
                    )
                    logf.flush()
                else:
                    cleaner_py = Path(__file__).resolve().parent / "audio_cleaner.py"
                    uvr_models_dir = config.voices_dir.parent / "uvr_models"
                    run_step(
                        "กำลังล้างเสียงรบกวน & เสียงก้องด้วย UVR5 AI (De-Noise / De-Reverb)",
                        10,
                        [
                            sys.executable,
                            str(cleaner_py),
                            "--input-dir",
                            str(dataset_dir),
                            "--output-dir",
                            str(studio_dir),
                            "--models-dir",
                            str(uvr_models_dir),
                            "--sample-rate",
                            str(sample_rate),
                        ],
                    )
                    done_info = _has_studio_cleaned_dataset(vdir)
                    if done_info is not None:
                        effective_dataset_dir = studio_dir
                        _safe_update_meta(
                            autoCleanup=True,
                            cleanedWith=done_info.get("label") or "UVR5 De-Noise + De-Reverb",
                        )

            skip_prep_extract = (
                resume_existing and not force_reclean and _has_extracted_features(applio_log_dir)
            )
            if skip_prep_extract:
                logf.write(
                    f"Skipping Preprocess & Extract — reusing existing features in logs/{vid}\n"
                )
                logf.flush()
            else:
                # 1. Preprocess dataset
                run_step(
                    "กำลังตัดแบ่งและปรับระดับไฟล์เสียง (Preprocess)",
                    20,
                    [
                        sys.executable,
                        str(core_py),
                        "preprocess",
                        "--model-name",
                        vid,
                        "--dataset-path",
                        str(effective_dataset_dir),
                        "--sample-rate",
                        str(sample_rate),
                        "--cpu-cores",
                        cpu_cores,
                        "--cut-preprocess",
                        "Automatic",
                        "--chunk-len",
                        "3.0",
                        "--overlap-len",
                        "0.3",
                        "--normalization-mode",
                        "post",
                    ],
                )

                sliced_dir = applio_log_dir / "sliced_audios"
                sliced_files = list(sliced_dir.glob("*.wav")) if sliced_dir.exists() else []
                if len(sliced_files) == 0:
                    raise RuntimeError(
                        "ตัดแบ่งไฟล์เสียงไม่ได้ (ไม่พบช่วงเสียงพูด/ร้องที่ดังพอในคลิป) — กรุณาเช็กไมโครโฟน ดูแถบระดับเสียงให้ขยับ และลองอัดใหม่ครับ"
                    )

                # 2. Extract RMVPE F0 + ContentVec embeddings
                run_step(
                    "กำลังสกัดโทนเสียง RMVPE & ContentVec (Extract)",
                    32,
                    [
                        sys.executable,
                        str(core_py),
                        "extract",
                        "--model-name",
                        vid,
                        "--f0-method",
                        "rmvpe",
                        "--cpu-cores",
                        cpu_cores,
                        "--gpu",
                        gpu_arg,
                        "--sample-rate",
                        str(sample_rate),
                        "--embedder-model",
                        "contentvec",
                    ],
                )

            # 3. Train RVC v2 HiFi-GAN model (save checkpoint every 10 epochs, latest only)
            save_every = min(10, max(5, epochs // 10))
            run_step(
                f"กำลังเทรนโมเดลเสียงบน GPU (0/{epochs} Epochs)",
                45,
                [
                    sys.executable,
                    str(core_py),
                    "train",
                    "--model-name",
                    vid,
                    "--save-every-epoch",
                    str(save_every),
                    "--save-only-latest",
                    "--total-epoch",
                    str(epochs),
                    "--sample-rate",
                    str(sample_rate),
                    "--batch-size",
                    str(bs),
                    "--gpu",
                    gpu_arg,
                    "--pretrained",
                    "--vocoder",
                    "HiFi-GAN",
                    "--index-algorithm",
                    "Auto",
                ],
                parse_epochs=True,
            )

            pth_src, idx_src = _find_trained_artifacts(applio_log_dir, vid)

            if idx_src is None:
                try:
                    run_step(
                        "กำลังสร้างไฟล์ FAISS Index",
                        94,
                        [
                            sys.executable,
                            str(core_py),
                            "index",
                            "--model-name",
                            vid,
                            "--index-algorithm",
                            "Auto",
                        ],
                    )
                    pth_src, idx_src = _find_trained_artifacts(applio_log_dir, vid)
                except Exception:
                    pass

            if pth_src is None or not pth_src.exists():
                raise RuntimeError("เทรนเสร็จแล้วแต่ไม่พบไฟล์โมเดล .pth ในโฟลเดอร์ logs")

            shutil.copy2(pth_src, vdir / "model.pth")
            has_index = False
            if idx_src and idx_src.exists():
                shutil.copy2(idx_src, vdir / "model.index")
                has_index = True

            ready_meta = update_voice_meta(
                config,
                vid,
                status="ready",
                hasPth=True,
                hasIndex=has_index,
                progressPct=98 if (config.gas_webapp_url and config.gas_shared_secret) else 100,
                stage=(
                    "กำลังสำรองโมเดลเสียงขึ้น Google Drive 5TB..."
                    if (config.gas_webapp_url and config.gas_shared_secret)
                    else "เทรนเสร็จสมบูรณ์ พร้อมแปลงเสียงร้องทั้งเพลง!"
                ),
                errorMessage=None,
            )

            if config.gas_webapp_url and config.gas_shared_secret:
                try:
                    backup = upload_voice_model_to_drive(config, vid, vdir, ready_meta)
                    return update_voice_meta(
                        config,
                        vid,
                        status="ready",
                        hasPth=True,
                        hasIndex=has_index,
                        progressPct=100,
                        stage="เทรนเสร็จสมบูรณ์ & สำรองขึ้น Google Drive แล้ว!",
                        driveBackup=backup,
                        errorMessage=None,
                    )
                except Exception as drive_exc:
                    logf.write(f"\n[WARN] Drive model backup skipped: {drive_exc}\n")
                    logf.flush()
                    return update_voice_meta(
                        config,
                        vid,
                        status="ready",
                        hasPth=True,
                        hasIndex=has_index,
                        progressPct=100,
                        stage="เทรนเสร็จสมบูรณ์ พร้อมแปลงเสียงร้องทั้งเพลง!",
                        driveBackup={"error": str(drive_exc)[:300]},
                        errorMessage=None,
                    )

            return ready_meta
    except Exception as exc:
        err = str(exc)[:500]
        try:
            update_voice_meta(config, vid, status="failed", stage="เทรนไม่สำเร็จ", errorMessage=err)
        except Exception:
            pass
        raise
    finally:
        release_gpu_memory()


def convert_song_vocals_sync(
    config: WorkerConfig,
    vocals_input_path: Path,
    output_path: Path,
    voice_id: str,
    audio_format: AudioFormat = "flac",
    pitch_shift: int = 0,
    index_rate: float = 0.55,
    protect: float = 0.33,
    volume_envelope: float = 0.25,
    add_studio_reverb: bool = True,
    on_progress: Callable[[str], None] | None = None,
    separate_backing_vocals: bool = True,
    match_loudness: bool = True,
    backing_vocals_gain: float = 0.92,
    lead_split_cache_dir: Path | None = None,
    banter_spans: list[tuple[float, float]] | None = None,
    mix_backing_into_output: bool = True,
    emit_lead_out: Path | None = None,
    emit_backing_out: Path | None = None,
) -> Path:
    """Converts a full separated vocals stem into the target RVC v2 voice model.

    Pro pipeline:
      1. Optional UVR5 Karaoke (`6_HP-Karaoke-UVR.pth`) Lead vs Backing separation (cached per song)
         so monophonic RMVPE/RVC only converts the main lead singer without chorus/harmony distortion.
      2. 6GB-safe 12s-chunk RVC v2 inference (`volume_envelope=0.25` to preserve original dynamics).
      3. Gentle HPF + optional studio reverb applied ONLY to converted lead vocals.
      4. Active-vocal loudness & phrase dynamic contour matching + clean backing-vocal remixing.
    """
    vid = validate_voice_id(voice_id)
    vdir = config.voices_dir / vid
    pth_path = vdir / "model.pth"
    index_path = vdir / "model.index"
    if not pth_path.exists():
        raise FileNotFoundError(f"ไม่พบไฟล์โมเดลเสียง {vid} (model.pth)")

    core_py = config.applio_dir / "core.py"
    if not core_py.exists():
        raise RuntimeError("ยังไม่ได้ติดตั้ง Applio RVC engine ที่ worker/applio")

    fast_infer_py = Path(__file__).resolve().parent / "rvc_infer_fast.py"
    vocal_splitter_py = Path(__file__).resolve().parent / "vocal_splitter.py"
    _ensure_applio_prerequisites(config)
    _ensure_contentvec_safetensors(config)
    orig_dur = probe_duration_sec(vocals_input_path)
    work_dir = config.temp_dir / f"rvc_{vid}_{uuid.uuid4().hex[:8]}"
    work_dir.mkdir(parents=True, exist_ok=True)
    ffmpeg = resolve_binary("ffmpeg")

    def _report(msg: str) -> None:
        if on_progress is not None:
            try:
                on_progress(msg)
            except Exception:
                pass

    try:
        orig_full_wav = work_dir / "vocals_orig_full.wav"
        in_wav = work_dir / "vocals_in.wav"
        raw_out_wav = work_dir / "vocals_rvc.wav"
        rvc_processed_wav = work_dir / "vocals_rvc_fx.wav"
        final_mixed_wav = work_dir / "vocals_final_mix.wav"
        backing_wav_path: Path | None = None
        rvc_source_path = vocals_input_path

        _report("กำลังเตรียมไฟล์เสียงร้อง...")
        res_orig = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(vocals_input_path),
                "-ar",
                "44100",
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                str(orig_full_wav),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if res_orig.returncode != 0:
            raise RuntimeError(f"FFmpeg orig prep failed: {res_orig.stderr.strip()[:300]}")

        # Step 1: Separate Lead Vocals vs Backing Chorus (cached per song so v2/v3 are instant!)
        if separate_backing_vocals and vocal_splitter_py.exists():
            cached_lead = lead_split_cache_dir / "lead_vocals.flac" if lead_split_cache_dir else None
            cached_back = lead_split_cache_dir / "backing_vocals.flac" if lead_split_cache_dir else None
            if cached_lead and cached_back and cached_lead.exists() and cached_back.exists():
                rvc_source_path = cached_lead
                has_real_backing = True
                try:
                    import numpy as np
                    import soundfile as sf

                    b_data, _ = sf.read(str(cached_back), dtype="float32")
                    if b_data.ndim > 1:
                        b_data = b_data.mean(axis=1)
                    b_rms = float(np.sqrt(np.mean(b_data**2) + 1e-12)) if len(b_data) > 0 else 0.0
                    has_real_backing = b_rms >= 0.0025
                except Exception:
                    has_real_backing = cached_back.stat().st_size > 1000
                backing_wav_path = cached_back if has_real_backing else None
            else:
                _report("กำลังแยกเสียงร้องหลักออกจากเสียงคอรัส (UVR Karaoke)...")
                split_lead = cached_lead if cached_lead else (work_dir / "lead_vocals.wav")
                split_back = cached_back if cached_back else (work_dir / "backing_vocals.wav")
                uvr_models_dir = config.voices_dir.parent / "uvr_models"
                split_cmd = [
                    sys.executable,
                    str(vocal_splitter_py),
                    "--input",
                    str(orig_full_wav),
                    "--lead-out",
                    str(split_lead),
                    "--backing-out",
                    str(split_back),
                    "--models-dir",
                    str(uvr_models_dir),
                    "--model",
                    "6_HP-Karaoke-UVR.pth",
                ]
                split_res = subprocess.run(
                    split_cmd,
                    env=_applio_env(config),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    check=False,
                    timeout=300,
                )
                if split_res.returncode == 0 and split_lead.exists() and split_back.exists():
                    split_info: dict[str, Any] = {}
                    for ln in (split_res.stdout or "").splitlines():
                        if ln.startswith("SPLIT_RESULT:"):
                            print(f"[RVC] {ln}", flush=True)
                            try:
                                split_info = json.loads(ln.split("SPLIT_RESULT:", 1)[1].strip())
                            except Exception:
                                split_info = {}
                    fallback_used = bool(split_info.get("fallback_used", False))
                    backing_rms = float(split_info.get("backing_rms") or 0.0)
                    has_real_backing = (not fallback_used) and (
                        backing_rms >= 0.0025 or ("backing_rms" not in split_info)
                    )
                    if not fallback_used:
                        rvc_source_path = split_lead
                    backing_wav_path = split_back if has_real_backing else None
                else:
                    print(
                        f"[WARN] UVR Lead/Backing split skipped (using full vocals): "
                        f"{(split_res.stderr or split_res.stdout or '')[-300:]}",
                        file=sys.stderr,
                        flush=True,
                    )

            # Optionally export split Lead + Backing stems so legacy 4-stem songs auto-upgrade to 5-stem!
            if backing_wav_path is not None and emit_lead_out is not None and emit_backing_out is not None:
                ff_args_emit = FORMAT_SPEC[audio_format]["ffmpeg_args"]
                for src_p, dst_p in ((rvc_source_path, emit_lead_out), (backing_wav_path, emit_backing_out)):
                    dst_p.parent.mkdir(parents=True, exist_ok=True)
                    emit_res = subprocess.run(
                        [
                            ffmpeg,
                            "-y",
                            "-hide_banner",
                            "-loglevel",
                            "error",
                            "-i",
                            str(src_p),
                            "-ar",
                            "44100",
                            "-ac",
                            "2",
                            *ff_args_emit,
                            str(dst_p),
                        ],
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    if emit_res.returncode != 0:
                        try:
                            dst_p.unlink(missing_ok=True)
                        except OSError:
                            pass

        # Convert RVC input (Lead Vocals if split, else full vocals) to clean 44.1kHz mono WAV
        res_in = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(rvc_source_path),
                "-ar",
                "44100",
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                str(in_wav),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if res_in.returncode != 0:
            raise RuntimeError(f"FFmpeg input prep failed: {res_in.stderr.strip()[:300]}")

        # Cut MC stage banter ONLY on the RVC cloned track (original vocals stem stays 100% untouched!)
        if banter_spans:
            try:
                from lyrics_engine import mute_audio_spans

                mute_audio_spans(in_wav, in_wav, banter_spans)
            except Exception as exc:
                print(f"[WARN] RVC pre-infer banter mute skipped: {exc}", file=sys.stderr, flush=True)

        cmd = [
            sys.executable,
            str(fast_infer_py),
            "--applio-dir",
            str(config.applio_dir),
            "--input-path",
            str(in_wav),
            "--output-path",
            str(raw_out_wav),
            "--pth-path",
            str(pth_path),
            "--index-path",
            str(index_path) if index_path.exists() else "",
            "--pitch",
            str(max(-24, min(24, int(pitch_shift)))),
            "--index-rate",
            str(max(0.0, min(1.0, float(index_rate))) if index_path.exists() else 0.0),
            "--volume-envelope",
            str(max(0.0, min(1.0, float(volume_envelope)))),
            "--protect",
            str(max(0.0, min(0.5, float(protect)))),
            "--f0-method",
            "rmvpe",
            "--embedder-model",
            "contentvec",
            "--vram-profile",
            str(config.vram_profile),
        ]

        _report("กำลังโหลดโมเดลเสียงบนการ์ดจอ GPU...")
        proc = subprocess.Popen(
            cmd,
            cwd=str(config.applio_dir),
            env=_applio_env(config),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        assert proc.stdout is not None
        tail: list[str] = []
        try:
            for line in proc.stdout:
                stripped = line.strip()
                if not stripped:
                    continue
                tail.append(stripped)
                if len(tail) > 40:
                    tail.pop(0)
                if stripped.startswith("INFER_STAGE:"):
                    _report(stripped.split("INFER_STAGE:", 1)[1].strip())
                elif stripped.startswith("INFER_CHUNK:"):
                    part = stripped.split("INFER_CHUNK:", 1)[1].strip()
                    _report(f"กำลังแปลงเสียงด้วย RVC GPU (ช่วง {part})...")
                elif stripped.startswith(("INFER_METRIC:", "INFER_DONE:")):
                    print(f"[RVC] {stripped}", flush=True)
        except BaseException:
            try:
                proc.terminate()
                proc.wait(timeout=5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            raise

        rc = proc.wait()
        if rc != 0 or not raw_out_wav.exists():
            err_detail = " | ".join(tail[-8:])[-600:]
            raise RuntimeError(f"RVC infer failed ({rc}): {err_detail}")

        _report("กำลังปรับบาลานซ์ความดัง & รวมเสียงคอรัส...")
        # Apply gentle HPF + studio vocal presence EQ (3.2kHz) + optional subtle studio reverb ONLY to converted lead
        lead_af = (
            "highpass=f=75,equalizer=f=3200:t=q:w=1.2:g=1.8,aecho=0.88:0.90:32:0.12"
            if add_studio_reverb
            else "highpass=f=70,equalizer=f=3200:t=q:w=1.2:g=1.8"
        )
        res_fx = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(raw_out_wav),
                "-af",
                lead_af,
                "-ar",
                "44100",
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                str(rvc_processed_wav),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if res_fx.returncode != 0 or not rvc_processed_wav.exists():
            raise RuntimeError(f"FFmpeg lead FX failed: {res_fx.stderr.strip()[:300]}")

        # Match loudness & phrase dynamics (+28% / ~+2.1 dB perceptual boost so cloned vocals cut through FLAC band cleanly)
        loud_metrics = match_vocal_loudness_and_mix(
            ref_lead_wav=in_wav,
            rvc_lead_wav=rvc_processed_wav,
            out_wav=final_mixed_wav,
            backing_wav=backing_wav_path if mix_backing_into_output else None,
            full_orig_wav=orig_full_wav,
            match_loudness=match_loudness,
            backing_gain=backing_vocals_gain,
            target_gain_boost=1.28,
        )
        print(f"[RVC] LOUDNESS_MATCH: {loud_metrics}", flush=True)

        # Ensure final cloned output is cleanly silent across MC banter spans (no reverb tail or bleed)
        if banter_spans:
            try:
                from lyrics_engine import mute_audio_spans

                muted_n = mute_audio_spans(final_mixed_wav, final_mixed_wav, banter_spans)
                if muted_n > 0:
                    print(
                        f"[RVC] Muted {muted_n} MC stage banter span(s) on cloned vocal track",
                        flush=True,
                    )
            except Exception as exc:
                print(f"[WARN] RVC post-mix banter mute skipped: {exc}", file=sys.stderr, flush=True)

        _report(f"กำลังบันทึกไฟล์เสียง {audio_format.upper()}...")
        output_path.parent.mkdir(parents=True, exist_ok=True)
        ff_args = FORMAT_SPEC[audio_format]["ffmpeg_args"]
        post_cmd = [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(final_mixed_wav),
            "-af",
            "alimiter=limit=0.96",
            "-ar",
            "44100",
            "-ac",
            "2",
        ]
        if orig_dur > 0:
            post_cmd.extend(["-t", f"{orig_dur:.3f}"])
        post_cmd.extend([*ff_args, str(output_path)])

        res_post = subprocess.run(post_cmd, capture_output=True, text=True, check=False)
        if res_post.returncode != 0 or not output_path.exists():
            raise RuntimeError(f"FFmpeg post-process failed: {res_post.stderr.strip()[:300]}")

        return output_path
    finally:
        release_gpu_memory()
        shutil.rmtree(work_dir, ignore_errors=True)


def mix_full_cover_sync(
    vocals_voice_path: Path,
    guitar_path: Path,
    drums_path: Path,
    others_path: Path,
    out_path: Path,
    export_format: str = "mp3",
    backing_vocals_path: Path | None = None,
) -> Path:
    """Mixes converted AI voice vocals (+ optional backing chorus) + guitar + drums + others."""
    ffmpeg = resolve_binary("ffmpeg")
    out_path.parent.mkdir(parents=True, exist_ok=True)

    codec_args = (
        ["-c:a", "flac", "-compression_level", "5"]
        if export_format == "flac"
        else ["-c:a", "libmp3lame", "-b:a", "320k"]
    )
    inputs: list[Path] = [vocals_voice_path, guitar_path, drums_path, others_path]
    if backing_vocals_path is not None and backing_vocals_path.exists():
        inputs.append(backing_vocals_path)

    ffmpeg_inputs: list[str] = []
    for p in inputs:
        ffmpeg_inputs.extend(["-i", str(p)])

    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        *ffmpeg_inputs,
        "-filter_complex",
        f"amix=inputs={len(inputs)}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.98:attack=5:release=50",
        *codec_args,
        str(out_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0 or not out_path.exists():
        raise RuntimeError(f"FFmpeg full-cover mix failed: {res.stderr.strip()[:300]}")
    return out_path
