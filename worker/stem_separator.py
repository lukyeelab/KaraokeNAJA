"""Demucs htdemucs_6s -> 4-Stem JBL BandBox Trio separator (Vocals, Guitar, Drums, Others).

Default output format is FLAC (100% lossless, ~50% smaller than WAV), with configurable
Opus 256k or uncompressed WAV. Optimized for NVIDIA GTX 1060 6GB (--segment 8 + VRAM cleanup)
and ready to scale up on a 12GB GPU via VRAM_PROFILE=12gb.
"""

from __future__ import annotations

import gc
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Dict

from config import AudioFormat, WorkerConfig, resolve_binary

FORMAT_SPEC = {
    "flac": {
        "ext": "flac",
        "mime": "audio/flac",
        "ffmpeg_args": ["-c:a", "flac", "-sample_fmt", "s16", "-compression_level", "5"],
    },
    "opus": {
        "ext": "opus",
        "mime": "audio/ogg",
        "ffmpeg_args": ["-c:a", "libopus", "-b:a", "256k", "-vbr", "on"],
    },
    "wav": {
        "ext": "wav",
        "mime": "audio/wav",
        "ffmpeg_args": ["-c:a", "pcm_s16le"],
    },
}


def release_gpu_memory() -> None:
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()
    except Exception:
        pass


def _detect_device() -> str:
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda"
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return "mps"
    except Exception:
        pass
    return "cpu"


def _demucs_hf_repo_dirname(model_name: str) -> tuple[str, str]:
    """Maps a Demucs model name to its HuggingFace cache folder name (`models--...`) and short name."""
    raw = (model_name or "htdemucs_6s").strip()
    if raw.startswith("hf://"):
        raw = raw[len("hf://") :]
    if "/" in raw:
        namespace, short_name = raw.split("/", 1)
    else:
        namespace, short_name = "adefossez", raw
    if short_name == "htdemucs":
        repo_name = "HTDemucs"
    elif short_name.startswith("htdemucs_"):
        repo_name = "HTDemucs-" + short_name[len("htdemucs_") :]
    else:
        repo_name = "Demucs-" + short_name
    return f"models--{namespace}--{repo_name}", short_name


def _has_local_demucs_model(config: WorkerConfig, model_name: str | None = None) -> bool:
    """Checks whether Demucs weights already exist in the PC's local cache under `config.cache_dir`."""
    name = (model_name or config.demucs_model or "htdemucs_6s").strip()
    cache_dir = Path(config.cache_dir)
    repo_dirname, short_name = _demucs_hf_repo_dirname(name)

    # 1. HuggingFace hub cache (default layout used by demucs 4.x: models--adefossez--HTDemucs-6s/snapshots/...)
    hf_snapshots = cache_dir / "huggingface" / "hub" / repo_dirname / "snapshots"
    if hf_snapshots.is_dir():
        for snap_dir in hf_snapshots.iterdir():
            if not snap_dir.is_dir():
                continue
            has_weights = any(
                p.is_file() and p.stat().st_size > 0
                for p in snap_dir.glob("*.safetensors")
            )
            has_yaml = (snap_dir / f"{short_name}.yaml").is_file() or any(
                p.is_file() and p.stat().st_size > 0 for p in snap_dir.glob("*.yaml")
            )
            if has_weights and has_yaml:
                return True

    # 2. PyTorch Hub checkpoints (`cache_dir/torch/hub/checkpoints`: legacy Demucs `.th` / `.pt` weights)
    #    Exclude torchaudio MMS_FA checkpoint filenames (`model.pt`, `ctc_alignment_base_960h.pt`).
    torch_ckpts = cache_dir / "torch" / "hub" / "checkpoints"
    if torch_ckpts.is_dir():
        for ckpt in torch_ckpts.iterdir():
            if not ckpt.is_file() or ckpt.stat().st_size <= 0:
                continue
            if ckpt.suffix.lower() == ".th":
                return True
            if ckpt.suffix.lower() == ".pt" and ckpt.name.lower() not in (
                "model.pt",
                "ctc_alignment_base_960h.pt",
            ):
                return True

    # 3. Dedicated local Demucs cache directory (`cache_dir/demucs`)
    demucs_dir = cache_dir / "demucs"
    if demucs_dir.is_dir():
        for p in demucs_dir.rglob("*"):
            if (
                p.is_file()
                and p.stat().st_size > 0
                and p.suffix.lower() in (".th", ".pt", ".safetensors", ".yaml")
            ):
                return True

    return False


def _build_demucs_env(config: WorkerConfig, offline: bool) -> dict[str, str]:
    cache_dir = Path(config.cache_dir)
    torch_home = cache_dir / "torch"
    hf_home = cache_dir / "huggingface"
    torch_home.mkdir(parents=True, exist_ok=True)
    hf_home.mkdir(parents=True, exist_ok=True)

    env = os.environ.copy()
    env["TORCH_HOME"] = str(torch_home)
    env["HF_HOME"] = str(hf_home)
    env["XDG_CACHE_HOME"] = str(cache_dir)
    if offline:
        env["HF_HUB_OFFLINE"] = "1"
        env["TORCH_HUB_OFFLINE"] = "1"
    else:
        env.pop("HF_HUB_OFFLINE", None)
        env.pop("TORCH_HUB_OFFLINE", None)
    return env


def _run_ffmpeg(args: list[str]) -> None:
    cmd = [resolve_binary("ffmpeg"), "-y", "-hide_banner", "-loglevel", "error", *args]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"FFmpeg failed: {res.stderr.strip()}")


def separate_to_four_stems(
    input_audio: Path,
    output_dir: Path,
    config: WorkerConfig,
    audio_format: AudioFormat | None = None,
) -> tuple[Dict[str, Path], Path]:
    """Separates audio into Vocals, Guitar, Drums, and Others (Bass + Piano + Other).

    Returns:
        (encoded_stems_map, raw_vocals_wav_path)
        `raw_vocals_wav_path` is kept for Whisper forced-alignment before temp cleanup.
    """
    fmt: AudioFormat = audio_format or config.default_audio_format
    spec = FORMAT_SPEC[fmt]
    device = _detect_device()

    demucs_out = output_dir / "demucs_raw"
    demucs_out.mkdir(parents=True, exist_ok=True)

    # Hybrid Transformer Demucs (htdemucs*) supports at most 7.8s segments
    effective_segment = (
        min(config.demucs_segment, 7)
        if "htdemucs" in config.demucs_model.lower()
        else config.demucs_segment
    )

    # Run Demucs as an isolated subprocess so GPU VRAM is 100% freed before Whisper runs on 6GB cards
    cmd = [
        sys.executable,
        "-m",
        "demucs.separate",
        "-n",
        config.demucs_model,
        "-d",
        device,
        "--segment",
        str(effective_segment),
        "-o",
        str(demucs_out),
        str(input_audio),
    ]
    has_local_model = _has_local_demucs_model(config, config.demucs_model)
    if has_local_model:
        print(
            f"[demucs] Reusing local cached model '{config.demucs_model}' in {config.cache_dir} (offline)",
            file=sys.stderr,
            flush=True,
        )
    else:
        print(
            f"[demucs] Model '{config.demucs_model}' not found locally; performing one-time download to {config.cache_dir}...",
            file=sys.stderr,
            flush=True,
        )

    demucs_env = _build_demucs_env(config, offline=has_local_model)
    res = subprocess.run(cmd, capture_output=True, text=True, check=False, env=demucs_env)
    if res.returncode != 0 and has_local_model:
        stderr_low = (res.stderr or "").lower()
        if any(
            tok in stderr_low
            for tok in (
                "offline",
                "localentrynotfound",
                "cannot find",
                "not found",
                "no such file",
                "modelloadingerror",
                "connection",
                "download",
            )
        ):
            print(
                f"[demucs] Offline load for '{config.demucs_model}' missed a weight file; "
                f"retrying once with one-time download to {config.cache_dir}...",
                file=sys.stderr,
                flush=True,
            )
            online_env = _build_demucs_env(config, offline=False)
            res = subprocess.run(cmd, capture_output=True, text=True, check=False, env=online_env)
    if res.returncode != 0:
        raise RuntimeError(f"Demucs failed ({res.returncode}): {res.stderr.strip()[-800:]}")

    if config.unload_between_stages:
        release_gpu_memory()

    track_dir = demucs_out / config.demucs_model / input_audio.stem
    if not track_dir.exists():
        # Fallback: locate first subdirectory inside model output
        candidates = [p for p in (demucs_out / config.demucs_model).glob("*") if p.is_dir()]
        if not candidates:
            raise FileNotFoundError(f"Demucs output folder not found in {demucs_out}")
        track_dir = candidates[0]

    vocals_wav = track_dir / "vocals.wav"
    guitar_wav = track_dir / "guitar.wav"
    drums_wav = track_dir / "drums.wav"
    bass_wav = track_dir / "bass.wav"
    piano_wav = track_dir / "piano.wav"
    other_wav = track_dir / "other.wav"

    final_dir = output_dir / f"stems_{fmt}"
    final_dir.mkdir(parents=True, exist_ok=True)
    ext = spec["ext"]
    ff_args = spec["ffmpeg_args"]

    encoded: Dict[str, Path] = {}

    # Direct single stems: vocals, guitar, drums
    for stem_name, src_wav in (
        ("vocals", vocals_wav),
        ("guitar", guitar_wav),
        ("drums", drums_wav),
    ):
        dest = final_dir / f"{stem_name}.{ext}"
        if fmt == "wav":
            shutil.copy2(src_wav, dest)
        else:
            _run_ffmpeg(["-i", str(src_wav), *ff_args, str(dest)])
        encoded[stem_name] = dest

    # Merge bass + piano + other into JBL-style "others" with gentle headroom limiter
    other_inputs = [p for p in (bass_wav, piano_wav, other_wav) if p.exists()]
    others_dest = final_dir / f"others.{ext}"
    if len(other_inputs) == 1:
        if fmt == "wav":
            shutil.copy2(other_inputs[0], others_dest)
        else:
            _run_ffmpeg(["-i", str(other_inputs[0]), *ff_args, str(others_dest)])
    else:
        ffmpeg_inputs: list[str] = []
        for path in other_inputs:
            ffmpeg_inputs.extend(["-i", str(path)])
        filter_complex = (
            f"amix=inputs={len(other_inputs)}:duration=longest:dropout_transition=0:normalize=0,"
            "alimiter=limit=0.98:attack=5:release=50"
        )
        _run_ffmpeg([*ffmpeg_inputs, "-filter_complex", filter_complex, *ff_args, str(others_dest)])

    encoded["others"] = others_dest
    return encoded, vocals_wav
