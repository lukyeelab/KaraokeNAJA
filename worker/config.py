"""Configuration for BandBox Karaoke AI Worker (Home PC 6GB/12GB & Modal Cloud GPU)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

AudioFormat = Literal["flac", "opus", "wav"]
VramProfile = Literal["6gb", "12gb"]


def _load_dotenv_if_present() -> None:
    try:
        from dotenv import load_dotenv

        for candidate in (Path(__file__).parent / ".env", Path(__file__).parent.parent / ".env"):
            if candidate.exists():
                load_dotenv(candidate, override=False)
    except Exception:
        pass


_load_dotenv_if_present()


@dataclass(frozen=True)
class WorkerConfig:
    vram_profile: VramProfile
    default_audio_format: AudioFormat
    demucs_model: str
    demucs_segment: int
    whisper_model: str
    whisper_compute_type: str
    unload_between_stages: bool
    enable_lane2_idle: bool
    lane2_poll_interval_sec: int
    worker_id: str
    worker_auth_token: str
    gas_webapp_url: str
    gas_shared_secret: str
    supabase_url: str
    supabase_service_key: str
    temp_dir: Path


def load_config() -> WorkerConfig:
    raw_profile = os.getenv("VRAM_PROFILE", "6gb").strip().lower()
    vram_profile: VramProfile = "12gb" if raw_profile == "12gb" else "6gb"

    raw_fmt = os.getenv("DEFAULT_AUDIO_FORMAT", "flac").strip().lower()
    audio_format: AudioFormat = raw_fmt if raw_fmt in ("flac", "opus", "wav") else "flac"  # type: ignore[assignment]

    if vram_profile == "12gb":
        default_segment = 16
        whisper_model = os.getenv("WHISPER_MODEL", "medium")
        whisper_compute = os.getenv("WHISPER_COMPUTE_TYPE", "float16")
        unload_between = False
    else:
        # Optimized for NVIDIA GTX 1060 6GB (Pascal sm_61): avoids CUDA OOM
        default_segment = 8
        whisper_model = os.getenv("WHISPER_MODEL", "small")
        whisper_compute = os.getenv("WHISPER_COMPUTE_TYPE", "int8")
        unload_between = True

    segment = int(os.getenv("DEMUCS_SEGMENT", str(default_segment)))
    temp_dir = Path(os.getenv("WORKER_TEMP_DIR", str(Path(__file__).parent / "tmp_jobs"))).resolve()
    temp_dir.mkdir(parents=True, exist_ok=True)

    # Keep all AI model caches (Demucs, Whisper, PyTorch) on Drive D: instead of Drive C:
    cache_root = (Path(__file__).parent / ".cache").resolve()
    torch_cache = cache_root / "torch"
    hf_cache = cache_root / "huggingface"
    torch_cache.mkdir(parents=True, exist_ok=True)
    hf_cache.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("TORCH_HOME", str(torch_cache))
    os.environ.setdefault("HF_HOME", str(hf_cache))
    os.environ.setdefault("XDG_CACHE_HOME", str(cache_root))

    return WorkerConfig(
        vram_profile=vram_profile,
        default_audio_format=audio_format,
        demucs_model=os.getenv("DEMUCS_MODEL", "htdemucs_6s"),
        demucs_segment=segment,
        whisper_model=whisper_model,
        whisper_compute_type=whisper_compute,
        unload_between_stages=unload_between,
        enable_lane2_idle=os.getenv("ENABLE_LANE2_IDLE", "true").strip().lower() == "true",
        lane2_poll_interval_sec=int(os.getenv("LANE2_POLL_INTERVAL_SEC", "15")),
        worker_id=os.getenv("WORKER_ID", f"home-pc-{vram_profile}"),
        worker_auth_token=os.getenv("WORKER_AUTH_TOKEN", ""),
        gas_webapp_url=os.getenv("GAS_WEBAPP_URL", ""),
        gas_shared_secret=os.getenv("GAS_SHARED_SECRET", ""),
        supabase_url=os.getenv("SUPABASE_URL", os.getenv("NEXT_PUBLIC_SUPABASE_URL", "")),
        supabase_service_key=os.getenv("SUPABASE_SERVICE_ROLE_KEY", ""),
        temp_dir=temp_dir,
    )
