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
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import requests

WORKER_DIR = Path(__file__).resolve().parent
LOGS_DIR = WORKER_DIR / "logs"
CACHE_DIR = WORKER_DIR / ".cache"
BIN_DIR = WORKER_DIR / "bin"
UI_HTML_PATH = WORKER_DIR / "studio_ui.html"
ASSETS_DIR = WORKER_DIR / "assets"
ICON_ICO_PATH = ASSETS_DIR / "bandbox-studio.ico"
ICON_PNG_PATH = ASSETS_DIR / "bandbox-studio.png"
REGISTRY_CODE = "__WORKER_REGISTRY__"
TRYCLOUDFLARE_RE = re.compile(r"https://(?:[a-z0-9-]+\.)+trycloudflare\.com", re.IGNORECASE)
SUPERVISOR_PORT = 8788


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
            parts = [p.strip() for p in res.stdout.strip().splitlines()[0].split(",")]
            if len(parts) >= 5:
                return {
                    "name": parts[0],
                    "utilPct": int(float(parts[1])),
                    "vramUsedMb": int(float(parts[2])),
                    "vramTotalMb": int(float(parts[3])),
                    "tempC": int(float(parts[4])),
                }
    except Exception:
        pass
    return {"name": "NVIDIA GPU", "utilPct": 0, "vramUsedMb": 0, "vramTotalMb": 6144, "tempC": 0}


class StudioSupervisor:
    def __init__(self) -> None:
        self.env_cfg = _load_env_file()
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
        self.last_error: str | None = None

        self.health_cache: dict[str, Any] = {}
        self.voices_cache: dict[str, Any] = {}
        self.gpu_stats: dict[str, Any] = _query_nvidia_smi()
        self.queue_counts: dict[str, int] = {"pending": 0, "ready": 0}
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

        self.monitor_thread = threading.Thread(target=self._monitor_loop, daemon=True)
        self.monitor_thread.start()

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

    def _publish_supabase_presence(self, online: bool) -> bool:
        sb_url = self.env_cfg.get("SUPABASE_URL", "")
        sb_key = self.env_cfg.get("SUPABASE_SERVICE_ROLE_KEY", "")
        if not sb_url or not sb_key:
            return False

        with self.lock:
            h = dict(self.health_cache)
            v_active = (self.voices_cache.get("active") or {}) if isinstance(self.voices_cache, dict) else {}
            pub_url = self.tunnel_url if online else None
            gpu_name = h.get("gpu") or self.gpu_stats.get("name") or "NVIDIA GPU"
            vram_gb = h.get("vram_gb") or round(self.gpu_stats.get("vramTotalMb", 6144) / 1024, 1)

            task_label = self._compute_active_task_label(h, self.voices_cache) if online else None
            settings_payload = {
                "workerId": self.env_cfg.get("WORKER_ID", "home-pc-gtx1060-6gb"),
                "status": "online" if online else "offline",
                "publicUrl": pub_url,
                "gpu": gpu_name,
                "vramGb": vram_gb,
                "vramProfile": self.env_cfg.get("VRAM_PROFILE", "6gb"),
                "busyLane1": bool(h.get("busy_lane1")) if online else False,
                "busyLane2": bool(h.get("busy_lane2")) if online else False,
                "currentSongId": h.get("current_song_id") if online else None,
                "currentTaskLabel": task_label,
                "trainingVoiceId": v_active.get("training_voice_id") if online else None,
                "convertingSongId": v_active.get("converting_song_id") if online else None,
                "convertingStage": v_active.get("converting_stage") if online else None,
                "heartbeatAt": _now_iso(),
            }

        row = {
            "code": REGISTRY_CODE,
            "name": "BandBox AI Worker Registry",
            "host_secret_hash": "system_reserved_worker_registry",
            "settings": settings_payload,
        }
        try:
            res = requests.post(
                f"{sb_url.rstrip('/')}/rest/v1/rooms?on_conflict=code",
                headers=self._supabase_headers(upsert=True),
                json=row,
                timeout=8,
            )
            ok = res.status_code in (200, 201, 204)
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
            return "กำลังแยกเสียง 4 แทร็กบน GTX 1060..."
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
                            if changed:
                                self._add_activity(
                                    f"เชื่อมต่อ Cloudflare Tunnel สำเร็จ ({found_url.replace('https://', '')})",
                                    "success",
                                )
                                threading.Thread(
                                    target=self._publish_supabase_presence, args=(True,), daemon=True
                                ).start()
        except Exception:
            pass

    def _find_cloudflared(self) -> Path | None:
        local_bin = BIN_DIR / "cloudflared.exe"
        if local_bin.exists():
            return local_bin
        import shutil

        found = shutil.which("cloudflared")
        return Path(found) if found else None

    def start_services(self) -> dict[str, Any]:
        with self.lock:
            if self.desired_running and self.worker_proc and self.worker_proc.poll() is None:
                return self.get_state()
            self.desired_running = True
            self.status = "starting"
            self.last_error = None
            self.tunnel_url = None
            self.tunnel_status = "connecting"

        self._add_activity("กำลังเริ่มระบบ AI แยกเสียง (GTX 1060) & Cloudflare Tunnel...", "info")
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

        cf_bin = self._find_cloudflared()
        if cf_bin:
            cf_token = self.env_cfg.get("CLOUDFLARE_TUNNEL_TOKEN", "").strip()
            cf_public = self.env_cfg.get("CLOUDFLARE_PUBLIC_URL", "").strip()
            if cf_token:
                cf_cmd = [str(cf_bin), "tunnel", "--no-autoupdate", "run", "--token", cf_token]
                with self.lock:
                    self.tunnel_mode = "named"
                    if cf_public:
                        self.tunnel_url = cf_public.rstrip("/")
                        self.tunnel_status = "online"
            else:
                cf_cmd = [
                    str(cf_bin),
                    "tunnel",
                    "--no-autoupdate",
                    "--url",
                    "http://127.0.0.1:8787",
                ]
                with self.lock:
                    self.tunnel_mode = "quick"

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
            with self.lock:
                self.tunnel_proc = tunnel_proc
            threading.Thread(
                target=self._stream_pipe, args=(tunnel_proc, "CF", True), daemon=True
            ).start()
        else:
            with self.lock:
                self.tunnel_status = "unavailable"
            self._add_activity("ไม่พบไฟล์ cloudflared.exe (ทำงานโหมดคิว Supabase เท่านั้น)", "warn")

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
                    f"AI Worker พร้อมทำงานบน {health_data.get('gpu', 'GTX 1060')} แล้ว!",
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
                    self.last_counts_at = now

                if want_run:
                    # Auto-recover tunnel if quick tunnel process exited unexpectedly
                    if t_proc is not None and t_proc.poll() is not None:
                        self._add_activity("Cloudflare Tunnel หลุด กำลังเชื่อมต่อใหม่...", "warn")
                        cf_bin = self._find_cloudflared()
                        if cf_bin:
                            cf_token = self.env_cfg.get("CLOUDFLARE_TUNNEL_TOKEN", "").strip()
                            cf_cmd = (
                                [str(cf_bin), "tunnel", "--no-autoupdate", "run", "--token", cf_token]
                                if cf_token
                                else [str(cf_bin), "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:8787"]
                            )
                            creation_flags = (
                                getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
                            )
                            new_tp = subprocess.Popen(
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
                            with self.lock:
                                self.tunnel_proc = new_tp
                                if not cf_token:
                                    self.tunnel_url = None
                                    self.tunnel_status = "connecting"
                            threading.Thread(
                                target=self._stream_pipe, args=(new_tp, "CF", True), daemon=True
                            ).start()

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
                "gpu": self.gpu_stats,
                "tunnel": {
                    "status": self.tunnel_status,
                    "mode": self.tunnel_mode,
                    "url": self.tunnel_url,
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
                "vercelUrl": self.vercel_url,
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


def main() -> None:
    parser = argparse.ArgumentParser(description="BandBox AI Studio Desktop Supervisor")
    parser.add_argument("--port", type=int, default=SUPERVISOR_PORT)
    parser.add_argument("--no-autostart", action="store_true")
    args = parser.parse_args()

    supervisor = StudioSupervisor()
    server_ref: list[ThreadingHTTPServer] = []
    handler = _make_handler(supervisor, server_ref)
    httpd = ThreadingHTTPServer(("127.0.0.1", args.port), handler)
    server_ref.append(httpd)

    def _graceful_exit(_signum: int, _frame: Any) -> None:
        supervisor.stop_services("ปิดโปรแกรม BandBox AI Studio (แจ้ง Offline ไปที่ Vercel)")
        supervisor.stop_event.set()
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _graceful_exit)
    signal.signal(signal.SIGTERM, _graceful_exit)

    if not args.no_autostart:
        threading.Thread(target=supervisor.start_services, daemon=True).start()

    try:
        httpd.serve_forever()
    finally:
        supervisor.stop_event.set()
        httpd.server_close()


if __name__ == "__main__":
    main()
