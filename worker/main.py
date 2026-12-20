"""FastAPI AI Worker for BandBox Karaoke (Tier 2 Home PC: GTX 1060 6GB / Future 12GB).

Supports:
- Lane 1 (Urgent): Top 3-5 queue songs & Play Next preemption via POST /process or /process-upload.
- Lane 2 (Idle Wishlist): Polls Supabase `claim_next_job(..., p_allow_lane2=True)` ONLY when Lane 1 is idle,
  silently processing far-queue and soft-deleted songs into Google Drive 5TB at zero Cloud GPU cost!
"""

from __future__ import annotations

import asyncio
import re
import shutil
import sys
import traceback
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal, Optional

import requests
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from audio_fetcher import fetch_audio_from_youtube, prepare_uploaded_audio
from config import AudioFormat, load_config
from drive_uploader import upload_stems_to_drive
from lyrics_engine import build_synced_lyrics
from stem_separator import FORMAT_SPEC, release_gpu_memory, separate_to_four_stems

SAFE_KEY_RE = re.compile(r"^[a-zA-Z0-9._-]{1,100}$")
VALID_STEMS = ("vocals", "guitar", "drums", "others")

config = load_config()
lane1_lock = asyncio.Lock()
lane1_queue: asyncio.Queue["ProcessRequest"] = asyncio.Queue()
queued_song_ids: set[str] = set()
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


class RealignLyricsRequest(BaseModel):
    song_id: str
    canonical_key: str
    title: str
    artist: str = ""
    audio_format: AudioFormat = "flac"
    youtube_id: Optional[str] = None


class SyncDriveRequest(BaseModel):
    song_id: str
    canonical_key: str
    title: str
    artist: str = ""
    audio_format: AudioFormat = "flac"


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


def _safe_key(val: str) -> str:
    cleaned = val.strip()
    if not SAFE_KEY_RE.match(cleaned) or ".." in cleaned:
        raise HTTPException(status_code=400, detail="Invalid canonical_key")
    return cleaned


def _local_stem_path(canonical_key: str, audio_format: AudioFormat, stem: str) -> Path:
    safe_key = _safe_key(canonical_key)
    if audio_format not in FORMAT_SPEC:
        raise HTTPException(status_code=400, detail="Invalid audio_format")
    if stem not in VALID_STEMS:
        raise HTTPException(status_code=400, detail="Invalid stem name")
    ext = FORMAT_SPEC[audio_format]["ext"]
    return config.stems_cache_dir / safe_key / audio_format / f"{stem}.{ext}"


def _persist_local_stems(
    canonical_key: str,
    audio_format: AudioFormat,
    stems: dict[str, Path],
) -> dict[str, Path]:
    safe_key = re.sub(r"[^a-zA-Z0-9._-]", "_", canonical_key)[:100]
    target_dir = config.stems_cache_dir / safe_key / audio_format
    target_dir.mkdir(parents=True, exist_ok=True)
    ext = FORMAT_SPEC[audio_format]["ext"]
    saved: dict[str, Path] = {}
    for stem_name, src_path in stems.items():
        if stem_name not in VALID_STEMS or not src_path.exists():
            continue
        dest = target_dir / f"{stem_name}.{ext}"
        shutil.copy2(src_path, dest)
        saved[stem_name] = dest
    return saved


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
            {
                "status": "processing_lane1" if lane == 1 else "processing_lane2",
                "processing_tier": tier,
                "error_message": None,
            },
        )
        stems, vocals_wav = separate_to_four_stems(audio_path, job_dir, config, audio_format=audio_format)
        # Immediately persist to local Drive D: cache so Host LAN playback works with zero latency
        local_stems = _persist_local_stems(canonical_key, audio_format, stems)

        yt_id = canonical_key[3:] if canonical_key.startswith("yt_") else None
        inst_paths = [
            str(local_stems[s]) for s in ("guitar", "drums", "others") if s in local_stems
        ]
        try:
            lyrics_synced, lyrics_source = build_synced_lyrics(
                title,
                artist,
                str(vocals_wav),
                config,
                youtube_id=yt_id,
                actual_duration_sec=duration_sec,
                inst_paths=inst_paths,
            )
        except Exception as lyrics_exc:
            print(
                f"[WARN] Lyrics alignment failed for {canonical_key} (continuing with 4-stem audio): {lyrics_exc}",
                file=sys.stderr,
                flush=True,
            )
            lyrics_synced, lyrics_source = [], "none"
        folder_label = f"{title} - {artist}".strip(" -") if artist else title
        drive_upload_error: str | None = None
        try:
            uploaded = upload_stems_to_drive(
                config=config,
                canonical_key=canonical_key,
                stems=stems,
                audio_format=audio_format,
                song_folder_label=folder_label,
            )
        except Exception as drive_exc:
            drive_upload_error = str(drive_exc)[:300]
            print(
                f"[WARN] Google Drive upload failed for {canonical_key} (serving from local cache): {drive_upload_error}",
                file=sys.stderr,
                flush=True,
            )
            mime_type = FORMAT_SPEC[audio_format]["mime"]
            uploaded = {}
            for stem_name, local_path in local_stems.items():
                uploaded[stem_name] = {
                    "fileId": "",
                    "name": local_path.name,
                    "bytes": local_path.stat().st_size,
                    "mimeType": mime_type,
                    "localOnly": True,
                }

        # Preserve all previously generated formats inside drive_files["formats"]
        existing_drive_files = _get_existing_drive_files(song_id)
        formats_map = dict(existing_drive_files.get("formats") or {})
        formats_map[audio_format] = uploaded
        drive_files: dict = {**uploaded, "formats": formats_map, "localCached": True}
        if drive_upload_error:
            drive_files["driveUploadError"] = drive_upload_error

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
            "drive_upload_error": drive_upload_error,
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
                "error_message": drive_upload_error,
            },
        )
        _update_supabase_job(song_id, "done", drive_upload_error)
        return result
    except Exception as exc:
        err_msg = str(exc)[:500]
        traceback.print_exc(file=sys.stderr)
        _update_supabase_song(song_id, {"status": "failed", "error_message": err_msg})
        _update_supabase_job(song_id, "failed", err_msg)
        raise
    finally:
        release_gpu_memory()
        shutil.rmtree(job_dir, ignore_errors=True)


async def _lane1_worker_loop() -> None:
    while True:
        req = await lane1_queue.get()
        fmt: AudioFormat = req.audio_format or config.default_audio_format
        async with lane1_lock:
            state["busy_lane1"] = True
            state["current_song_id"] = req.song_id
            work_dir = config.temp_dir / f"fetch_{uuid.uuid4().hex[:8]}"
            try:
                fetched = await asyncio.to_thread(
                    fetch_audio_from_youtube, req.source_url, work_dir, req.title, req.artist
                )
                await asyncio.to_thread(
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
            except Exception as exc:
                err_msg = str(exc)[:500]
                traceback.print_exc(file=sys.stderr)
                await asyncio.to_thread(
                    _update_supabase_song,
                    req.song_id,
                    {"status": "failed", "error_message": err_msg},
                )
                await asyncio.to_thread(_update_supabase_job, req.song_id, "failed", err_msg)
            finally:
                shutil.rmtree(work_dir, ignore_errors=True)
                queued_song_ids.discard(req.song_id)
                state["busy_lane1"] = False
                state["current_song_id"] = None
                lane1_queue.task_done()


async def _lane2_idle_loop() -> None:
    while True:
        await asyncio.sleep(config.lane2_poll_interval_sec)
        if not config.enable_lane2_idle or lane1_lock.locked() or not lane1_queue.empty():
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
            except Exception as exc:
                err_msg = str(exc)[:500]
                traceback.print_exc(file=sys.stderr)
                await asyncio.to_thread(
                    _update_supabase_song,
                    job["song_id"],
                    {"status": "failed", "error_message": err_msg},
                )
                await asyncio.to_thread(_update_supabase_job, job["song_id"], "failed", err_msg)
            finally:
                shutil.rmtree(work_dir, ignore_errors=True)
                state["busy_lane2"] = False
                state["current_song_id"] = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    lane1_task = asyncio.create_task(_lane1_worker_loop())
    lane2_task = asyncio.create_task(_lane2_idle_loop())
    yield
    lane1_task.cancel()
    lane2_task.cancel()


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
        sys.executable,
        "-m",
        "yt_dlp",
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


@app.get("/stems/{canonical_key}/{audio_format}/{stem}", dependencies=[Depends(_verify_token)])
def serve_cached_stem(canonical_key: str, audio_format: AudioFormat, stem: str) -> FileResponse:
    path = _local_stem_path(canonical_key, audio_format, stem)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Stem not found in local worker cache")
    mime = FORMAT_SPEC[audio_format]["mime"]
    return FileResponse(path=path, media_type=mime, filename=path.name)


@app.post("/realign-lyrics", dependencies=[Depends(_verify_token)])
async def realign_lyrics(req: RealignLyricsRequest) -> dict:
    """Re-aligns synced lyrics directly to already-cached 4-stem waveforms (< 2s, skips Demucs)."""
    vocals_path = _local_stem_path(req.canonical_key, req.audio_format, "vocals")
    if not vocals_path.exists():
        raise HTTPException(status_code=404, detail="Cached vocals stem not found for realign")

    inst_paths = []
    for s in ("guitar", "drums", "others"):
        p = _local_stem_path(req.canonical_key, req.audio_format, s)
        if p.exists():
            inst_paths.append(str(p))

    yt_id = req.youtube_id or (
        req.canonical_key[3:] if req.canonical_key.startswith("yt_") else None
    )

    def _run_realign() -> tuple[list[dict], str]:
        return build_synced_lyrics(
            req.title,
            req.artist,
            str(vocals_path),
            config,
            youtube_id=yt_id,
            inst_paths=inst_paths,
        )

    lyrics_synced, lyrics_source = await asyncio.to_thread(_run_realign)
    await asyncio.to_thread(
        _update_supabase_song,
        req.song_id,
        {"lyrics_synced": lyrics_synced, "lyrics_source": lyrics_source},
    )
    return {
        "ok": True,
        "song_id": req.song_id,
        "lines": len(lyrics_synced),
        "lyrics_source": lyrics_source,
        "first_line": lyrics_synced[0] if lyrics_synced else None,
    }


@app.post("/sync-drive", dependencies=[Depends(_verify_token)])
async def sync_cached_stems_to_drive(req: SyncDriveRequest) -> dict:
    """Uploads already-cached local stems directly to Google Drive 5TB without re-running Demucs."""
    local_stems: dict[str, Path] = {}
    for stem in VALID_STEMS:
        p = _local_stem_path(req.canonical_key, req.audio_format, stem)
        if not p.exists():
            raise HTTPException(
                status_code=404,
                detail=f"Cached stem '{stem}' ({req.audio_format}) not found for {req.canonical_key}",
            )
        local_stems[stem] = p

    folder_label = f"{req.title} - {req.artist}".strip(" -") if req.artist else req.title
    uploaded = await asyncio.to_thread(
        upload_stems_to_drive,
        config,
        req.canonical_key,
        local_stems,
        req.audio_format,
        folder_label,
    )

    existing_drive_files = await asyncio.to_thread(_get_existing_drive_files, req.song_id)
    formats_map = dict(existing_drive_files.get("formats") or {})
    formats_map[req.audio_format] = uploaded
    drive_files: dict = {**uploaded, "formats": formats_map, "localCached": True}

    await asyncio.to_thread(
        _update_supabase_song,
        req.song_id,
        {"drive_files": drive_files, "error_message": None, "status": "ready"},
    )
    await asyncio.to_thread(_update_supabase_job, req.song_id, "done", None)

    return {
        "ok": True,
        "song_id": req.song_id,
        "audio_format": req.audio_format,
        "uploaded": uploaded,
    }


@app.post("/process", status_code=202, dependencies=[Depends(_verify_token)])
async def process_song(req: ProcessRequest) -> dict:
    if state["current_song_id"] == req.song_id or req.song_id in queued_song_ids:
        return {
            "ok": True,
            "accepted": True,
            "alreadyQueued": True,
            "song_id": req.song_id,
        }

    queued_song_ids.add(req.song_id)
    await asyncio.to_thread(
        _update_supabase_song,
        req.song_id,
        {
            "status": "processing_lane1" if req.lane == 1 else "processing_lane2",
            "processing_tier": "home_pc",
            "error_message": None,
        },
    )
    await lane1_queue.put(req)
    return {
        "ok": True,
        "accepted": True,
        "alreadyQueued": False,
        "song_id": req.song_id,
        "queueDepth": lane1_queue.qsize(),
    }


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
