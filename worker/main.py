"""FastAPI AI Worker for BandBox Karaoke (Tier 2 Home PC: GTX 1060 6GB / Future 12GB).

Supports:
- Lane 1 (Urgent): Top 3-5 queue songs & Play Next preemption via POST /process or /process-upload.
- Lane 2 (Idle Wishlist): Polls Supabase `claim_next_job(..., p_allow_lane2=True)` ONLY when Lane 1 is idle,
  silently processing far-queue and soft-deleted songs into Google Drive 5TB at zero Cloud GPU cost!
"""

from __future__ import annotations

import asyncio
import shutil
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal, Optional

import requests
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from pydantic import BaseModel

from audio_fetcher import fetch_audio_from_youtube, prepare_uploaded_audio
from config import AudioFormat, load_config
from drive_uploader import upload_stems_to_drive
from lyrics_engine import build_synced_lyrics
from stem_separator import release_gpu_memory, separate_to_four_stems

config = load_config()
lane1_lock = asyncio.Lock()
state = {
    "busy_lane1": False,
    "busy_lane2": False,
    "current_song_id": None,
}


class ProcessRequest(BaseModel):
    song_id: str
    canonical_key: str
    source_url: str
    title: str = ""
    artist: str = ""
    audio_format: Optional[AudioFormat] = None
    replace_existing: bool = False
    lane: Literal[1, 2] = 1


def _verify_token(authorization: Optional[str] = Header(default=None)) -> None:
    if not config.worker_auth_token:
        return
    expected = f"Bearer {config.worker_auth_token}"
    if authorization != expected:
        raise HTTPException(status_code=401, detail="Invalid worker auth token")


def _supabase_headers() -> dict[str, str]:
    headers = {
        "apikey": config.supabase_service_key,
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
        "User-Agent": "BandBoxKaraokeWorker/1.0",
    }
    # Only legacy JWT service_role keys (eyJ...) should be passed in Authorization: Bearer.
    # New Supabase opaque sb_secret_ keys authenticate strictly via the `apikey` header.
    if config.supabase_service_key.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {config.supabase_service_key}"
    return headers


def _get_existing_drive_files(song_id: str) -> dict:
    if not config.supabase_url or not config.supabase_service_key:
        return {}
    url = f"{config.supabase_url}/rest/v1/songs_cache?id=eq.{song_id}&select=drive_files"
    try:
        res = requests.get(url, headers=_supabase_headers(), timeout=10)
        if res.status_code == 200:
            rows = res.json()
            if isinstance(rows, list) and rows and isinstance(rows[0].get("drive_files"), dict):
                return rows[0]["drive_files"]
    except Exception:
        pass
    return {}


def _update_supabase_song(song_id: str, payload: dict) -> None:
    if not config.supabase_url or not config.supabase_service_key:
        return
    url = f"{config.supabase_url}/rest/v1/songs_cache?id=eq.{song_id}"
    requests.patch(url, headers=_supabase_headers(), json=payload, timeout=15)


def _update_supabase_job(song_id: str, status: str, last_error: str | None = None) -> None:
    if not config.supabase_url or not config.supabase_service_key:
        return
    url = f"{config.supabase_url}/rest/v1/background_jobs?song_id=eq.{song_id}"
    payload = {"status": status, "last_error": last_error}
    requests.patch(url, headers=_supabase_headers(), json=payload, timeout=15)


def _claim_supabase_job() -> Optional[dict]:
    if not config.supabase_url or not config.supabase_service_key:
        return None
    url = f"{config.supabase_url}/rest/v1/rpc/claim_next_job"
    res = requests.post(
        url,
        headers=_supabase_headers(),
        json={"p_worker_id": config.worker_id, "p_allow_lane2": config.enable_lane2_idle},
        timeout=15,
    )
    if res.status_code != 200:
        return None
    rows = res.json()
    return rows[0] if isinstance(rows, list) and rows else None


def _run_pipeline_sync(
    song_id: str,
    canonical_key: str,
    audio_path: Path,
    title: str,
    artist: str,
    duration_sec: float,
    audio_format: AudioFormat,
    replace_existing: bool,
    lane: int,
    tier: str = "home_pc",
) -> dict:
    job_dir = config.temp_dir / f"{canonical_key}_{uuid.uuid4().hex[:8]}"
    job_dir.mkdir(parents=True, exist_ok=True)
    try:
        _update_supabase_song(
            song_id,
            {"status": "processing_lane1" if lane == 1 else "processing_lane2", "processing_tier": tier},
        )
        stems, vocals_wav = separate_to_four_stems(audio_path, job_dir, config, audio_format=audio_format)
        yt_id = canonical_key[3:] if canonical_key.startswith("yt_") else None
        lyrics_synced, lyrics_source = build_synced_lyrics(
            title,
            artist,
            str(vocals_wav),
            config,
            youtube_id=yt_id,
            actual_duration_sec=duration_sec,
        )
        folder_label = f"{title} - {artist}".strip(" -") if artist else title
        uploaded = upload_stems_to_drive(
            config=config,
            canonical_key=canonical_key,
            stems=stems,
            audio_format=audio_format,
            song_folder_label=folder_label,
        )
        # Preserve all previously generated formats inside drive_files["formats"]
        existing_drive_files = _get_existing_drive_files(song_id)
        formats_map = dict(existing_drive_files.get("formats") or {})
        formats_map[audio_format] = uploaded
        drive_files = {**uploaded, "formats": formats_map}

        result = {
            "song_id": song_id,
            "canonical_key": canonical_key,
            "audio_format": audio_format,
            "duration_sec": duration_sec,
            "drive_files": drive_files,
            "lyrics_synced": lyrics_synced,
            "lyrics_source": lyrics_source,
            "status": "ready",
            "processing_tier": tier,
        }
        _update_supabase_song(
            song_id,
            {
                "audio_format": audio_format,
                "duration_sec": duration_sec,
                "drive_files": drive_files,
                "lyrics_synced": lyrics_synced,
                "lyrics_source": lyrics_source,
                "status": "ready",
                "processing_tier": tier,
                "error_message": None,
            },
        )
        _update_supabase_job(song_id, "done", None)
        return result
    except Exception as exc:
        err_msg = str(exc)[:500]
        _update_supabase_song(song_id, {"status": "failed", "error_message": err_msg})
        _update_supabase_job(song_id, "failed", err_msg)
        raise
    finally:
        release_gpu_memory()
        shutil.rmtree(job_dir, ignore_errors=True)


async def _lane2_idle_loop() -> None:
    while True:
        await asyncio.sleep(config.lane2_poll_interval_sec)
        if not config.enable_lane2_idle or lane1_lock.locked():
            continue
        job = await asyncio.to_thread(_claim_supabase_job)
        if not job:
            continue
        async with lane1_lock:
            state["busy_lane2"] = True
            state["current_song_id"] = job["song_id"]
            work_dir = config.temp_dir / f"fetch_{uuid.uuid4().hex[:8]}"
            try:
                fetched = await asyncio.to_thread(
                    fetch_audio_from_youtube,
                    job["source_url"],
                    work_dir,
                    job.get("title", ""),
                    job.get("artist", ""),
                )
                fmt: AudioFormat = job.get("audio_format") or config.default_audio_format
                await asyncio.to_thread(
                    _run_pipeline_sync,
                    job["song_id"],
                    job["canonical_key"],
                    fetched.audio_path,
                    fetched.title,
                    fetched.artist,
                    fetched.duration_sec,
                    fmt,
                    bool(job.get("replace_existing", False)),
                    int(job.get("lane", 2)),
                    "home_pc",
                )
            except Exception:
                pass
            finally:
                shutil.rmtree(work_dir, ignore_errors=True)
                state["busy_lane2"] = False
                state["current_song_id"] = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(_lane2_idle_loop())
    yield
    task.cancel()


app = FastAPI(title="BandBox Karaoke Local GPU Worker", lifespan=lifespan)


@app.get("/search")
def search_youtube(q: str, limit: int = 8) -> dict:
    """Residential-IP YouTube search fallback via yt-dlp when Vercel HTML fetch is rate-limited."""
    import json
    import subprocess

    query = q.strip()
    if len(query) < 2:
        return {"items": []}
    capped = max(1, min(15, int(limit)))
    cmd = [
        "yt-dlp",
        "--flat-playlist",
        "--dump-single-json",
        f"ytsearch{capped}:{query}",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=15)
    if res.returncode != 0:
        return {"items": []}
    try:
        data = json.loads(res.stdout)
        entries = data.get("entries") or []
        items = []
        for e in entries:
            vid = e.get("id")
            if not vid:
                continue
            dur_sec = int(e.get("duration") or 0)
            dur_text = f"{dur_sec // 60}:{dur_sec % 60:02d}" if dur_sec > 0 else ""
            items.append(
                {
                    "videoId": vid,
                    "rawTitle": e.get("title") or "",
                    "channel": e.get("channel") or e.get("uploader") or "",
                    "durationText": dur_text,
                    "durationSec": dur_sec,
                    "thumbnailUrl": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                }
            )
        return {"items": items}
    except Exception:
        return {"items": []}


@app.get("/health")
def health() -> dict:
    gpu_name = "CPU"
    vram_gb = 0.0
    try:
        import torch

        if torch.cuda.is_available():
            gpu_name = torch.cuda.get_device_name(0)
            vram_gb = round(torch.cuda.get_device_properties(0).total_memory / (1024**3), 2)
    except Exception:
        pass

    return {
        "ok": True,
        "worker_id": config.worker_id,
        "gpu": gpu_name,
        "vram_gb": vram_gb,
        "vram_profile": config.vram_profile,
        "demucs_segment": config.demucs_segment,
        "default_audio_format": config.default_audio_format,
        "busy_lane1": state["busy_lane1"],
        "busy_lane2": state["busy_lane2"],
        "current_song_id": state["current_song_id"],
        "lane2_idle_enabled": config.enable_lane2_idle,
    }


@app.post("/process", dependencies=[Depends(_verify_token)])
async def process_song(req: ProcessRequest) -> dict:
    fmt: AudioFormat = req.audio_format or config.default_audio_format
    async with lane1_lock:
        state["busy_lane1"] = True
        state["current_song_id"] = req.song_id
        work_dir = config.temp_dir / f"fetch_{uuid.uuid4().hex[:8]}"
        try:
            fetched = await asyncio.to_thread(
                fetch_audio_from_youtube, req.source_url, work_dir, req.title, req.artist
            )
            return await asyncio.to_thread(
                _run_pipeline_sync,
                req.song_id,
                req.canonical_key,
                fetched.audio_path,
                fetched.title,
                fetched.artist,
                fetched.duration_sec,
                fmt,
                req.replace_existing,
                req.lane,
                "home_pc",
            )
        finally:
            shutil.rmtree(work_dir, ignore_errors=True)
            state["busy_lane1"] = False
            state["current_song_id"] = None


@app.post("/process-upload", dependencies=[Depends(_verify_token)])
async def process_upload(
    song_id: str = Form(...),
    canonical_key: str = Form(...),
    title: str = Form(""),
    artist: str = Form(""),
    audio_format: Optional[AudioFormat] = Form(None),
    replace_existing: bool = Form(False),
    file: UploadFile = File(...),
) -> dict:
    fmt: AudioFormat = audio_format or config.default_audio_format
    async with lane1_lock:
        state["busy_lane1"] = True
        state["current_song_id"] = song_id
        work_dir = config.temp_dir / f"upload_{uuid.uuid4().hex[:8]}"
        work_dir.mkdir(parents=True, exist_ok=True)
        dest = work_dir / (file.filename or "upload.wav")
        try:
            with dest.open("wb") as out:
                out.write(await file.read())
            fetched = prepare_uploaded_audio(dest, title=title or None, artist=artist or None)
            return await asyncio.to_thread(
                _run_pipeline_sync,
                song_id,
                canonical_key,
                fetched.audio_path,
                fetched.title,
                fetched.artist,
                fetched.duration_sec,
                fmt,
                replace_existing,
                1,
                "home_pc",
            )
        finally:
            shutil.rmtree(work_dir, ignore_errors=True)
            state["busy_lane1"] = False
            state["current_song_id"] = None
