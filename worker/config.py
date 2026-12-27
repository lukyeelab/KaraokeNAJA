"""Configuration for BandBox Karaoke AI Worker (Home PC 6GB/12GB & Modal Cloud GPU)."""

from __future__ import annotations

import ctypes
import functools
import json
import os
import re
import shutil
import socket
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

AudioFormat = Literal["flac", "opus", "wav"]
VramProfile = Literal["6gb", "12gb"]
WorkerRole = Literal["primary", "helper"]


def _load_dotenv_if_present() -> None:
    try:
        from dotenv import load_dotenv

        for candidate in (Path(__file__).parent / ".env", Path(__file__).parent.parent / ".env"):
            if candidate.exists():
                load_dotenv(candidate, override=False)
    except Exception:
        pass


_load_dotenv_if_present()


@functools.lru_cache(maxsize=16)
def resolve_binary(name: str) -> str:
    """Finds an external binary (ffmpeg, ffprobe, yt-dlp) even when PATH is minimal."""
    found = shutil.which(name)
    if found:
        return found

    worker_bin = Path(__file__).parent / "bin"
    for candidate in (worker_bin / f"{name}.exe", worker_bin / name):
        if candidate.exists():
            return str(candidate)

    venv_scripts = Path(sys.executable).parent
    for candidate in (venv_scripts / f"{name}.exe", venv_scripts / name):
        if candidate.exists():
            return str(candidate)

    if os.name == "nt":
        local_app = os.getenv("LOCALAPPDATA")
        if local_app:
            winget_links = Path(local_app) / "Microsoft" / "WinGet" / "Links" / f"{name}.exe"
            if winget_links.exists():
                return str(winget_links)
            winget_pkgs = Path(local_app) / "Microsoft" / "WinGet" / "Packages"
            if winget_pkgs.exists():
                for match in winget_pkgs.glob(f"*FFmpeg*/**/bin/{name}.exe"):
                    if match.exists():
                        return str(match)

    return name


@dataclass(frozen=True)
class WorkerConfig:
    vram_profile: VramProfile
    default_audio_format: AudioFormat
    demucs_model: str
    demucs_segment: int
    whisper_model: str
    concert_whisper_model: str
    whisper_compute_type: str
    unload_between_stages: bool
    enable_lane2_idle: bool
    lane2_poll_interval_sec: int
    worker_id: str
    worker_role: WorkerRole
    worker_auth_token: str
    gas_webapp_url: str
    gas_shared_secret: str
    supabase_url: str
    supabase_service_key: str
    temp_dir: Path
    stems_cache_dir: Path
    applio_dir: Path
    voices_dir: Path
    keep_local_stem_cache: bool = False

    @property
    def cache_dir(self) -> Path:
        return self.voices_dir.parent


def _slugify_worker_id(raw: str) -> str:
    cleaned = re.sub(r"[^a-z0-9_-]+", "-", raw.strip().lower()).strip("-_")
    return cleaned[:48] if cleaned else "home-pc"


def _default_worker_id() -> str:
    try:
        host = socket.gethostname()
        if host:
            return f"pc-{_slugify_worker_id(host)}"[:48]
    except Exception:
        pass
    return "home-pc"


def _read_system_ram_gb() -> float | None:
    if os.name != "nt":
        return None
    try:
        class _MemoryStatusEx(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        stat = _MemoryStatusEx()
        stat.dwLength = ctypes.sizeof(_MemoryStatusEx)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
            return round(stat.ullTotalPhys / (1024**3), 1)
    except Exception:
        pass
    return None


def query_nvidia_gpu_live() -> dict[str, Any]:
    """Queries live NVIDIA GPU stats via nvidia-smi without importing PyTorch."""
    try:
        res = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=4,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            first_line = next(
                (ln.strip() for ln in res.stdout.splitlines() if ln.strip()), ""
            )
            parts = [p.strip() for p in first_line.split(",")]
            if len(parts) >= 5:
                vram_total = int(float(parts[3]))
                if vram_total > 0:
                    return {
                        "hasGpu": True,
                        "name": parts[0],
                        "utilPct": int(float(parts[1])),
                        "vramUsedMb": int(float(parts[2])),
                        "vramTotalMb": vram_total,
                        "tempC": int(float(parts[4])),
                    }
    except Exception:
        pass
    return {
        "hasGpu": False,
        "name": "CPU Only (ไม่พบการ์ดจอ NVIDIA)",
        "utilPct": 0,
        "vramUsedMb": 0,
        "vramTotalMb": 0,
        "tempC": 0,
    }


def _extract_gpu_slug(gpu_name: str, has_gpu: bool) -> str:
    if not has_gpu:
        return "cpu"
    m = re.search(
        r"\b(rtx|gtx|rx|arc|quadro|tesla|l4|t4|a100|h100)\s*(\d+[a-z]?)(?:\s*(ti|super|xt))?\b",
        gpu_name,
        flags=re.IGNORECASE,
    )
    if m:
        parts = [p.lower() for p in m.groups() if p]
        return "".join(parts)[:18]
    return _slugify_worker_id(gpu_name)[:16] or "gpu"


def build_auto_worker_id(hostname: str, gpu_name: str, has_gpu: bool = True) -> str:
    host_slug = _slugify_worker_id(hostname or "home-pc")[:28]
    gpu_slug = _extract_gpu_slug(gpu_name, has_gpu)
    raw = f"pc-{host_slug}-{gpu_slug}"
    return raw[:48].rstrip("-_") or "home-pc"


def detect_machine_specs(allow_torch_fallback: bool = False) -> dict[str, Any]:
    """Detects live GPU/VRAM/RAM/CPU/hostname and recommends optimal AI worker settings."""
    gpu = query_nvidia_gpu_live()
    has_gpu = bool(gpu.get("hasGpu"))
    gpu_name = str(gpu.get("name") or "CPU Only (ไม่พบการ์ดจอ NVIDIA)")
    vram_total_mb = int(gpu.get("vramTotalMb") or 0)

    if not has_gpu and allow_torch_fallback:
        try:
            import torch

            if torch.cuda.is_available():
                props = torch.cuda.get_device_properties(0)
                vram_total_mb = int(props.total_memory // (1024**2))
                if vram_total_mb > 0:
                    has_gpu = True
                    gpu_name = str(getattr(props, "name", "NVIDIA GPU"))
        except Exception:
            pass

    try:
        hostname = socket.gethostname() or "home-pc"
    except Exception:
        hostname = "home-pc"
    cpu_cores = os.cpu_count() or 4
    ram_gb = _read_system_ram_gb()
    vram_gb = round(vram_total_mb / 1024.0, 1) if has_gpu and vram_total_mb > 0 else 0.0

    if has_gpu and vram_gb >= 10.0:
        rec_profile: VramProfile = "12gb"
        rec_whisper = "medium"
        # Pascal (sm_61, e.g. GTX 1080 Ti 11GB) lacks efficient CTranslate2 float16
        rec_compute = "int8" if "GTX 10" in gpu_name.upper() else "float16"
        rec_rvc_batch = 8
        unload_between = False
    else:
        rec_profile = "6gb"
        rec_whisper = "small"
        rec_compute = "int8"
        rec_rvc_batch = 4
        unload_between = True

    return {
        "hostname": hostname,
        "cpuCores": cpu_cores,
        "ramGb": ram_gb,
        "hasNvidiaGpu": has_gpu,
        "gpuName": gpu_name,
        "vramTotalMb": vram_total_mb,
        "vramGb": vram_gb,
        "recommendedVramProfile": rec_profile,
        "recommendedWhisperModel": rec_whisper,
        "recommendedWhisperCompute": rec_compute,
        "recommendedRvcBatch": rec_rvc_batch,
        "unloadBetweenStages": unload_between,
        "suggestedWorkerId": build_auto_worker_id(hostname, gpu_name, has_gpu=has_gpu),
    }


def _read_node_override(cache_root: Path) -> dict[str, str]:
    path = cache_root / "worker_node.json"
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            saved_host = data.get("detectedHostname")
            if isinstance(saved_host, str) and saved_host.strip():
                try:
                    current_host = (socket.gethostname() or "").strip()
                except Exception:
                    current_host = ""
                if current_host and saved_host.strip().lower() != current_host.lower():
                    return {}
            return {
                k: str(v).strip()
                for k, v in data.items()
                if isinstance(k, str) and isinstance(v, str) and v.strip()
            }
    except Exception:
        pass
    return {}


def _detect_auto_vram_profile() -> VramProfile:
    specs = detect_machine_specs(allow_torch_fallback=True)
    return "12gb" if specs.get("recommendedVramProfile") == "12gb" else "6gb"


def load_config() -> WorkerConfig:
    cache_root = (Path(__file__).parent / ".cache").resolve()
    node_override = _read_node_override(cache_root)

    raw_profile = (node_override.get("vramProfile") or os.getenv("VRAM_PROFILE", "auto")).strip().lower()
    if raw_profile == "12gb":
        vram_profile: VramProfile = "12gb"
    elif raw_profile == "6gb":
        vram_profile = "6gb"
    else:
        vram_profile = _detect_auto_vram_profile()

    raw_role = (node_override.get("role") or os.getenv("WORKER_ROLE", "primary")).strip().lower()
    worker_role: WorkerRole = "helper" if raw_role == "helper" else "primary"

    raw_worker_id = (node_override.get("workerId") or os.getenv("WORKER_ID", "")).strip()
    worker_id = _slugify_worker_id(raw_worker_id) if raw_worker_id else _default_worker_id()

    raw_fmt = os.getenv("DEFAULT_AUDIO_FORMAT", "flac").strip().lower()
    audio_format: AudioFormat = raw_fmt if raw_fmt in ("flac", "opus", "wav") else "flac"  # type: ignore[assignment]

    if vram_profile == "12gb":
        default_segment = 7
        default_whisper_model = "medium"
        default_whisper_compute = "float16"
        unload_between = False
    else:
        # Optimized for NVIDIA GTX 1060 6GB (Pascal sm_61): avoids CUDA OOM (htdemucs max segment is 7.8s)
        default_segment = 7
        default_whisper_model = "small"
        default_whisper_compute = "int8"
        unload_between = True

    whisper_model = node_override.get("whisperModel") or os.getenv("WHISPER_MODEL", default_whisper_model)
    concert_whisper_model = os.getenv("CONCERT_WHISPER_MODEL", "large-v3-turbo")
    whisper_compute = node_override.get("whisperCompute") or os.getenv("WHISPER_COMPUTE_TYPE", default_whisper_compute)

    segment = int(os.getenv("DEMUCS_SEGMENT", str(default_segment)))
    demucs_model = os.getenv("DEMUCS_MODEL", "htdemucs_6s")
    if "htdemucs" in demucs_model.lower() and segment > 7:
        segment = 7
    temp_dir = Path(os.getenv("WORKER_TEMP_DIR", str(Path(__file__).parent / "tmp_jobs"))).resolve()
    temp_dir.mkdir(parents=True, exist_ok=True)

    # Keep all AI model caches (Demucs, Whisper, PyTorch) and local stem cache on Drive D: instead of Drive C:
    torch_cache = cache_root / "torch"
    hf_cache = cache_root / "huggingface"
    stems_cache = cache_root / "stems"
    voices_dir = cache_root / "voices"
    applio_dir = (Path(__file__).parent / "applio").resolve()
    torch_cache.mkdir(parents=True, exist_ok=True)
    hf_cache.mkdir(parents=True, exist_ok=True)
    stems_cache.mkdir(parents=True, exist_ok=True)
    voices_dir.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("TORCH_HOME", str(torch_cache))
    os.environ.setdefault("HF_HOME", str(hf_cache))
    os.environ.setdefault("XDG_CACHE_HOME", str(cache_root))
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

    return WorkerConfig(
        vram_profile=vram_profile,
        default_audio_format=audio_format,
        demucs_model=demucs_model,
        demucs_segment=segment,
        whisper_model=whisper_model,
        concert_whisper_model=concert_whisper_model,
        whisper_compute_type=whisper_compute,
        unload_between_stages=unload_between,
        enable_lane2_idle=os.getenv("ENABLE_LANE2_IDLE", "true").strip().lower() == "true",
        lane2_poll_interval_sec=int(os.getenv("LANE2_POLL_INTERVAL_SEC", "4")),
        worker_id=worker_id,
        worker_role=worker_role,
        worker_auth_token=os.getenv("WORKER_AUTH_TOKEN", ""),
        gas_webapp_url=os.getenv("GAS_WEBAPP_URL", ""),
        gas_shared_secret=os.getenv("GAS_SHARED_SECRET", ""),
        supabase_url=os.getenv("SUPABASE_URL", os.getenv("NEXT_PUBLIC_SUPABASE_URL", "")),
        supabase_service_key=os.getenv("SUPABASE_SERVICE_ROLE_KEY", ""),
        temp_dir=temp_dir,
        stems_cache_dir=stems_cache,
        applio_dir=applio_dir,
        voices_dir=voices_dir,
        keep_local_stem_cache=os.getenv("KEEP_LOCAL_STEM_CACHE", "false").strip().lower() == "true",
    )
