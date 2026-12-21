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
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from audio_fetcher import probe_duration_sec
from config import AudioFormat, WorkerConfig, resolve_binary
from stem_separator import FORMAT_SPEC, release_gpu_memory

VOICE_ID_RE = re.compile(r"^[a-z0-9_-]{2,48}$")
EPOCH_RE = re.compile(r"Epoch\s*[:=]?\s*(\d+)", re.IGNORECASE)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def validate_voice_id(voice_id: str) -> str:
    cleaned = voice_id.strip().lower()
    if not VOICE_ID_RE.match(cleaned) or ".." in cleaned:
        raise ValueError("Invalid voice_id")
    return cleaned


def slugify_voice_id(name: str) -> str:
    ascii_part = re.sub(r"[^a-z0-9]+", "_", name.strip().lower()).strip("_")
    prefix = ascii_part[:24] if len(ascii_part) >= 2 else "voice"
    suffix = uuid.uuid4().hex[:6]
    return f"{prefix}_{suffix}"


def _meta_path(config: WorkerConfig, voice_id: str) -> Path:
    return config.voices_dir / validate_voice_id(voice_id) / "meta.json"


def read_voice_meta(config: WorkerConfig, voice_id: str) -> dict[str, Any] | None:
    p = _meta_path(config, voice_id)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def write_voice_meta(config: WorkerConfig, voice_id: str, data: dict[str, Any]) -> dict[str, Any]:
    vid = validate_voice_id(voice_id)
    vdir = config.voices_dir / vid
    vdir.mkdir(parents=True, exist_ok=True)
    data = {**data, "id": vid, "updatedAt": _now_iso()}
    tmp = vdir / "meta.json.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(vdir / "meta.json")
    return data


def update_voice_meta(config: WorkerConfig, voice_id: str, **patch: Any) -> dict[str, Any]:
    cur = read_voice_meta(config, voice_id) or {"id": voice_id, "createdAt": _now_iso()}
    cur.update(patch)
    return write_voice_meta(config, voice_id, cur)


def is_rvc_available(config: WorkerConfig) -> dict[str, Any]:
    core_py = config.applio_dir / "core.py"
    missing: list[str] = []
    for mod in ("faiss", "librosa", "transformers", "scipy"):
        try:
            __import__(mod)
        except Exception:
            missing.append(mod)

    rmvpe_ready = any(
        p.exists()
        for p in (
            config.applio_dir / "rvc" / "models" / "predictors" / "rmvpe.pt",
            config.applio_dir / "assets" / "rmvpe" / "rmvpe.pt",
        )
    )
    return {
        "ready": core_py.exists() and len(missing) == 0,
        "applioInstalled": core_py.exists(),
        "rmvpeReady": rmvpe_ready,
        "missingPackages": missing,
        "vramProfile": config.vram_profile,
        "recommendedBatchSize": 8 if config.vram_profile == "12gb" else 4,
    }


def list_voices(config: WorkerConfig) -> list[dict[str, Any]]:
    voices: list[dict[str, Any]] = []
    if not config.voices_dir.exists():
        return voices
    for child in config.voices_dir.iterdir():
        if not child.is_dir():
            continue
        meta_file = child / "meta.json"
        if not meta_file.exists():
            continue
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            meta["hasPth"] = (child / "model.pth").exists()
            meta["hasIndex"] = (child / "model.index").exists()
            voices.append(meta)
        except Exception:
            continue
    voices.sort(key=lambda item: str(item.get("createdAt") or ""), reverse=True)
    return voices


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
    return write_voice_meta(config, voice_id, meta)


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
    cdir = config.applio_dir / "rvc" / "models" / "embedders" / "contentvec"
    bin_path = cdir / "pytorch_model.bin"
    st_path = cdir / "model.safetensors"
    if not bin_path.exists() or st_path.exists():
        return
    import torch
    from safetensors.torch import save_file

    try:
        sd = torch.load(bin_path, map_location="cpu", weights_only=True)
    except Exception:
        sd = torch.load(bin_path, map_location="cpu", weights_only=False)
    if not isinstance(sd, dict):
        return
    tensors = {
        str(k): v.detach().cpu().contiguous().clone()
        for k, v in sd.items()
        if isinstance(v, torch.Tensor)
    }
    if not tensors:
        return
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
) -> dict[str, Any]:
    vid = validate_voice_id(voice_id)
    vdir = config.voices_dir / vid
    log_path = vdir / "train.log"
    core_py = config.applio_dir / "core.py"
    if not core_py.exists():
        raise RuntimeError("ยังไม่ได้ติดตั้ง Applio RVC engine ที่ worker/applio")

    _ensure_contentvec_safetensors(config)
    bs = batch_size or (8 if config.vram_profile == "12gb" else 4)
    gpu_arg = _gpu_arg()
    cpu_cores = str(min(4, max(1, os.cpu_count() or 2)))
    env = _applio_env(config)

    try:
        with log_path.open("w", encoding="utf-8", errors="replace") as logf:
            def run_step(step_name: str, pct: int, cmd: list[str], parse_epochs: bool = False) -> None:
                update_voice_meta(config, vid, status="training", progressPct=pct, stage=step_name, errorMessage=None)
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
                            ep_pct = 45 + int((ep / max(1, epochs)) * 47)
                            update_voice_meta(
                                config,
                                vid,
                                status="training",
                                progressPct=min(92, ep_pct),
                                stage=f"กำลังเทรนโมเดลเสียง (Epoch {ep}/{epochs})",
                            )
                rc = proc.wait()
                if rc != 0 or detected_error_line is not None:
                    err_tail = detected_error_line or " | ".join(tail[-6:])[-420:]
                    raise RuntimeError(f"{step_name} ล้มเหลว: {err_tail[:420]}")

            # 1. Preprocess dataset
            run_step(
                "กำลังตัดแบ่งและปรับระดับไฟล์เสียง (Preprocess)",
                15,
                [
                    sys.executable,
                    str(core_py),
                    "preprocess",
                    "--model-name",
                    vid,
                    "--dataset-path",
                    str(dataset_dir),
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

            sliced_dir = config.applio_dir / "logs" / vid / "sliced_audios"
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

            # 3. Train RVC v2 HiFi-GAN model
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
                    str(min(25, max(5, epochs // 4))),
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

            applio_log_dir = config.applio_dir / "logs" / vid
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

            return update_voice_meta(
                config,
                vid,
                status="ready",
                hasPth=True,
                hasIndex=has_index,
                progressPct=100,
                stage="เทรนเสร็จสมบูรณ์ พร้อมแปลงเสียงร้องทั้งเพลง!",
                errorMessage=None,
            )
    except Exception as exc:
        err = str(exc)[:500]
        update_voice_meta(config, vid, status="failed", stage="เทรนไม่สำเร็จ", errorMessage=err)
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
    volume_envelope: float = 1.0,
    add_studio_reverb: bool = True,
) -> Path:
    """Converts a full separated vocals stem into the target RVC v2 voice model."""
    vid = validate_voice_id(voice_id)
    vdir = config.voices_dir / vid
    pth_path = vdir / "model.pth"
    index_path = vdir / "model.index"
    if not pth_path.exists():
        raise FileNotFoundError(f"ไม่พบไฟล์โมเดลเสียง {vid} (model.pth)")

    core_py = config.applio_dir / "core.py"
    if not core_py.exists():
        raise RuntimeError("ยังไม่ได้ติดตั้ง Applio RVC engine ที่ worker/applio")

    _ensure_contentvec_safetensors(config)
    orig_dur = probe_duration_sec(vocals_input_path)
    work_dir = config.temp_dir / f"rvc_{vid}_{uuid.uuid4().hex[:8]}"
    work_dir.mkdir(parents=True, exist_ok=True)
    ffmpeg = resolve_binary("ffmpeg")

    try:
        in_wav = work_dir / "vocals_in.wav"
        raw_out_wav = work_dir / "vocals_rvc.wav"

        # Convert input vocals stem to clean 44.1kHz WAV for Applio
        res_in = subprocess.run(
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

        cmd = [
            sys.executable,
            str(core_py),
            "infer",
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
            "--export-format",
            "WAV",
            "--embedder-model",
            "contentvec",
        ]

        res = subprocess.run(
            cmd,
            cwd=str(config.applio_dir),
            env=_applio_env(config),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if res.returncode != 0 or not raw_out_wav.exists():
            err_detail = (res.stderr or res.stdout or "").strip()[-600:]
            raise RuntimeError(f"RVC infer failed ({res.returncode}): {err_detail}")

        # Post-process to exact original stereo duration + optional gentle studio reverb blend
        output_path.parent.mkdir(parents=True, exist_ok=True)
        af_chain = (
            "highpass=f=80,aecho=0.8:0.88:35:0.16,alimiter=limit=0.98"
            if add_studio_reverb
            else "highpass=f=70,alimiter=limit=0.98"
        )
        ff_args = FORMAT_SPEC[audio_format]["ffmpeg_args"]
        post_cmd = [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(raw_out_wav),
            "-af",
            af_chain,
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
) -> Path:
    """Mixes converted AI voice vocals + guitar + drums + others into a full downloadable cover."""
    ffmpeg = resolve_binary("ffmpeg")
    out_path.parent.mkdir(parents=True, exist_ok=True)

    codec_args = (
        ["-c:a", "flac", "-compression_level", "5"]
        if export_format == "flac"
        else ["-c:a", "libmp3lame", "-b:a", "320k"]
    )
    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(vocals_voice_path),
        "-i",
        str(guitar_path),
        "-i",
        str(drums_path),
        "-i",
        str(others_path),
        "-filter_complex",
        "amix=inputs=4:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.98:attack=5:release=50",
        *codec_args,
        str(out_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0 or not out_path.exists():
        raise RuntimeError(f"FFmpeg full-cover mix failed: {res.stderr.strip()[:300]}")
    return out_path
