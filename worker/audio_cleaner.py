"""Isolated Studio Vocal Cleaner subprocess for RVC v2 voice training datasets.

Runs as a separate Python process so 100% of GTX 1060 6GB GPU VRAM is released back
to the OS before Applio RMVPE Extract and HiFi-GAN Train start.

Pipeline per WAV file:
  1. FFmpeg 70Hz high-pass filter -> 44.1 kHz stereo (UVR5 VR-Arch native format)
  2. UVR5 VR-Arch De-Noise (`UVR-DeNoise.pth`) -> removes AC/fan/hiss/wind/ambience
  3. UVR5 VR-Arch De-Reverb (`UVR-De-Echo-Normal.pth`) -> removes room echo & reverb tail
  4. Mono conversion to target sample rate + loudness safety check + peak normalization (-2.5 dBFS)
  (Graceful FFmpeg `afftdn` fallback if UVR5 is unavailable or offline)
"""

from __future__ import annotations

import argparse
import gc
import json
import logging
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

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


def _measure_audio_stats(wav_path: Path) -> dict[str, float]:
    y, sr = sf.read(wav_path, dtype="float32")
    if y.ndim > 1:
        y = y.mean(axis=1)
    if len(y) == 0:
        return {"dur_sec": 0.0, "peak": 0.0, "rms": 0.0, "p10_db": -120.0, "p90_db": -120.0, "snr_db": 0.0}
    dur_sec = float(len(y) / max(1, sr))
    peak = float(np.max(np.abs(y)))
    rms_all = float(np.sqrt(np.mean(y**2) + 1e-12))
    win = max(1, int(sr * 0.05))
    trimmed = y[: (len(y) // win) * win]
    if len(trimmed) >= win:
        frames = trimmed.reshape(-1, win)
        frame_rms = np.sqrt(np.mean(frames**2, axis=1) + 1e-12)
        frame_db = 20.0 * np.log10(frame_rms)
        p10_db = float(np.percentile(frame_db, 10))
        p90_db = float(np.percentile(frame_db, 90))
    else:
        db = float(20.0 * np.log10(rms_all))
        p10_db = db
        p90_db = db
    return {
        "dur_sec": round(dur_sec, 1),
        "peak": round(peak, 4),
        "rms": round(rms_all, 5),
        "p10_db": round(p10_db, 1),
        "p90_db": round(p90_db, 1),
        "snr_db": round(p90_db - p10_db, 1),
    }


def _run_ffmpeg(args: list[str]) -> None:
    ffmpeg = resolve_binary("ffmpeg")
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", *args]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"FFmpeg failed: {res.stderr.strip()[:400]}")


def _resolve_sep_output(out_files: list[str], out_dir: Path, prefer_token: str) -> Path:
    resolved: list[Path] = []
    for item in out_files or []:
        p = Path(item)
        if not p.is_absolute():
            p = out_dir / p
        if p.exists():
            resolved.append(p)
    if not resolved:
        resolved = sorted(out_dir.glob("*.wav"), key=lambda x: x.stat().st_mtime, reverse=True)
    if not resolved:
        raise FileNotFoundError(f"UVR separation produced no WAV files in {out_dir}")
    token_low = prefer_token.lower()
    for p in resolved:
        if token_low in p.name.lower():
            return p
    return resolved[0]


def _run_uvr_pass(
    src_wav: Path,
    out_dir: Path,
    models_dir: Path | None,
    model_filename: str,
    single_stem: str,
    batch_size: int = 2,
) -> Path:
    from audio_separator.separator import Separator

    out_dir.mkdir(parents=True, exist_ok=True)
    resolved_models_dir = (models_dir or DEFAULT_UVR_MODELS_DIR).resolve()
    resolved_models_dir.mkdir(parents=True, exist_ok=True)

    local_model_path = _find_local_uvr_model(resolved_models_dir, model_filename)
    if local_model_path is not None:
        print(
            f"[audio-cleaner] Reusing local cached model at {local_model_path} (no download needed)",
            flush=True,
        )
    else:
        print(
            f"[audio-cleaner] Model '{model_filename}' not found locally; performing one-time download to {resolved_models_dir}...",
            flush=True,
        )

    last_exc: Exception | None = None
    for bs in (batch_size, 1) if batch_size > 1 else (1,):
        sep = None
        try:
            sep = Separator(
                log_level=logging.WARNING,
                model_file_dir=str(resolved_models_dir),
                output_dir=str(out_dir),
                output_format="WAV",
                output_single_stem=single_stem,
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
            out_files = sep.separate(str(src_wav))
            return _resolve_sep_output(out_files, out_dir, single_stem)
        except Exception as exc:
            last_exc = exc
            if bs > 1 and "out of memory" in str(exc).lower():
                print(
                    f"[WARN] UVR {model_filename} OOM at batch_size={bs}, retrying with batch_size=1...",
                    flush=True,
                )
                _release_cuda()
                continue
            raise
        finally:
            del sep
            _release_cuda()

    assert last_exc is not None
    raise last_exc


def _finalize_mono_wav(src_wav: Path, dest_wav: Path, sample_rate: int) -> tuple[bool, dict[str, float]]:
    tmp_mono = dest_wav.with_suffix(".mono.tmp.wav")
    try:
        _run_ffmpeg(
            [
                "-i",
                str(src_wav),
                "-ac",
                "1",
                "-ar",
                str(sample_rate),
                "-c:a",
                "pcm_s16le",
                str(tmp_mono),
            ]
        )
        data, sr_read = sf.read(tmp_mono, dtype="float32")
        if data.ndim > 1:
            data = data.mean(axis=1)
        max_amp = float(np.max(np.abs(data))) if len(data) > 0 else 0.0
        rms = float(np.sqrt(np.mean(data**2))) if len(data) > 0 else 0.0
        if max_amp < 0.01 or rms < 0.001:
            return False, _measure_audio_stats(tmp_mono)

        if max_amp < 0.45 or max_amp > 0.96:
            gain = min(15.0, 0.75 / max_amp)
            data = np.clip(data * gain, -0.98, 0.98)

        sf.write(dest_wav, data, sr_read, subtype="PCM_16")
        return True, _measure_audio_stats(dest_wav)
    finally:
        tmp_mono.unlink(missing_ok=True)


def _ffmpeg_fallback_clean(src_wav: Path, dest_wav: Path, sample_rate: int) -> dict[str, float]:
    tmp_ff = dest_wav.with_suffix(".ff.tmp.wav")
    try:
        _run_ffmpeg(
            [
                "-i",
                str(src_wav),
                "-af",
                "highpass=f=70,afftdn=nr=12:nf=-48:tn=1",
                "-ac",
                "1",
                "-ar",
                str(sample_rate),
                "-c:a",
                "pcm_s16le",
                str(tmp_ff),
            ]
        )
        ok, stats = _finalize_mono_wav(tmp_ff, dest_wav, sample_rate)
        if not ok:
            shutil.copy2(src_wav, dest_wav)
            stats = _measure_audio_stats(dest_wav)
        return stats
    finally:
        tmp_ff.unlink(missing_ok=True)


def clean_dataset(
    input_dir: Path,
    output_dir: Path,
    models_dir: Path | None = None,
    sample_rate: int = 40000,
    denoise_model: str = "UVR-DeNoise.pth",
    dereverb_model: str = "UVR-De-Echo-Normal.pth",
    fallback_ffmpeg: bool = True,
) -> dict[str, Any]:
    resolved_models_dir = (models_dir or DEFAULT_UVR_MODELS_DIR).resolve()
    wav_files = sorted(input_dir.glob("*.wav"))
    if not wav_files:
        raise FileNotFoundError(f"No WAV files found in {input_dir}")

    output_dir.mkdir(parents=True, exist_ok=True)
    tmp_root = output_dir / "_tmp"
    shutil.rmtree(tmp_root, ignore_errors=True)
    tmp_root.mkdir(parents=True, exist_ok=True)

    used_uvr_count = 0
    used_fallback_count = 0
    file_stats: list[dict[str, Any]] = []

    try:
        for idx, src in enumerate(wav_files):
            before = _measure_audio_stats(src)
            print(
                f"[CLEAN {idx + 1}/{len(wav_files)}] {src.name} BEFORE: "
                f"dur={before['dur_sec']}s p10={before['p10_db']}dB "
                f"p90={before['p90_db']}dB SNR={before['snr_db']}dB",
                flush=True,
            )

            work = tmp_root / f"clip_{idx:03d}"
            work.mkdir(parents=True, exist_ok=True)
            dest = output_dir / src.name
            stage1_hp = work / "stage1_hp.wav"

            try:
                # Pass 1: 70Hz high-pass -> 44.1 kHz stereo (UVR5 native format)
                _run_ffmpeg(
                    [
                        "-i",
                        str(src),
                        "-af",
                        "highpass=f=70",
                        "-ar",
                        "44100",
                        "-ac",
                        "2",
                        "-c:a",
                        "pcm_s16le",
                        str(stage1_hp),
                    ]
                )

                # Pass 2: UVR5 De-Noise
                print(f"[CLEAN {idx + 1}/{len(wav_files)}] Pass 1/2: {denoise_model} (De-Noise)...", flush=True)
                stage2_denoised = _run_uvr_pass(
                    stage1_hp,
                    work / "pass2_denoise",
                    resolved_models_dir,
                    denoise_model,
                    "No Noise",
                    batch_size=2,
                )

                # Pass 3: UVR5 De-Reverb / De-Echo
                print(f"[CLEAN {idx + 1}/{len(wav_files)}] Pass 2/2: {dereverb_model} (De-Reverb)...", flush=True)
                stage3_dereverbed = _run_uvr_pass(
                    stage2_denoised,
                    work / "pass3_dereverb",
                    resolved_models_dir,
                    dereverb_model,
                    "No Echo",
                    batch_size=2,
                )

                # Pass 4: Loudness safety + mono target sample rate + peak normalization
                ok, after = _finalize_mono_wav(stage3_dereverbed, dest, sample_rate)
                if not ok:
                    print(
                        f"[WARN] De-Reverb pass too quiet for {src.name}, falling back to De-Noise pass",
                        flush=True,
                    )
                    ok, after = _finalize_mono_wav(stage2_denoised, dest, sample_rate)
                if not ok:
                    print(
                        f"[WARN] UVR passes too quiet for {src.name}, falling back to high-pass pass",
                        flush=True,
                    )
                    ok, after = _finalize_mono_wav(stage1_hp, dest, sample_rate)
                if not ok:
                    shutil.copy2(src, dest)
                    after = _measure_audio_stats(dest)

                used_uvr_count += 1
                method_used = "uvr_denoise_dereverb"
            except Exception as uvr_exc:
                if not fallback_ffmpeg:
                    raise
                print(
                    f"[WARN] UVR5 cleanup failed for {src.name} ({uvr_exc}), using FFmpeg studio fallback",
                    flush=True,
                )
                after = _ffmpeg_fallback_clean(src, dest, sample_rate)
                used_fallback_count += 1
                method_used = "ffmpeg_fallback"
            finally:
                shutil.rmtree(work, ignore_errors=True)

            noise_drop_db = round(before["p10_db"] - after["p10_db"], 1)
            snr_gain_db = round(after["snr_db"] - before["snr_db"], 1)
            print(
                f"[CLEAN {idx + 1}/{len(wav_files)}] {src.name} AFTER ({method_used}): "
                f"p10={after['p10_db']}dB p90={after['p90_db']}dB SNR={after['snr_db']}dB "
                f"(noise_drop={noise_drop_db:+.1f}dB, snr_gain={snr_gain_db:+.1f}dB)",
                flush=True,
            )
            file_stats.append(
                {
                    "file": src.name,
                    "method": method_used,
                    "before": before,
                    "after": after,
                    "noiseDropDb": noise_drop_db,
                    "snrGainDb": snr_gain_db,
                }
            )
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
        _release_cuda()

    overall_method = "uvr_denoise_dereverb" if used_uvr_count > 0 else "ffmpeg_fallback"
    overall_label = (
        "UVR5 De-Noise + De-Reverb" if overall_method == "uvr_denoise_dereverb" else "FFmpeg Studio De-Noise"
    )
    result = {
        "ok": True,
        "method": overall_method,
        "label": overall_label,
        "files": len(file_stats),
        "uvrFiles": used_uvr_count,
        "fallbackFiles": used_fallback_count,
        "stats": file_stats,
    }
    marker = output_dir / ".done.json"
    tmp_marker = output_dir / ".done.json.tmp"
    tmp_marker.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp_marker.replace(marker)
    print(f"CLEANUP_RESULT: {json.dumps(result, ensure_ascii=False)}", flush=True)
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="Studio UVR5 De-Noise + De-Reverb cleaner for RVC datasets")
    parser.add_argument("--input-dir", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--models-dir", default=str(DEFAULT_UVR_MODELS_DIR))
    parser.add_argument("--sample-rate", type=int, default=40000)
    parser.add_argument("--denoise-model", default="UVR-DeNoise.pth")
    parser.add_argument("--dereverb-model", default="UVR-De-Echo-Normal.pth")
    parser.add_argument("--no-fallback-ffmpeg", action="store_true")
    args = parser.parse_args()

    clean_dataset(
        input_dir=Path(args.input_dir),
        output_dir=Path(args.output_dir),
        models_dir=Path(args.models_dir),
        sample_rate=args.sample_rate,
        denoise_model=args.denoise_model,
        dereverb_model=args.dereverb_model,
        fallback_ffmpeg=not args.no_fallback_ffmpeg,
    )


if __name__ == "__main__":
    main()
