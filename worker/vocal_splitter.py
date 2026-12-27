"""Isolated UVR5 Karaoke Lead-vs-Backing Vocal Splitter subprocess for RVC v2.

Separates a Demucs `vocals` stem into:
  1. `lead_vocals` (strictly monophonic main singer — clean F0 tracking for RVC/RMVPE!)
  2. `backing_vocals` (harmonies, chorus, choir, ad-libs, and reverb tails)

Runs as an isolated process using PyTorch CUDA (`6_HP-Karaoke-UVR.pth`) so 100% of GTX 1060
6GB VRAM is released cleanly back to Windows before `rvc_infer_fast.py` loads.
"""

from __future__ import annotations

import argparse
import gc
import json
import logging
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf

WORKER_DIR = Path(__file__).resolve().parent
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from config import resolve_binary  # noqa: E402

DEFAULT_UVR_MODELS_DIR = (WORKER_DIR / ".cache" / "uvr_models").resolve()


def _find_local_uvr_model(models_dir: Path, model_filename: str) -> Path | None:
    direct = models_dir / model_filename
    if direct.is_file() and direct.stat().st_size > 0:
        return direct
    if models_dir.is_dir():
        target_low = model_filename.lower()
        for entry in models_dir.iterdir():
            if entry.is_file() and entry.name.lower() == target_low and entry.stat().st_size > 0:
                return entry
    return None


def _release_cuda() -> None:
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()
    except Exception:
        pass


def _run_ffmpeg(args: list[str]) -> None:
    ffmpeg = resolve_binary("ffmpeg")
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", *args]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"FFmpeg failed: {res.stderr.strip()[:300]}")


def _rms_of(path: Path) -> float:
    data, _ = sf.read(str(path), dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    if len(data) == 0:
        return 0.0
    return float(np.sqrt(np.mean(data**2) + 1e-12))


def _encode_output(src_wav: Path, dest_path: Path) -> None:
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    ext = dest_path.suffix.lower()
    if ext == ".flac":
        _run_ffmpeg(
            [
                "-i",
                str(src_wav),
                "-ar",
                "44100",
                "-ac",
                "2",
                "-c:a",
                "flac",
                "-compression_level",
                "5",
                str(dest_path),
            ]
        )
    else:
        _run_ffmpeg(
            [
                "-i",
                str(src_wav),
                "-ar",
                "44100",
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                str(dest_path),
            ]
        )


def _locate_lead_and_backing(out_files: list[str], out_dir: Path) -> tuple[Path, Path]:
    resolved: list[Path] = []
    for item in out_files or []:
        p = Path(item)
        if not p.is_absolute():
            p = out_dir / p
        if p.exists():
            resolved.append(p)
    if len(resolved) < 2:
        resolved = sorted(out_dir.glob("*.wav"), key=lambda x: x.stat().st_mtime, reverse=True)
    if len(resolved) < 2:
        raise FileNotFoundError(f"Expected 2 stems from Karaoke splitter, got {len(resolved)}")

    lead = None
    backing = None
    for p in resolved:
        low = p.name.lower()
        if "(vocals)" in low or "_vocals" in low:
            lead = p
        elif "(instrumental)" in low or "backing" in low or "no_vocals" in low:
            backing = p
    if lead is None or backing is None:
        lead, backing = resolved[0], resolved[1]
    return lead, backing


def split_lead_and_backing(
    input_path: Path,
    lead_out: Path,
    backing_out: Path,
    models_dir: Path | None = None,
    model_filename: str = "6_HP-Karaoke-UVR.pth",
) -> dict:
    t0 = time.monotonic()
    # Ensure FFmpeg is on PATH before importing/instantiating audio-separator
    ffmpeg_dir = str(Path(resolve_binary("ffmpeg")).resolve().parent)
    os.environ["PATH"] = ffmpeg_dir + os.pathsep + os.environ.get("PATH", "")

    from audio_separator.separator import Separator

    resolved_models_dir = (models_dir or DEFAULT_UVR_MODELS_DIR).resolve()
    resolved_models_dir.mkdir(parents=True, exist_ok=True)
    local_model_path = _find_local_uvr_model(resolved_models_dir, model_filename)
    if local_model_path is not None:
        print(
            f"[vocal-splitter] Reusing local cached model at {local_model_path} (no download needed)",
            flush=True,
        )
    else:
        print(
            f"[vocal-splitter] Model '{model_filename}' not found locally; performing one-time download to {resolved_models_dir}...",
            flush=True,
        )
    work_dir = lead_out.parent / f"_split_tmp_{os.getpid()}"
    shutil.rmtree(work_dir, ignore_errors=True)
    work_dir.mkdir(parents=True, exist_ok=True)

    try:
        stereo_in = work_dir / "vocals_stereo.wav"
        _run_ffmpeg(
            [
                "-i",
                str(input_path),
                "-ar",
                "44100",
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                str(stereo_in),
            ]
        )
        orig_rms = _rms_of(stereo_in)

        out_dir = work_dir / "uvr_out"
        out_dir.mkdir(parents=True, exist_ok=True)

        out_files: list[str] | None = None
        last_exc: Exception | None = None
        for bs in (2, 1):
            sep = None
            try:
                sep = Separator(
                    log_level=logging.WARNING,
                    model_file_dir=str(resolved_models_dir),
                    output_dir=str(out_dir),
                    output_format="WAV",
                    sample_rate=44100,
                    use_soundfile=True,
                    vr_params={
                        "batch_size": bs,
                        "window_size": 512,
                        "aggression": 5,
                        "enable_tta": False,
                        "enable_post_process": False,
                        "post_process_threshold": 0.2,
                        "high_end_process": False,
                    },
                )
                sep.load_model(model_filename=model_filename)
                out_files = sep.separate(str(stereo_in))
                break
            except Exception as exc:
                last_exc = exc
                if bs > 1 and "out of memory" in str(exc).lower():
                    print(
                        f"[WARN] {model_filename} OOM at batch_size={bs}, retrying batch_size=1...",
                        flush=True,
                    )
                    _release_cuda()
                    continue
                raise
            finally:
                del sep
                _release_cuda()

        if out_files is None:
            assert last_exc is not None
            raise last_exc

        lead_wav, backing_wav = _locate_lead_and_backing(out_files, out_dir)
        lead_rms = _rms_of(lead_wav)
        backing_rms = _rms_of(backing_wav)

        # Energy safety check: if lead extraction produced near-silence, keep original vocals as lead
        fallback_used = False
        if orig_rms > 0.002 and (lead_rms < 0.002 or lead_rms < orig_rms * 0.15):
            fallback_used = True
            lead_wav = stereo_in
            # Write clean silence for backing
            info = sf.info(str(stereo_in))
            silent = np.zeros((info.frames, 2), dtype=np.float32)
            sf.write(str(backing_wav), silent, info.samplerate, subtype="PCM_16")
            lead_rms = orig_rms
            backing_rms = 0.0

        _encode_output(lead_wav, lead_out)
        _encode_output(backing_wav, backing_out)

        return {
            "ok": True,
            "model": model_filename,
            "sec": round(time.monotonic() - t0, 2),
            "orig_rms": round(orig_rms, 5),
            "lead_rms": round(lead_rms, 5),
            "backing_rms": round(backing_rms, 5),
            "backing_ratio": round(backing_rms / max(orig_rms, 1e-6), 3),
            "fallback_used": fallback_used,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
        _release_cuda()


def main() -> None:
    parser = argparse.ArgumentParser(description="UVR5 Karaoke Lead vs Backing vocal splitter")
    parser.add_argument("--input", required=True)
    parser.add_argument("--lead-out", required=True)
    parser.add_argument("--backing-out", required=True)
    parser.add_argument("--models-dir", default=str(DEFAULT_UVR_MODELS_DIR))
    parser.add_argument("--model", default="6_HP-Karaoke-UVR.pth")
    args = parser.parse_args()

    result = split_lead_and_backing(
        input_path=Path(args.input),
        lead_out=Path(args.lead_out),
        backing_out=Path(args.backing_out),
        models_dir=Path(args.models_dir),
        model_filename=args.model,
    )
    print(f"SPLIT_RESULT: {json.dumps(result, ensure_ascii=False)}", flush=True)


if __name__ == "__main__":
    main()
