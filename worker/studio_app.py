"""BandBox AI Studio — Desktop Supervisor & Control Center (127.0.0.1:8788).

Manages:
1. Local FastAPI GPU AI Worker (`uvicorn main:app --host 0.0.0.0 --port 8787`)
2. Automatic Cloudflare HTTPS Tunnel (`worker/bin/cloudflared.exe`)
   - Default zero-config Quick Tunnel (`https://*.trycloudflare.com`) or optional Named Tunnel
3. Live Supabase Worker Registry (`public.rooms` reserved row `__WORKER_REGISTRY__`)
   - Publishes heartbeat + live Tunnel URL every 8s while running
   - Immediately publishes `status: "offline"` when user clicks Stop / Close so Vercel shows OFFLINE right away
"""

from __future__ import annotations

import argparse
import collections
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import requests

from config import build_auto_worker_id, detect_machine_specs, query_nvidia_gpu_live

WORKER_DIR = Path(__file__).resolve().parent
LOGS_DIR = WORKER_DIR / "logs"
CACHE_DIR = WORKER_DIR / ".cache"
BIN_DIR = WORKER_DIR / "bin"
UI_HTML_PATH = WORKER_DIR / "studio_ui.html"
ASSETS_DIR = WORKER_DIR / "assets"
ICON_ICO_PATH = ASSETS_DIR / "bandbox-studio.ico"
ICON_PNG_PATH = ASSETS_DIR / "bandbox-studio.png"
REGISTRY_CODE = "__WORKER_REGISTRY__"
NODE_REGISTRY_PREFIX = "__WORKER_NODE__"
NODE_CONFIG_PATH = CACHE_DIR / "worker_node.json"
VERSION_META_PATH = CACHE_DIR / "installed_version.json"
DEFAULT_UPDATE_REPO = "lukyeelab/KaraokeNAJA"
DEFAULT_UPDATE_BRANCH = "main"
TRYCLOUDFLARE_RE = re.compile(r"https://(?:[a-z0-9-]+\.)+trycloudflare\.com", re.IGNORECASE)
SUPERVISOR_PORT = 8788


def _slugify_node_id(raw: str) -> str:
    cleaned = re.sub(r"[^a-z0-9_-]+", "-", raw.strip().lower()).strip("-_")
    return cleaned[:48] if cleaned else "home-pc"


def _default_node_id() -> str:
    try:
        host = socket.gethostname()
        if host:
            return f"pc-{_slugify_node_id(host)}"[:48]
    except Exception:
        pass
    return "home-pc"


def _load_raw_node_config() -> dict[str, Any]:
    if not NODE_CONFIG_PATH.exists():
        return {}
    try:
        raw = json.loads(NODE_CONFIG_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            return raw
    except Exception:
        pass
    return {}


def _load_node_config(env_cfg: dict[str, str]) -> dict[str, Any]:
    persisted = _load_raw_node_config()
    raw_id = str(persisted.get("workerId") or "").strip() or env_cfg.get("WORKER_ID", "").strip()
    worker_id = _slugify_node_id(raw_id) if raw_id else _default_node_id()
    raw_role = (
        str(persisted.get("role") or "").strip() or env_cfg.get("WORKER_ROLE", "primary")
    ).strip().lower()
    role = "helper" if raw_role == "helper" else "primary"
    merged = dict(persisted)
    merged["workerId"] = worker_id
    merged["role"] = role
    return merged


def _save_node_config(
    worker_id: str, role: str, extra: dict[str, Any] | None = None
) -> dict[str, Any]:
    clean_id = _slugify_node_id(worker_id)
    clean_role = "helper" if str(role).strip().lower() == "helper" else "primary"
    NODE_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload: dict[str, Any] = dict(extra or {})
    payload["workerId"] = clean_id
    payload["role"] = clean_role
    NODE_CONFIG_PATH.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return payload


def _has_local_voice_models() -> bool:
    voices_dir = CACHE_DIR / "voices"
    if not voices_dir.exists():
        return False
    try:
        return any(p.is_dir() for p in voices_dir.iterdir())
    except Exception:
        return False


def _read_local_installed_version() -> dict[str, Any]:
    """Reads local installed commit SHA from `.git` (dev PC) or `installed_version.json` (portable PCs)."""
    root_git = WORKER_DIR.parent / ".git"
    if root_git.exists():
        try:
            res = subprocess.run(
                ["git", "-C", str(WORKER_DIR.parent), "rev-parse", "--short", "HEAD"],
                capture_output=True,
                text=True,
                timeout=2,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                return {"sha": res.stdout.strip()[:7], "message": None, "updatedAt": None}
        except Exception:
            pass
    if VERSION_META_PATH.exists():
        try:
            data = json.loads(VERSION_META_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("sha"), str) and data["sha"].strip():
                return {
                    "sha": data["sha"].strip()[:7],
                    "message": data.get("message"),
                    "updatedAt": data.get("updatedAt"),
                }
        except Exception:
            pass
    return {"sha": None, "message": None, "updatedAt": None}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _now_hhmmss() -> str:
    return datetime.now().strftime("%H:%M:%S")


def _load_env_file() -> dict[str, str]:
    env: dict[str, str] = {}
    for candidate in (WORKER_DIR / ".env", WORKER_DIR.parent / ".env"):
        if not candidate.exists():
            continue
        for raw_line in candidate.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            env.setdefault(k.strip(), v.strip())
    return env


def _build_child_env(env_cfg: dict[str, str]) -> dict[str, str]:
    env = os.environ.copy()
    env.update(env_cfg)
    for sub in ("torch", "huggingface", "tmp", "applio_config"):
        (CACHE_DIR / sub).mkdir(parents=True, exist_ok=True)
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    applio_cfg = CACHE_DIR / "applio_config" / "config.json"
    if not applio_cfg.exists():
        applio_cfg.write_text("{}\n", encoding="utf-8")

    env["TORCH_HOME"] = str(CACHE_DIR / "torch")
    env["HF_HOME"] = str(CACHE_DIR / "huggingface")
    env["XDG_CACHE_HOME"] = str(CACHE_DIR)
    env["TMP"] = str(CACHE_DIR / "tmp")
    env["TEMP"] = str(CACHE_DIR / "tmp")
    env["APPLIO_CONFIG_DIR"] = str(CACHE_DIR / "applio_config")
    env["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"
    env["PYTHONUTF8"] = "1"
    env["PYTHONUNBUFFERED"] = "1"

    venv_scripts = str(WORKER_DIR / ".venv" / "Scripts")
    env["PATH"] = f"{venv_scripts};{BIN_DIR};{env.get('PATH', '')}"
    return env


def _kill_process_tree(proc: subprocess.Popen[str] | None) -> None:
    if proc is None:
        return
    try:
        if proc.poll() is not None:
            return
    except Exception:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
            capture_output=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            check=False,
        )
    else:
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


def _kill_stale_worker_processes() -> None:
    """Terminates any leftover standalone uvicorn:8787 or cloudflared processes so Supervisor owns them."""
    if os.name != "nt":
        return
    ps_cmd = (
        "Get-CimInstance Win32_Process | Where-Object { "
        "$_.ProcessId -ne $PID -and ("
        "($_.Name -like 'python*' -and ($_.CommandLine -like '*uvicorn*8787*' -or $_.CommandLine -like '*applio*')) "
        "-or ($_.Name -like 'cloudflared*' -and ($_.CommandLine -like '*8787*' -or $_.CommandLine -like '*tunnel*'))"
        ") } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
    )
    subprocess.run(
        ["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps_cmd],
        capture_output=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        check=False,
    )


def _query_nvidia_smi() -> dict[str, Any]:
    return query_nvidia_gpu_live()


def _rmtree_force(target: Path) -> int:
    """Recursively deletes a file or directory (handling Windows read-only `.git` pack files) and returns bytes freed."""
    if not target.exists():
        return 0
    total_bytes = 0
    try:
        if target.is_file() or target.is_symlink():
            total_bytes = target.stat().st_size
            try:
                os.chmod(target, stat.S_IWRITE)
            except OSError:
                pass
            target.unlink(missing_ok=True)
            return total_bytes
        for f in target.rglob("*"):
            if f.is_file():
                try:
                    total_bytes += f.stat().st_size
                except OSError:
                    pass
    except OSError:
        pass

    def _handle_ro(func: Any, p: str, _exc_info: Any) -> None:
        try:
            os.chmod(p, stat.S_IWRITE)
            func(p)
        except OSError:
            pass

    try:
        if sys.version_info >= (3, 12):
            shutil.rmtree(target, onexc=_handle_ro)
        else:
            shutil.rmtree(target, onerror=_handle_ro)
    except OSError:
        shutil.rmtree(target, ignore_errors=True)

    return total_bytes


def _classify_tunnel_error(line: str) -> tuple[str | None, bool]:
    """Extracts a concise Thai diagnosis from a cloudflared log line + whether it's a 429 rate-limit."""
    low = str(line or "").lower()
    if not low.strip():
        return None, False
    if "429" in low or "too many requests" in low or "rate limit" in low:
        return (
            "Cloudflare จำกัดคำขอชั่วคราว (429) — จะพักรอแล้วเชื่อมใหม่อัตโนมัติ (รีสตาร์ท Router เพื่อหลุดทันทีได้)",
            True,
        )
    if ("quic" in low or "udp" in low) and any(
        k in low for k in ("err", "failed", "timeout", "deadline", "refused")
    ):
        return (
            "ติดบล็อก QUIC (UDP) — จะสลับเป็น HTTP/2 (TCP 443 + IPv4) ให้อัตโนมัติ",
            False,
        )
    if "failed to request quick tunnel" in low:
        return (
            "ขอ Quick Tunnel จาก Cloudflare ไม่สำเร็จ — จะลองเชื่อมใหม่อัตโนมัติ",
            False,
        )
    if any(k in low for k in ("context deadline exceeded", "i/o timeout", "no such host")):
        return (
            "เชื่อมต่อ Cloudflare ช้าผิดปกติ/DNS ไม่ตอบสนอง — กำลังลอง HTTP/2 (IPv4)",
            False,
        )
    if "err " in low and any(k in low for k in ("dial", "connect", "handshake", "tls", "wsarecv", "eof")):
        return (
            "เชื่อมต่อ Cloudflare Edge ไม่สำเร็จ — กำลังสลับเป็น HTTP/2 (TCP 443)",
            False,
        )
    return None, False


def _measure_local_stems_cache() -> dict[str, Any]:
    stems_root = CACHE_DIR / "stems"
    total_bytes = 0
    folder_count = 0
    if stems_root.exists():
        try:
            for child in stems_root.iterdir():
                if child.is_dir():
                    folder_count += 1
                    for f in child.rglob("*"):
                        if f.is_file():
                            try:
                                total_bytes += f.stat().st_size
                            except OSError:
                                pass
                elif child.is_file():
                    try:
                        total_bytes += child.stat().st_size
                    except OSError:
                        pass
        except OSError:
            pass
    return {
        "stemBytes": total_bytes,
        "stemMb": round(total_bytes / (1024 * 1024), 1),
        "stemFolders": folder_count,
    }


class StudioSupervisor:
    def __init__(self) -> None:
        self.env_cfg = _load_env_file()
        self.node_cfg: dict[str, Any] = _load_node_config(self.env_cfg)
        self.machine_specs: dict[str, Any] = {}
        self.child_env = _build_child_env(self.env_cfg)
        self.lock = threading.RLock()
        self.stop_event = threading.Event()
        self.shutdown_requested = False

        self.worker_proc: subprocess.Popen[str] | None = None
        self.tunnel_proc: subprocess.Popen[str] | None = None

        self.desired_running = False
        self.status = "offline"  # offline | starting | online | busy | stopping
        self.tunnel_status = "offline"  # offline | connecting | online | unavailable
        self.tunnel_url: str | None = None
        self.tunnel_mode = "quick"
        self.tunnel_protocol = "auto"
        self.tunnel_error: str | None = None
        self.tunnel_started_at = 0.0
        self.tunnel_next_retry_at = 0.0
        self.tunnel_fail_count = 0
        self.tunnel_rate_limited = False
        self.tunnel_retry_scheduled = False
        self.last_error: str | None = None

        self.health_cache: dict[str, Any] = {}
        self.voices_cache: dict[str, Any] = {}
        self.gpu_stats: dict[str, Any] = _query_nvidia_smi()
        self.queue_counts: dict[str, int] = {"pending": 0, "ready": 0}
        self.local_cache_stats: dict[str, Any] = _measure_local_stems_cache()
        self.cluster_workers: list[dict[str, Any]] = []
        self.last_counts_at = 0.0
        self.last_presence_at: str | None = None
        self.supabase_synced = False
        self.drive_configured = bool(
            self.env_cfg.get("GAS_WEBAPP_URL") and self.env_cfg.get("GAS_SHARED_SECRET")
        )
        self.vercel_url = (
            self.env_cfg.get("VERCEL_APP_URL")
            or "https://karaokeforlukyee.vercel.app"
        )

        self.logs: collections.deque[str] = collections.deque(maxlen=250)
        self.activity: collections.deque[dict[str, str]] = collections.deque(maxlen=20)
        local_ver = _read_local_installed_version()
        self.update_info: dict[str, Any] = {
            "checked": False,
            "hasUpdate": False,
            "localSha": local_ver.get("sha"),
            "remoteSha": None,
            "remoteMessage": None,
            "repo": self.env_cfg.get("UPDATE_GITHUB_REPO", DEFAULT_UPDATE_REPO).strip() or DEFAULT_UPDATE_REPO,
            "branch": self.env_cfg.get("UPDATE_GITHUB_BRANCH", DEFAULT_UPDATE_BRANCH).strip() or DEFAULT_UPDATE_BRANCH,
        }

        self.auto_configure_machine(force=False, restart_if_running=False)

        self.monitor_thread = threading.Thread(target=self._monitor_loop, daemon=True)
        self.monitor_thread.start()
        threading.Timer(4.0, self.check_for_update).start()

    def check_for_update(self) -> dict[str, Any]:
        """Checks GitHub main branch for a newer commit than this PC's installed version."""
        with self.lock:
            repo = str((getattr(self, "update_info", None) or {}).get("repo") or DEFAULT_UPDATE_REPO)
            branch = str((getattr(self, "update_info", None) or {}).get("branch") or DEFAULT_UPDATE_BRANCH)
        local_ver = _read_local_installed_version()
        local_sha = local_ver.get("sha")
        try:
            res = requests.get(
                f"https://api.github.com/repos/{repo}/commits/{branch}",
                headers={"User-Agent": "BandBoxStudio/1.0"},
                timeout=6,
            )
            if res.status_code != 200:
                return dict(getattr(self, "update_info", {}) or {})
            payload = res.json()
            full_sha = str(payload.get("sha") or "").strip()
            remote_sha = full_sha[:7] if len(full_sha) >= 7 else None
            raw_msg = str(((payload.get("commit") or {}).get("message")) or "").strip()
            remote_msg = raw_msg.splitlines()[0].strip() if raw_msg else None
            has_update = bool(
                remote_sha and (not local_sha or remote_sha.lower() != str(local_sha).lower())
            )
            info = {
                "checked": True,
                "hasUpdate": has_update,
                "localSha": local_sha,
                "remoteSha": remote_sha,
                "remoteMessage": remote_msg,
                "repo": repo,
                "branch": branch,
                "checkedAt": _now_hhmmss(),
            }
            with self.lock:
                self.update_info = info
            return info
        except Exception:
            return dict(getattr(self, "update_info", {}) or {})

    def run_self_update(self) -> dict[str, Any]:
        updater = WORKER_DIR / "update-studio.ps1"
        if not updater.exists():
            return {"ok": False, "error": "ไม่พบไฟล์ worker/update-studio.ps1"}
        if os.name != "nt":
            return {"ok": False, "error": "OTA self-update is supported on Windows only"}
        with self.lock:
            repo = str((getattr(self, "update_info", None) or {}).get("repo") or DEFAULT_UPDATE_REPO)
            branch = str((getattr(self, "update_info", None) or {}).get("branch") or DEFAULT_UPDATE_BRANCH)
        subprocess.Popen(
            [
                "powershell.exe",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(updater),
                "-Repo",
                repo,
                "-Branch",
                branch,
            ],
            cwd=str(WORKER_DIR),
        )
        self._add_activity(
            f"กำลังอัปเดตโปรแกรม BandBox AI Studio จาก {repo} ({branch}) — แอปจะปิดและเปิดใหม่ให้อัตโนมัติ...",
            "info",
        )
        return {"ok": True, "updating": True, "state": self.get_state()}

    def auto_configure_machine(
        self, force: bool = False, restart_if_running: bool = False
    ) -> dict[str, Any]:
        """Inspects live PC hardware (GPU/VRAM/RAM/CPU/hostname) and auto-tunes worker settings."""
        specs = detect_machine_specs(allow_torch_fallback=False)
        saved = _load_raw_node_config()
        old_id = str(self.node_cfg.get("workerId") or "").strip()
        old_role = str(self.node_cfg.get("role") or "primary").strip()

        saved_host = str(saved.get("detectedHostname") or "").strip()
        saved_gpu = str(saved.get("detectedGpu") or "").strip()
        same_host = bool(saved_host) and saved_host.lower() == str(specs["hostname"]).lower()
        same_gpu = bool(saved_gpu) and saved_gpu == str(specs["gpuName"])
        needs_reconfig = force or (not saved) or (not same_host) or (not same_gpu)

        ram_part = f" • RAM {specs['ramGb']} GB" if specs.get("ramGb") else ""
        vram_part = (
            f" ({specs['vramGb']} GB VRAM{ram_part} • {specs['cpuCores']} คอร์)"
            if specs.get("hasNvidiaGpu")
            else f" (CPU Mode{ram_part} • {specs['cpuCores']} คอร์)"
        )

        if needs_reconfig:
            if same_host and str(saved.get("workerId") or "").strip():
                worker_id = _slugify_node_id(str(saved["workerId"]))
            elif (
                not saved
                and self.env_cfg.get("WORKER_ID", "").strip()
                and _has_local_voice_models()
            ):
                worker_id = _slugify_node_id(self.env_cfg["WORKER_ID"])
            else:
                worker_id = build_auto_worker_id(
                    str(specs["hostname"]),
                    str(specs["gpuName"]),
                    has_gpu=bool(specs["hasNvidiaGpu"]),
                )

            vram_profile = str(specs["recommendedVramProfile"])
            whisper_model = str(specs["recommendedWhisperModel"])
            whisper_compute = str(specs["recommendedWhisperCompute"])

            if same_host and bool(saved.get("roleLocked")) and not force:
                role = "helper" if str(saved.get("role", "")).lower() == "helper" else "primary"
                role_locked = True
                role_reason = "ตามที่ตั้งค่าล็อกไว้"
            else:
                self._refresh_cluster_workers(timeout=4)
                with self.lock:
                    cluster_snapshot = list(self.cluster_workers)
                other_primary = any(
                    w.get("role") == "primary" and w.get("workerId") != worker_id
                    for w in cluster_snapshot
                )
                if other_primary:
                    role = "helper"
                    role_reason = "พบเครื่องหลักออนไลน์อยู่แล้ว"
                elif (
                    same_host
                    and str(saved.get("role", "")).lower() in ("primary", "helper")
                    and not force
                ):
                    role = str(saved["role"]).lower()
                    role_reason = "ใช้บทบาทเดิมของเครื่องนี้"
                else:
                    role = "primary"
                    role_reason = "ยังไม่มีเครื่องหลักออนไลน์"
                role_locked = False

            updated_cfg = _save_node_config(
                worker_id,
                role,
                extra={
                    "roleLocked": role_locked,
                    "vramProfile": vram_profile,
                    "whisperModel": whisper_model,
                    "whisperCompute": whisper_compute,
                    "detectedHostname": specs["hostname"],
                    "detectedGpu": specs["gpuName"],
                    "detectedVramGb": specs["vramGb"],
                    "detectedRamGb": specs["ramGb"],
                    "detectedCpuCores": specs["cpuCores"],
                    "autoConfiguredAt": _now_iso(),
                },
            )
            role_th = "เครื่องหลัก" if role == "primary" else "เครื่องช่วย"
            self._add_activity(
                f"สแกนสเปคอัตโนมัติ: {specs['gpuName']}{vram_part} → โปรไฟล์ {vram_profile.upper()} ({whisper_model}/{whisper_compute}) • {role_th} ({role_reason})",
                "success",
            )
        else:
            worker_id = _slugify_node_id(str(saved.get("workerId") or specs["suggestedWorkerId"]))
            role = "helper" if str(saved.get("role", "")).lower() == "helper" else "primary"
            vram_profile = str(saved.get("vramProfile") or specs["recommendedVramProfile"])
            whisper_model = str(saved.get("whisperModel") or specs["recommendedWhisperModel"])
            whisper_compute = str(saved.get("whisperCompute") or specs["recommendedWhisperCompute"])
            updated_cfg = dict(saved)
            updated_cfg["workerId"] = worker_id
            updated_cfg["role"] = role
            updated_cfg["vramProfile"] = vram_profile
            updated_cfg["whisperModel"] = whisper_model
            updated_cfg["whisperCompute"] = whisper_compute
            self._add_activity(
                f"ตรวจพบสเปคเครื่องเดิม: {specs['gpuName']}{vram_part} → ใช้โปรไฟล์ {vram_profile.upper()} ({whisper_model}/{whisper_compute})",
                "info",
            )

        with self.lock:
            was_running = self.desired_running
            self.machine_specs = specs
            self.gpu_stats = _query_nvidia_smi()
            self.node_cfg = updated_cfg
            self.env_cfg["WORKER_ID"] = updated_cfg["workerId"]
            self.env_cfg["WORKER_ROLE"] = updated_cfg["role"]
            self.env_cfg["VRAM_PROFILE"] = updated_cfg["vramProfile"]
            self.env_cfg["WHISPER_MODEL"] = updated_cfg["whisperModel"]
            self.env_cfg["WHISPER_COMPUTE_TYPE"] = updated_cfg["whisperCompute"]
            self.child_env = _build_child_env(self.env_cfg)

        if restart_if_running and was_running:
            if old_id and old_id != updated_cfg["workerId"]:
                self._publish_supabase_presence(
                    online=False, override_worker_id=old_id, override_role=old_role
                )
            self.restart_services()
        return self.get_state()

    def _add_activity(self, message: str, level: str = "info") -> None:
        with self.lock:
            self.activity.appendleft({"time": _now_hhmmss(), "message": message, "level": level})

    def _add_log(self, prefix: str, line: str) -> None:
        clean = line.rstrip()
        if not clean:
            return
        with self.lock:
            self.logs.append(f"[{_now_hhmmss()}] [{prefix}] {clean}")

    def _supabase_headers(self, upsert: bool = False) -> dict[str, str]:
        key = self.env_cfg.get("SUPABASE_SERVICE_ROLE_KEY", "")
        headers = {
            "apikey": key,
            "Content-Type": "application/json",
            "User-Agent": "BandBoxStudioSupervisor/1.0",
        }
        if upsert:
            headers["Prefer"] = "resolution=merge-duplicates,return=minimal"
        if key.startswith("eyJ"):
            headers["Authorization"] = f"Bearer {key}"
        return headers

    def _publish_supabase_presence(
        self,
        online: bool,
        override_worker_id: str | None = None,
        override_role: str | None = None,
    ) -> bool:
        sb_url = self.env_cfg.get("SUPABASE_URL", "")
        sb_key = self.env_cfg.get("SUPABASE_SERVICE_ROLE_KEY", "")
        if not sb_url or not sb_key:
            return False

        with self.lock:
            h = dict(self.health_cache)
            v_dict = self.voices_cache if isinstance(self.voices_cache, dict) else {}
            v_active = v_dict.get("active") or {}
            v_rvc = v_dict.get("rvc") or {}
            v_list = v_dict.get("voices") or []
            rvc_ready = bool(v_rvc.get("ready")) if online else False
            voice_count = (
                sum(1 for item in v_list if isinstance(item, dict) and item.get("status") == "ready")
                if online
                else 0
            )
            pub_url = self.tunnel_url if online else None
            gpu_name = h.get("gpu") or self.gpu_stats.get("name") or "NVIDIA GPU"
            raw_vram_mb = self.gpu_stats.get("vramTotalMb")
            default_vram_gb = round(raw_vram_mb / 1024, 1) if raw_vram_mb is not None else 0.0
            vram_gb = h.get("vram_gb") if h.get("vram_gb") is not None else default_vram_gb
            worker_id = override_worker_id or self.node_cfg.get("workerId") or _default_node_id()
            worker_role = override_role or self.node_cfg.get("role") or "primary"
            vram_profile = h.get("vram_profile") or self.env_cfg.get("VRAM_PROFILE") or (
                "12gb" if float(vram_gb or 0) >= 10.0 else "6gb"
            )

            task_label = self._compute_active_task_label(h, self.voices_cache) if online else None
            settings_payload = {
                "workerId": worker_id,
                "role": worker_role,
                "hostname": socket.gethostname(),
                "status": "online" if online else "offline",
                "publicUrl": pub_url,
                "rvcReady": rvc_ready,
                "voiceCount": voice_count,
                "gpu": gpu_name,
                "vramGb": vram_gb,
                "vramProfile": vram_profile,
                "busyLane1": bool(h.get("busy_lane1")) if online else False,
                "busyLane2": bool(h.get("busy_lane2")) if online else False,
                "currentSongId": h.get("current_song_id") if online else None,
                "currentTaskLabel": task_label,
                "trainingVoiceId": v_active.get("training_voice_id") if online else None,
                "convertingSongId": v_active.get("converting_song_id") if online else None,
                "convertingStage": v_active.get("converting_stage") if online else None,
                "heartbeatAt": _now_iso(),
            }

        node_code = f"{NODE_REGISTRY_PREFIX}{worker_id}"
        rows_to_upsert = [
            {
                "code": node_code,
                "name": f"BandBox AI Node ({worker_id})",
                "host_secret_hash": "system_reserved_worker_registry",
                "settings": settings_payload,
            }
        ]
        # Only `primary` mirrors to the legacy single-row `__WORKER_REGISTRY__` for backwards compatibility.
        # `helper` PCs NEVER overwrite or mark offline the legacy primary row!
        if worker_role == "primary":
            rows_to_upsert.append(
                {
                    "code": REGISTRY_CODE,
                    "name": "BandBox AI Worker Registry",
                    "host_secret_hash": "system_reserved_worker_registry",
                    "settings": settings_payload,
                }
            )

        try:
            ok = True
            for row in rows_to_upsert:
                res = requests.post(
                    f"{sb_url.rstrip('/')}/rest/v1/rooms?on_conflict=code",
                    headers=self._supabase_headers(upsert=True),
                    json=row,
                    timeout=8,
                )
                if res.status_code not in (200, 201, 204):
                    ok = False
            with self.lock:
                self.supabase_synced = ok
                if ok:
                    self.last_presence_at = _now_hhmmss()
            return ok
        except Exception as exc:
            self._add_log("SYNC", f"Supabase presence error: {exc}")
            with self.lock:
                self.supabase_synced = False
            return False

    def _refresh_cluster_workers(self, timeout: int = 8) -> None:
        sb_url = self.env_cfg.get("SUPABASE_URL", "")
        sb_key = self.env_cfg.get("SUPABASE_SERVICE_ROLE_KEY", "")
        if not sb_url or not sb_key:
            return
        try:
            res = requests.get(
                f"{sb_url.rstrip('/')}/rest/v1/rooms?code=like.{NODE_REGISTRY_PREFIX}*&select=code,settings",
                headers=self._supabase_headers(),
                timeout=timeout,
            )
            if res.status_code != 200:
                return
            rows = res.json()
            now_ts = time.time()
            online_nodes: list[dict[str, Any]] = []
            for r in rows if isinstance(rows, list) else []:
                st = r.get("settings")
                if not isinstance(st, dict):
                    continue
                if st.get("status") != "online":
                    continue
                hb = st.get("heartbeatAt")
                try:
                    hb_dt = datetime.fromisoformat(str(hb).replace("Z", "+00:00"))
                    age_sec = max(0.0, now_ts - hb_dt.timestamp())
                except Exception:
                    age_sec = 9999.0
                if age_sec > 45.0:
                    continue
                wid = str(st.get("workerId") or str(r.get("code", "")).replace(NODE_REGISTRY_PREFIX, ""))
                role = "helper" if str(st.get("role") or "").lower() == "helper" else "primary"
                busy = bool(
                    st.get("busyLane1")
                    or st.get("busyLane2")
                    or st.get("trainingVoiceId")
                    or st.get("convertingSongId")
                )
                online_nodes.append(
                    {
                        "workerId": wid,
                        "role": role,
                        "gpu": st.get("gpu") or "NVIDIA GPU",
                        "vramGb": st.get("vramGb"),
                        "vramProfile": st.get("vramProfile"),
                        "busy": busy,
                        "currentTaskLabel": st.get("currentTaskLabel"),
                        "tunnelConnected": bool(st.get("publicUrl")),
                        "isSelf": wid == self.node_cfg.get("workerId"),
                    }
                )
            online_nodes.sort(key=lambda n: (0 if n["role"] == "primary" else 1, n["workerId"]))
            with self.lock:
                self.cluster_workers = online_nodes
        except Exception:
            pass

    def set_node_config(self, role: str, worker_id: str | None = None) -> dict[str, Any]:
        with self.lock:
            old_id = self.node_cfg["workerId"]
            old_role = self.node_cfg["role"]
            target_id = _slugify_node_id(worker_id) if (worker_id and worker_id.strip()) else old_id
            target_role = "helper" if str(role).strip().lower() == "helper" else "primary"
            was_running = self.desired_running

        if target_id == old_id and target_role == old_role:
            return self.get_state()

        # Mark old node ID offline cleanly before switching IDs so no ghost PC remains in cluster list
        if target_id != old_id and was_running:
            self._publish_supabase_presence(
                online=False, override_worker_id=old_id, override_role=old_role
            )

        preserved = dict(_load_raw_node_config())
        preserved.update(
            {
                k: v
                for k, v in self.node_cfg.items()
                if k not in ("workerId", "role")
            }
        )
        preserved["roleLocked"] = True
        saved = _save_node_config(target_id, target_role, extra=preserved)
        with self.lock:
            self.node_cfg = saved
            self.env_cfg["WORKER_ID"] = saved["workerId"]
            self.env_cfg["WORKER_ROLE"] = saved["role"]
            self.child_env = _build_child_env(self.env_cfg)

        role_th = "เครื่องหลัก (Primary)" if saved["role"] == "primary" else "เครื่องช่วยแยกเสียง (Helper)"
        self._add_activity(f"เปลี่ยนบทบาทเป็น {role_th} • ID: {saved['workerId']}", "info")

        if was_running:
            self.restart_services()
        else:
            self._refresh_cluster_workers()
        return self.get_state()

    def _refresh_queue_counts(self) -> None:
        sb_url = self.env_cfg.get("SUPABASE_URL", "")
        sb_key = self.env_cfg.get("SUPABASE_SERVICE_ROLE_KEY", "")
        if not sb_url or not sb_key:
            return
        try:
            res = requests.get(
                f"{sb_url.rstrip('/')}/rest/v1/songs_cache?select=status",
                headers=self._supabase_headers(),
                timeout=8,
            )
            if res.status_code == 200:
                rows = res.json()
                pending = sum(
                    1
                    for r in rows
                    if r.get("status") in ("pending", "processing_lane1", "processing_lane2")
                )
                ready = sum(1 for r in rows if r.get("status") == "ready")
                with self.lock:
                    self.queue_counts = {"pending": pending, "ready": ready}
        except Exception:
            pass

    def _compute_active_task_label(
        self, h: dict[str, Any], voices_data: dict[str, Any]
    ) -> str | None:
        if h.get("current_task_label"):
            return str(h["current_task_label"])
        active = voices_data.get("active") or {}
        if active.get("converting_stage"):
            return str(active["converting_stage"])
        if active.get("converting_song_id"):
            return "กำลังแปลงเสียงร้องทั้งเพลงด้วย RVC v2..."
        train_vid = active.get("training_voice_id")
        if train_vid:
            for v in voices_data.get("voices") or []:
                if v.get("id") == train_vid:
                    return str(v.get("stage") or f"กำลังเทรนโมเดลเสียง {v.get('name', train_vid)}...")
            return "กำลังเทรนโมเดลเสียง RVC v2..."
        if h.get("busy_lane1") or h.get("busy_lane2"):
            gpu_name = h.get("gpu") or self.gpu_stats.get("name") or "GPU"
            return f"กำลังแยกเสียง 5 แทร็กบน {gpu_name}..."
        return None

    def _stream_pipe(self, proc: subprocess.Popen[str], prefix: str, parse_tunnel: bool = False) -> None:
        if proc.stdout is None:
            return
        log_file = LOGS_DIR / ("tunnel.log" if parse_tunnel else "worker.log")
        try:
            with log_file.open("a", encoding="utf-8", errors="replace") as fh:
                for line in proc.stdout:
                    fh.write(line)
                    fh.flush()
                    self._add_log(prefix, line)
                    if parse_tunnel:
                        m = TRYCLOUDFLARE_RE.search(line)
                        if m:
                            found_url = m.group(0)
                            with self.lock:
                                changed = self.tunnel_url != found_url
                                self.tunnel_url = found_url
                                self.tunnel_status = "online"
                                self.tunnel_error = None
                                self.tunnel_fail_count = 0
                                self.tunnel_rate_limited = False
                                self.tunnel_next_retry_at = 0.0
                                self.tunnel_retry_scheduled = False
                            if changed:
                                proto_tag = (
                                    " [HTTP/2]"
                                    if getattr(self, "tunnel_protocol", "auto") == "http2"
                                    else ""
                                )
                                self._add_activity(
                                    f"เชื่อมต่อ Cloudflare Tunnel สำเร็จ{proto_tag} ({found_url.replace('https://', '')})",
                                    "success",
                                )
                                threading.Thread(
                                    target=self._publish_supabase_presence, args=(True,), daemon=True
                                ).start()
                        else:
                            err_msg, is_rl = _classify_tunnel_error(line)
                            if err_msg:
                                with self.lock:
                                    self.tunnel_error = err_msg
                                    if is_rl:
                                        self.tunnel_rate_limited = True
        except Exception:
            pass

    def _find_cloudflared(self) -> Path | None:
        local_bin = BIN_DIR / "cloudflared.exe"
        if local_bin.exists() and local_bin.stat().st_size > 1_000_000:
            return local_bin
        import shutil

        found = shutil.which("cloudflared")
        return Path(found) if found else None

    def _ensure_cloudflared(self) -> Path | None:
        cf_bin = self._find_cloudflared()
        if cf_bin is None and os.name == "nt":
            BIN_DIR.mkdir(parents=True, exist_ok=True)
            target = BIN_DIR / "cloudflared.exe"
            tmp_part = BIN_DIR / "cloudflared.exe.part"
            self._add_activity("ไม่พบ cloudflared.exe — กำลังดาวน์โหลดอัตโนมัติ...", "info")
            try:
                url = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"
                with requests.get(url, stream=True, timeout=90) as r:
                    r.raise_for_status()
                    with tmp_part.open("wb") as fh:
                        for chunk in r.iter_content(chunk_size=1024 * 512):
                            if chunk:
                                fh.write(chunk)
                if tmp_part.exists() and tmp_part.stat().st_size > 1_000_000:
                    os.replace(tmp_part, target)
                    cf_bin = target
                    self._add_activity("ดาวน์โหลด cloudflared.exe สำเร็จแล้ว", "success")
                else:
                    tmp_part.unlink(missing_ok=True)
            except Exception as exc:
                try:
                    tmp_part.unlink(missing_ok=True)
                except OSError:
                    pass
                with self.lock:
                    self.tunnel_error = f"ดาวน์โหลด cloudflared.exe ไม่สำเร็จ: {str(exc)[:120]}"
                self._add_log("CF", f"Auto-download cloudflared failed: {exc}")

        # Strip Windows Mark-of-the-Web (Zone.Identifier) if copied over LAN/SMB or extracted from zip
        if cf_bin is not None and os.name == "nt":
            try:
                os.remove(f"{cf_bin}:Zone.Identifier")
            except OSError:
                pass
        return cf_bin

    def _build_cloudflared_cmd(
        self, cf_bin: Path, protocol: str = "auto", edge_ip: str = "auto"
    ) -> tuple[list[str], str, str | None]:
        """Builds cloudflared command. Helpers NEVER reuse PC #1's copied Named Tunnel token."""
        role = str(self.node_cfg.get("role") or "primary").strip().lower()
        cf_token = self.env_cfg.get("CLOUDFLARE_TUNNEL_TOKEN", "").strip()
        cf_public = self.env_cfg.get("CLOUDFLARE_PUBLIC_URL", "").strip()
        extra_flags: list[str] = []
        if protocol == "http2":
            extra_flags.extend(["--protocol", "http2"])
        if edge_ip in ("4", "6"):
            extra_flags.extend(["--edge-ip-version", edge_ip])

        if role == "primary" and cf_token:
            return (
                [str(cf_bin), "tunnel", "--no-autoupdate", *extra_flags, "run", "--token", cf_token],
                "named",
                cf_public.rstrip("/") if cf_public else None,
            )
        return (
            [str(cf_bin), "tunnel", "--no-autoupdate", *extra_flags, "--url", "http://127.0.0.1:8787"],
            "quick",
            None,
        )

    def _launch_tunnel(self, force_http2: bool = False) -> bool:
        with self.lock:
            old_tp = self.tunnel_proc
            self.tunnel_proc = None
            fail_cnt = int(getattr(self, "tunnel_fail_count", 0))
        if old_tp is not None:
            _kill_process_tree(old_tp)

        cf_bin = self._ensure_cloudflared()
        if not cf_bin:
            with self.lock:
                self.tunnel_status = "unavailable"
                if not self.tunnel_error:
                    self.tunnel_error = "ไม่พบไฟล์ cloudflared.exe (ตรวจสอบ Antivirus/เน็ต)"
            self._add_activity("ไม่พบไฟล์ cloudflared.exe (ทำงานโหมดคิว Supabase เท่านั้น)", "warn")
            return False

        use_http2 = force_http2 or fail_cnt >= 1
        protocol = "http2" if use_http2 else "auto"
        edge_ip = "4" if use_http2 else "auto"
        cf_cmd, cf_mode, initial_url = self._build_cloudflared_cmd(
            cf_bin, protocol=protocol, edge_ip=edge_ip
        )
        creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        try:
            tunnel_proc = subprocess.Popen(
                cf_cmd,
                cwd=str(WORKER_DIR),
                env=self.child_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                creationflags=creation_flags,
            )
        except Exception as exc:
            with self.lock:
                self.tunnel_status = "unavailable"
                self.tunnel_error = f"เปิด cloudflared.exe ไม่ได้: {str(exc)[:140]}"
            self._add_activity(f"เปิด Cloudflare Tunnel ไม่สำเร็จ: {str(exc)[:100]}", "error")
            return False

        with self.lock:
            self.tunnel_proc = tunnel_proc
            self.tunnel_mode = cf_mode
            self.tunnel_protocol = protocol
            self.tunnel_started_at = time.monotonic()
            self.tunnel_retry_scheduled = False
            if initial_url:
                self.tunnel_url = initial_url
                self.tunnel_status = "online"
            else:
                self.tunnel_url = None
                self.tunnel_status = "connecting"

        threading.Thread(
            target=self._stream_pipe, args=(tunnel_proc, "CF", True), daemon=True
        ).start()
        return True

    def reconnect_tunnel(self) -> dict[str, Any]:
        with self.lock:
            if not self.desired_running:
                return {"ok": False, "error": "กรุณากดเปิดระบบ AI ก่อนเชื่อม Tunnel ครับ"}
            self.tunnel_next_retry_at = 0.0
            self.tunnel_rate_limited = False
            self.tunnel_error = None
            self.tunnel_retry_scheduled = False
            self.tunnel_fail_count = max(1, int(getattr(self, "tunnel_fail_count", 0)))
        self._add_activity("กำลังเชื่อม Cloudflare Tunnel ใหม่ด้วยโหมด HTTP/2 (TCP 443 + IPv4)...", "info")
        ok = self._launch_tunnel(force_http2=True)
        return {"ok": ok, "state": self.get_state()}

    def start_services(self) -> dict[str, Any]:
        with self.lock:
            if self.desired_running and self.worker_proc and self.worker_proc.poll() is None:
                return self.get_state()
            self.desired_running = True
            self.status = "starting"
            self.last_error = None
            self.tunnel_url = None
            self.tunnel_status = "connecting"
            self.tunnel_error = None
            self.tunnel_fail_count = 0
            self.tunnel_rate_limited = False
            self.tunnel_next_retry_at = 0.0
            self.tunnel_retry_scheduled = False

        gpu_label = self.gpu_stats.get("name") or "GPU"
        role_label = "เครื่องหลัก" if self.node_cfg.get("role") == "primary" else "เครื่องช่วย"
        self._add_activity(
            f"กำลังเริ่มระบบ AI [{role_label}: {self.node_cfg.get('workerId')}] บน {gpu_label}...",
            "info",
        )
        _kill_stale_worker_processes()
        time.sleep(0.6)

        venv_python = WORKER_DIR / ".venv" / "Scripts" / "python.exe"
        if not venv_python.exists():
            with self.lock:
                self.status = "offline"
                self.desired_running = False
                self.last_error = f"ไม่พบ Python venv ที่ {venv_python}"
            self._add_activity("ไม่พบชุด Python AI (.venv)", "error")
            return self.get_state()

        creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        worker_proc = subprocess.Popen(
            [str(venv_python), "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8787"],
            cwd=str(WORKER_DIR),
            env=self.child_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creation_flags,
        )
        with self.lock:
            self.worker_proc = worker_proc
        threading.Thread(
            target=self._stream_pipe, args=(worker_proc, "AI", False), daemon=True
        ).start()

        self._launch_tunnel(force_http2=False)

        return self.get_state()

    def stop_services(self, reason: str = "หยุดระบบ AI แล้ว (แจ้งสถานะ Offline ไปที่ Vercel เรียบร้อย)") -> dict[str, Any]:
        with self.lock:
            self.desired_running = False
            self.status = "stopping"
            w_proc = self.worker_proc
            t_proc = self.tunnel_proc
            self.worker_proc = None
            self.tunnel_proc = None
            self.tunnel_url = None
            self.tunnel_status = "offline"
            self.health_cache = {}
            self.voices_cache = {}

        # Notify Vercel via Supabase IMMEDIATELY before tearing down processes
        self._publish_supabase_presence(online=False)
        _kill_process_tree(t_proc)
        _kill_process_tree(w_proc)
        _kill_stale_worker_processes()

        with self.lock:
            self.status = "offline"
            self.gpu_stats = _query_nvidia_smi()
        self._add_activity(reason, "warn")
        return self.get_state()

    def restart_services(self) -> dict[str, Any]:
        self.stop_services("กำลังรีสตาร์ทระบบ AI Worker & Tunnel...")
        time.sleep(1.0)
        return self.start_services()

    def install_rvc_engine(self) -> dict[str, Any]:
        setup_rvc = WORKER_DIR / "setup-rvc.ps1"
        if not setup_rvc.exists():
            return {"ok": False, "error": "ไม่พบไฟล์ worker/setup-rvc.ps1"}
        if os.name == "nt":
            subprocess.Popen(
                [
                    "powershell.exe",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(setup_rvc),
                ],
                cwd=str(WORKER_DIR),
            )
            self._add_activity(
                "เปิดหน้าต่างติดตั้งระบบโคลนเสียง RVC/Applio อัตโนมัติแล้ว (เสร็จแล้วจะดึงโมเดลเสียงจาก Drive เอง)",
                "info",
            )
            return {"ok": True, "started": True, "state": self.get_state()}
        return {"ok": False, "error": "Auto RVC installer is supported on Windows only"}

    def uninstall_rvc_engine(self) -> dict[str, Any]:
        """Safely removes local `worker/applio` and `worker/.cache/voices` without touching Google Drive backups or 4-stem separation."""
        with self.lock:
            was_running = bool(self.desired_running)

        if was_running:
            self.stop_services("กำลังหยุด AI ชั่วคราวเพื่อถอนติดตั้ง RVC/Applio...")
            time.sleep(0.5)

        freed_bytes = 0
        applio_dir = WORKER_DIR / "applio"
        if applio_dir.exists():
            freed_bytes += _rmtree_force(applio_dir)

        voices_dir = CACHE_DIR / "voices"
        if voices_dir.exists():
            try:
                for child in list(voices_dir.iterdir()):
                    freed_bytes += _rmtree_force(child)
            except OSError:
                pass
            voices_dir.mkdir(parents=True, exist_ok=True)

        site_packages = WORKER_DIR / ".venv" / "Lib" / "site-packages"
        if site_packages.exists():
            try:
                for tmp_dir in site_packages.iterdir():
                    if tmp_dir.is_dir() and tmp_dir.name.startswith("~"):
                        freed_bytes += _rmtree_force(tmp_dir)
            except OSError:
                pass

        freed_mb = round(freed_bytes / (1024 * 1024), 1)
        freed_gb = round(freed_bytes / (1024**3), 2)
        still_exists = applio_dir.exists()
        if still_exists:
            msg = f"ลบไฟล์บางส่วนใน worker/applio ไม่หมด (อาจมีหน้าต่างอื่นเปิดค้างอยู่) — คืนพื้นที่แล้ว {freed_mb:.1f} MB"
            self._add_activity(msg, "warn")
        elif freed_bytes > 0:
            size_label = f"{freed_gb:.2f} GB" if freed_mb >= 1024 else f"{freed_mb:.1f} MB"
            msg = f"ถอนติดตั้ง RVC/Applio เรียบร้อย คืนพื้นที่ {size_label} (โมเดลบน Google Drive ยังอยู่ครบ)"
            self._add_activity(msg, "success")
        else:
            msg = "เครื่องนี้ไม่ได้ติดตั้ง RVC/Applio ไว้อยู่แล้ว"
            self._add_activity(msg, "info")

        if was_running:
            self.start_services()

        return {
            "ok": not still_exists,
            "freedBytes": freed_bytes,
            "freedMb": freed_mb,
            "freedGb": freed_gb,
            "stillExists": still_exists,
            "message": msg,
            "state": self.get_state(),
        }

    def pull_voices_from_drive(self) -> dict[str, Any]:
        headers = {}
        tok = self.env_cfg.get("WORKER_AUTH_TOKEN", "")
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
        try:
            r = requests.post(
                "http://127.0.0.1:8787/voices/pull-drive",
                headers=headers,
                timeout=120,
            )
            data = r.json() if r.content else {}
            if r.status_code == 200 and data.get("ok"):
                dl = data.get("downloaded") or []
                msg = (
                    f"ดึงโมเดลเสียงจาก Google Drive ลงเครื่องนี้แล้ว {len(dl)} โมเดล"
                    if dl
                    else "โมเดลเสียงในเครื่องนี้ซิงก์ครบตรงกับ Google Drive แล้ว"
                )
                self._add_activity(msg, "success")
                self._poll_local_worker()
                return {"ok": True, "downloaded": dl, "message": msg, "state": self.get_state()}
            return {"ok": False, "error": data.get("detail") or "ดึงโมเดลเสียงจาก Drive ไม่สำเร็จ"}
        except Exception as exc:
            return {"ok": False, "error": f"เชื่อมต่อ AI Worker ไม่สำเร็จ: {exc}"}

    def purge_local_stem_cache(self) -> dict[str, Any]:
        headers = {}
        tok = self.env_cfg.get("WORKER_AUTH_TOKEN", "")
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
        try:
            r = requests.post(
                "http://127.0.0.1:8787/cache/purge-synced",
                headers=headers,
                timeout=60,
            )
            data = r.json() if r.content else {}
            if r.status_code == 200 and data.get("ok"):
                freed_mb = float(data.get("freedMb") or 0.0)
                purged_songs = int(data.get("purgedSongs") or 0)
                kept_unsynced = int(data.get("keptUnsynced") or 0)
                with self.lock:
                    self.local_cache_stats = _measure_local_stems_cache()
                if purged_songs > 0:
                    msg = f"ล้างแคชเพลงที่ขึ้น Drive แล้ว {purged_songs} เพลง (คืนพื้นที่ {freed_mb:.1f} MB)"
                    self._add_activity(msg, "success")
                elif kept_unsynced > 0:
                    msg = f"ไม่มีไฟล์ที่ขึ้น Drive ค้างอยู่ (เก็บไฟล์ที่ยังไม่ขึ้น Drive ไว้ {kept_unsynced} เพลง)"
                    self._add_activity(msg, "info")
                else:
                    msg = "พื้นที่แคชเสียงในเครื่องสะอาดเรียบร้อยแล้ว (0 MB)"
                    self._add_activity(msg, "info")
                return {
                    "ok": True,
                    "freedMb": freed_mb,
                    "purgedSongs": purged_songs,
                    "keptUnsynced": kept_unsynced,
                    "message": msg,
                    "state": self.get_state(),
                }
            return {"ok": False, "error": data.get("detail") or "ล้างแคชไม่สำเร็จ"}
        except Exception as exc:
            return {"ok": False, "error": f"เชื่อมต่อ AI Worker ไม่สำเร็จ: {exc}"}

    def _poll_local_worker(self) -> bool:
        try:
            r = requests.get("http://127.0.0.1:8787/health", timeout=3)
            if r.status_code != 200:
                return False
            health_data = r.json()
            headers = {}
            tok = self.env_cfg.get("WORKER_AUTH_TOKEN", "")
            if tok:
                headers["Authorization"] = f"Bearer {tok}"
            voices_data: dict[str, Any] = {}
            try:
                rv = requests.get("http://127.0.0.1:8787/voices", headers=headers, timeout=3)
                if rv.status_code == 200:
                    voices_data = rv.json()
            except Exception:
                pass

            with self.lock:
                prev_status = self.status
                self.health_cache = health_data
                if voices_data:
                    self.voices_cache = voices_data
                is_busy = bool(
                    health_data.get("busy_lane1")
                    or health_data.get("busy_lane2")
                    or health_data.get("training_voice_id")
                    or health_data.get("converting_song_id")
                )
                self.status = "busy" if is_busy else "online"
            if prev_status == "starting":
                self._add_activity(
                    f"AI Worker พร้อมทำงานบน {health_data.get('gpu', 'NVIDIA GPU')} แล้ว!",
                    "success",
                )
            return True
        except Exception:
            return False

    def _monitor_loop(self) -> None:
        last_hb = 0.0
        while not self.stop_event.is_set():
            try:
                gpu_now = _query_nvidia_smi()
                with self.lock:
                    self.gpu_stats = gpu_now
                    want_run = self.desired_running
                    w_proc = self.worker_proc
                    t_proc = self.tunnel_proc

                now = time.monotonic()
                if now - self.last_counts_at > 15:
                    self._refresh_queue_counts()
                    self._refresh_cluster_workers()
                    cache_now = _measure_local_stems_cache()
                    with self.lock:
                        self.local_cache_stats = cache_now
                    self.last_counts_at = now

                if want_run:
                    # Auto-recover tunnel with exponential backoff + HTTP/2 IPv4 fallback (prevents 429 hammering & QUIC hangs)
                    tunnel_hung = (
                        t_proc is not None
                        and t_proc.poll() is None
                        and self.tunnel_mode == "quick"
                        and self.tunnel_url is None
                        and self.tunnel_started_at > 0
                        and (now - self.tunnel_started_at) >= 28.0
                    )
                    tunnel_exited = t_proc is not None and t_proc.poll() is not None

                    if tunnel_hung:
                        _kill_process_tree(t_proc)
                        with self.lock:
                            self.tunnel_proc = None
                            self.tunnel_error = "เชื่อมต่อ QUIC เกิน 28 วิ — กำลังสลับเป็น HTTP/2 (TCP 443 + IPv4)"
                            t_proc = None
                        tunnel_exited = True

                    if tunnel_exited or (t_proc is None and self.tunnel_status == "connecting" and self.tunnel_retry_scheduled):
                        with self.lock:
                            if not self.tunnel_retry_scheduled:
                                self.tunnel_fail_count += 1
                                delay = (
                                    [90.0, 180.0, 300.0, 600.0][min(self.tunnel_fail_count - 1, 3)]
                                    if self.tunnel_rate_limited
                                    else [8.0, 20.0, 40.0, 60.0][min(self.tunnel_fail_count - 1, 3)]
                                )
                                self.tunnel_next_retry_at = now + delay
                                self.tunnel_retry_scheduled = True
                                self.tunnel_proc = None
                                self.tunnel_url = None
                                self.tunnel_status = "connecting"
                                err_hint = self.tunnel_error or "Cloudflare Tunnel หลุด"
                                should_log_wait = True
                            else:
                                should_log_wait = False
                                delay = max(0.0, self.tunnel_next_retry_at - now)
                                err_hint = self.tunnel_error or ""
                            ready_to_retry = now >= self.tunnel_next_retry_at

                        if should_log_wait:
                            self._add_activity(
                                f"{err_hint} (จะลองเชื่อมใหม่ด้วย HTTP/2 ใน {int(round(delay))} วิ)",
                                "warn",
                            )
                        if ready_to_retry:
                            with self.lock:
                                self.tunnel_rate_limited = False
                            self._launch_tunnel(force_http2=True)

                    alive = self._poll_local_worker()
                    if alive and (now - last_hb >= 8.0):
                        self._publish_supabase_presence(online=True)
                        last_hb = now
                    elif not alive and w_proc is not None and w_proc.poll() is not None:
                        with self.lock:
                            self.status = "offline"
                            self.desired_running = False
                            self.last_error = f"AI Worker หยุดทำงานไม่คาดคิด (exit {w_proc.returncode})"
                        self._publish_supabase_presence(online=False)
                        self._add_activity("AI Worker หยุดทำงานไม่คาดคิด — กดเริ่มใหม่ได้ครับ", "error")
            except Exception as exc:
                self._add_log("MON", f"Monitor error: {exc}")

            self.stop_event.wait(2.5)

    def get_state(self) -> dict[str, Any]:
        with self.lock:
            h = dict(self.health_cache)
            v = dict(self.voices_cache)
            voices_list = v.get("voices") or []
            ready_voices = sum(1 for item in voices_list if item.get("status") == "ready")
            train_pct = None
            active_vid = (v.get("active") or {}).get("training_voice_id")
            if active_vid:
                for item in voices_list:
                    if item.get("id") == active_vid:
                        train_pct = item.get("progressPct")
                        break

            active_task = (
                self._compute_active_task_label(h, v)
                if self.status in ("online", "busy")
                else None
            )

            return {
                "status": self.status,
                "desiredRunning": self.desired_running,
                "lastError": self.last_error,
                "node": {
                    "workerId": self.node_cfg.get("workerId"),
                    "role": self.node_cfg.get("role", "primary"),
                    "roleLocked": bool(self.node_cfg.get("roleLocked")),
                    "rvcInstalled": bool((WORKER_DIR / "applio").exists()),
                    "rvcReady": bool((v.get("rvc") or {}).get("ready")) if isinstance(v, dict) else False,
                    "vramProfile": h.get("vram_profile") or self.node_cfg.get("vramProfile") or self.env_cfg.get("VRAM_PROFILE") or "auto",
                    "whisperModel": self.node_cfg.get("whisperModel") or self.env_cfg.get("WHISPER_MODEL"),
                    "whisperCompute": self.node_cfg.get("whisperCompute") or self.env_cfg.get("WHISPER_COMPUTE_TYPE"),
                    "autoConfiguredAt": self.node_cfg.get("autoConfiguredAt"),
                },
                "machineSpecs": dict(getattr(self, "machine_specs", {}) or {}),
                "clusterWorkers": list(self.cluster_workers),
                "gpu": self.gpu_stats,
                "tunnel": {
                    "status": self.tunnel_status,
                    "mode": self.tunnel_mode,
                    "protocol": getattr(self, "tunnel_protocol", "auto"),
                    "url": self.tunnel_url,
                    "lastError": getattr(self, "tunnel_error", None),
                    "retryInSec": max(
                        0,
                        int(round(float(getattr(self, "tunnel_next_retry_at", 0.0)) - time.monotonic())),
                    )
                    if getattr(self, "tunnel_retry_scheduled", False)
                    else 0,
                },
                "sync": {
                    "supabaseSynced": self.supabase_synced,
                    "lastHeartbeatAt": self.last_presence_at,
                    "driveConfigured": self.drive_configured,
                    "pollerAlive": bool(h.get("supabase_poller_alive")),
                },
                "activeTask": {
                    "label": active_task,
                    "progressPct": train_pct,
                    "busy": self.status == "busy",
                },
                "counts": {
                    "pendingSongs": self.queue_counts.get("pending", 0),
                    "readySongs": self.queue_counts.get("ready", 0),
                    "readyVoices": ready_voices,
                    "totalVoices": len(voices_list),
                },
                "localCache": {
                    **dict(getattr(self, "local_cache_stats", None) or {"stemBytes": 0, "stemMb": 0.0, "stemFolders": 0}),
                    "autoCleanup": self.env_cfg.get("KEEP_LOCAL_STEM_CACHE", "false").strip().lower() != "true",
                },
                "vercelUrl": self.vercel_url,
                "updateInfo": dict(getattr(self, "update_info", {}) or {}),
                "activity": list(self.activity),
                "logsTail": list(self.logs)[-80:],
            }


def _make_handler(supervisor: StudioSupervisor, server_ref: list[ThreadingHTTPServer]):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, payload: dict[str, Any], code: int = 200) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _send_file(self, path: Path, content_type: str) -> None:
            if not path.exists():
                self.send_response(404)
                self.end_headers()
                return
            raw = path.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Cache-Control", "public, max-age=3600")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path == "/" or self.path.startswith("/?"):
                html = UI_HTML_PATH.read_text(encoding="utf-8").encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)
                return
            if self.path == "/favicon.ico" or self.path.startswith("/favicon.ico?"):
                self._send_file(ICON_ICO_PATH, "image/x-icon")
                return
            if self.path == "/icon.png" or self.path.startswith("/icon.png?"):
                self._send_file(ICON_PNG_PATH, "image/png")
                return
            if self.path.startswith("/api/state"):
                self._send_json(supervisor.get_state())
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            if self.path == "/api/start":
                state = supervisor.start_services()
                self._send_json({"ok": True, "state": state})
                return
            if self.path == "/api/stop":
                state = supervisor.stop_services()
                self._send_json({"ok": True, "state": state})
                return
            if self.path == "/api/restart":
                state = supervisor.restart_services()
                self._send_json({"ok": True, "state": state})
                return
            if self.path == "/api/auto-configure":
                state = supervisor.auto_configure_machine(force=True, restart_if_running=True)
                self._send_json({"ok": True, "state": state})
                return
            if self.path == "/api/check-update":
                info = supervisor.check_for_update()
                self._send_json({"ok": True, "updateInfo": info, "state": supervisor.get_state()})
                return
            if self.path == "/api/update-app":
                res = supervisor.run_self_update()
                self._send_json(res, code=200 if res.get("ok") else 400)
                return
            if self.path == "/api/install-rvc":
                res = supervisor.install_rvc_engine()
                self._send_json(res, code=200 if res.get("ok") else 400)
                return
            if self.path == "/api/uninstall-rvc":
                res = supervisor.uninstall_rvc_engine()
                self._send_json(res, code=200 if res.get("ok") else 500)
                return
            if self.path == "/api/pull-voices":
                res = supervisor.pull_voices_from_drive()
                self._send_json(res, code=200 if res.get("ok") else 502)
                return
            if self.path == "/api/purge-local-cache":
                res = supervisor.purge_local_stem_cache()
                self._send_json(res, code=200 if res.get("ok") else 502)
                return
            if self.path == "/api/reconnect-tunnel":
                res = supervisor.reconnect_tunnel()
                self._send_json(res, code=200 if res.get("ok") else 400)
                return
            if self.path == "/api/node-config":
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length > 0 else b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except Exception:
                    body = {}
                role = str(body.get("role") or supervisor.node_cfg.get("role", "primary"))
                wid = body.get("workerId")
                state = supervisor.set_node_config(
                    role=role,
                    worker_id=str(wid) if isinstance(wid, str) and wid.strip() else None,
                )
                self._send_json({"ok": True, "state": state})
                return
            if self.path == "/api/shutdown":
                supervisor.shutdown_requested = True
                supervisor.stop_services("ปิดโปรแกรม BandBox AI Studio แล้ว (แจ้ง Offline ไปที่ Vercel)")
                self._send_json({"ok": True, "shutdown": True})
                supervisor.stop_event.set()
                if server_ref:
                    threading.Thread(target=server_ref[0].shutdown, daemon=True).start()
                return
            self.send_response(404)
            self.end_headers()

    return Handler


def _safe_console_print(msg: str) -> None:
    try:
        if sys.stdout:
            print(msg, flush=True)
    except Exception:
        pass


def _open_studio_ui_window(port: int) -> None:
    """Opens the BandBox AI Studio control UI in a sleek borderless Edge/Chrome App window."""
    url = f"http://127.0.0.1:{port}"
    profile_dir = CACHE_DIR / "studio_app_profile"
    profile_dir.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        candidates = (
            Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
            Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
            Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
            Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
        )
        for browser in candidates:
            if browser.exists():
                try:
                    subprocess.Popen(
                        [
                            str(browser),
                            f"--app={url}",
                            "--window-size=960,760",
                            f"--user-data-dir={profile_dir}",
                            "--no-first-run",
                            "--disable-extensions",
                        ],
                        cwd=str(WORKER_DIR),
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                    return
                except Exception:
                    pass
    try:
        webbrowser.open(url)
    except Exception:
        pass


def main() -> None:
    parser = argparse.ArgumentParser(description="BandBox AI Studio Desktop Supervisor")
    parser.add_argument("--port", type=int, default=SUPERVISOR_PORT)
    parser.add_argument("--no-autostart", action="store_true")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    # If another BandBox AI Studio instance is already running on this port, open its UI window and exit cleanly.
    try:
        r = requests.get(f"http://127.0.0.1:{args.port}/api/state", timeout=1.2)
        if r.status_code == 200:
            _safe_console_print(
                f"BandBox AI Studio is already running at http://127.0.0.1:{args.port} — opening UI window..."
            )
            if not args.no_browser:
                _open_studio_ui_window(args.port)
            return
    except Exception:
        pass

    supervisor = StudioSupervisor()
    server_ref: list[ThreadingHTTPServer] = []
    handler = _make_handler(supervisor, server_ref)
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", args.port), handler)
    except OSError:
        try:
            r = requests.get(f"http://127.0.0.1:{args.port}/api/state", timeout=1.5)
            if r.status_code == 200:
                _safe_console_print(
                    f"BandBox AI Studio is already running at http://127.0.0.1:{args.port} — opening UI window..."
                )
                if not args.no_browser:
                    _open_studio_ui_window(args.port)
                return
        except Exception:
            pass
        raise
    server_ref.append(httpd)

    def _graceful_exit(_signum: int, _frame: Any) -> None:
        supervisor.stop_services("ปิดโปรแกรม BandBox AI Studio (แจ้ง Offline ไปที่ Vercel)")
        supervisor.stop_event.set()
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _graceful_exit)
    signal.signal(signal.SIGTERM, _graceful_exit)

    if not args.no_autostart:
        threading.Thread(target=supervisor.start_services, daemon=True).start()

    _safe_console_print(
        f"BandBox AI Studio running at http://127.0.0.1:{args.port} "
        "(กำลังเปิดหน้าต่างควบคุม — ปิดแอปจากปุ่ม 'ปิดโปรแกรม' ในหน้าต่าง UI)"
    )
    if not args.no_browser:
        threading.Timer(0.35, _open_studio_ui_window, args=(args.port,)).start()

    try:
        httpd.serve_forever()
    finally:
        supervisor.stop_event.set()
        httpd.server_close()


if __name__ == "__main__":
    main()
