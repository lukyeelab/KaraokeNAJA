"""FastAPI AI Worker for BandBox Karaoke (Tier 2 Home PC: GTX 1060 6GB / Future 12GB).

Supports:
- Lane 1 (Urgent): Top 3-5 queue songs & Play Next preemption via POST /process or /process-upload.
- Lane 2 (Idle Wishlist): Polls Supabase `claim_next_job(..., p_allow_lane2=True)` ONLY when Lane 1 is idle,
  silently processing far-queue and soft-deleted songs into Google Drive 5TB at zero Cloud GPU cost!
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import re
import shutil
import sys
import threading
import time
import traceback
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, Optional

import requests
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

from audio_fetcher import fetch_audio_from_youtube, prepare_uploaded_audio
from config import AudioFormat, load_config
from drive_uploader import (
    download_song_stem_from_drive,
    init_resumable_session,
    sync_voice_models_from_drive,
    upload_file_in_chunks,
    upload_stems_to_drive,
    upload_subtitles_to_drive,
    upload_voice_cover_to_drive,
)
from lyrics_engine import build_synced_lyrics_with_meta, format_synced_lyrics_to_lrc
from rvc_engine import (
    convert_song_vocals_sync,
    delete_voice_model,
    import_voice_model,
    is_rvc_available,
    list_voices,
    mix_full_cover_sync,
    prepare_training_dataset,
    read_voice_meta,
    recover_interrupted_trainings,
    slugify_voice_id,
    sync_voice_model_to_drive,
    train_voice_model_sync,
    update_voice_meta,
    validate_cover_id,
    validate_voice_id,
    write_voice_meta,
)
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
    "current_task_label": None,
    "supabase_poller_alive": False,
    "last_poll_ok_at": None,
    "last_poll_error": None,
}
voice_jobs_state = {
    "training_voice_id": None,
    "converting_song_id": None,
    "converting_voice_id": None,
    "converting_stage": None,
    "last_error": None,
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
    reject_if_busy: bool = False


class RealignLyricsRequest(BaseModel):
    song_id: str
    canonical_key: str
    title: str
    artist: str = ""
    audio_format: AudioFormat = "flac"
    youtube_id: Optional[str] = None
    mode: Literal["auto", "studio", "concert"] = "concert"
    custom_lyrics: Optional[str] = None


class SyncDriveRequest(BaseModel):
    song_id: str
    canonical_key: str
    title: str
    artist: str = ""
    audio_format: AudioFormat = "flac"


class ConvertSongVoiceRequest(BaseModel):
    song_id: str
    canonical_key: str
    title: str = ""
    artist: str = ""
    audio_format: AudioFormat = "flac"
    voice_id: str
    pitch_shift: int = 0
    index_rate: float = 0.55
    protect: float = 0.33
    volume_envelope: float = 0.25
    add_studio_reverb: bool = True
    separate_backing_vocals: bool = True
    match_loudness: bool = True


def _is_valid_upload_ticket(ticket: Optional[str]) -> bool:
    if not ticket or not config.worker_auth_token or "." not in ticket:
        return False
    parts = ticket.strip().split(".", 1)
    if len(parts) != 2:
        return False
    exp_str, sig = parts
    try:
        exp_ts = int(exp_str)
    except ValueError:
        return False
    if exp_ts < int(time.time()):
        return False
    expected_sig = hmac.new(
        config.worker_auth_token.encode("utf-8"),
        f"bandbox:{exp_ts}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(sig.lower(), expected_sig.lower())


def _verify_token(
    authorization: Optional[str] = Header(default=None),
    x_upload_ticket: Optional[str] = Header(default=None),
    ticket: Optional[str] = Query(default=None),
) -> None:
    if not config.worker_auth_token:
        return
    expected = f"Bearer {config.worker_auth_token}"
    if authorization == expected:
        return
    if _is_valid_upload_ticket(x_upload_ticket) or _is_valid_upload_ticket(ticket):
        return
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


def _try_claim_specific_job(
    song_id: str,
    lane: int = 1,
    audio_format: str = "flac",
    replace_existing: bool = False,
) -> tuple[bool, Optional[str]]:
    """Atomically claims `background_jobs` for `song_id` before direct HTTP `/process` runs.

    Prevents 2+ PCs in a multi-PC cluster from duplicating the exact same song when one PC
    receives HTTP `/process` and another PC's 4-second `claim_next_job` poller runs concurrently!
    """
    if not config.supabase_url or not config.supabase_service_key:
        return True, None

    rep_headers = {**_supabase_headers(), "Prefer": "return=representation"}
    allowed = "pending,failed,done" if replace_existing else "pending,failed"
    patch_url = (
        f"{config.supabase_url}/rest/v1/background_jobs"
        f"?song_id=eq.{song_id}&status=in.({allowed})"
    )
    patch_body = {
        "status": "claimed",
        "worker_id": config.worker_id,
        "lane": lane,
        "audio_format": audio_format,
        "replace_existing": bool(replace_existing),
        "last_error": None,
    }
    try:
        res = requests.patch(patch_url, headers=rep_headers, json=patch_body, timeout=12)
        if res.status_code == 200:
            rows = res.json()
            if isinstance(rows, list) and len(rows) > 0:
                return True, None

        # Row was not in allowed statuses (either already claimed, already done, or doesn't exist yet)
        check_url = (
            f"{config.supabase_url}/rest/v1/background_jobs"
            f"?song_id=eq.{song_id}&select=status,worker_id"
        )
        chk = requests.get(check_url, headers=_supabase_headers(), timeout=10)
        if chk.status_code == 200:
            existing_rows = chk.json()
            if isinstance(existing_rows, list) and existing_rows:
                row = existing_rows[0]
                st = str(row.get("status") or "")
                owner = str(row.get("worker_id") or "")
                if st == "claimed":
                    if owner == config.worker_id:
                        return True, None
                    return False, owner or "other-pc"
                if st == "done" and not replace_existing:
                    return False, "done"

            # No row existed in background_jobs at all -> insert an exclusive claimed lock row
            ins_headers = {
                **_supabase_headers(),
                "Prefer": "resolution=ignore-duplicates,return=representation",
            }
            ins_res = requests.post(
                f"{config.supabase_url}/rest/v1/background_jobs",
                headers=ins_headers,
                json={
                    "song_id": song_id,
                    "lane": lane,
                    "priority": 10 if lane == 1 else 100,
                    "audio_format": audio_format,
                    "replace_existing": bool(replace_existing),
                    "status": "claimed",
                    "worker_id": config.worker_id,
                    "last_error": None,
                },
                timeout=12,
            )
            if ins_res.status_code in (200, 201):
                ins_rows = ins_res.json()
                if isinstance(ins_rows, list) and len(ins_rows) > 0:
                    return True, None
            # Lost concurrent insert race -> re-read owner
            chk2 = requests.get(check_url, headers=_supabase_headers(), timeout=10)
            if chk2.status_code == 200:
                rows2 = chk2.json()
                if isinstance(rows2, list) and rows2:
                    owner2 = str(rows2[0].get("worker_id") or "")
                    if owner2 == config.worker_id:
                        return True, None
                    return False, owner2 or "other-pc"
    except Exception as exc:
        print(
            f"[WARN] Exclusive claim check failed for {song_id} (proceeding safely): {exc}",
            file=sys.stderr,
            flush=True,
        )
    return True, None


def _claim_supabase_job() -> Optional[dict]:
    if not config.supabase_url or not config.supabase_service_key:
        return None
    url = f"{config.supabase_url}/rest/v1/rpc/claim_next_job"
    headers = {k: v for k, v in _supabase_headers().items() if k != "Prefer"}
    res = requests.post(
        url,
        headers=headers,
        json={"p_worker_id": config.worker_id, "p_allow_lane2": config.enable_lane2_idle},
        timeout=15,
    )
    if res.status_code != 200:
        msg = f"claim_next_job HTTP {res.status_code}: {res.text[:200]}"
        state["last_poll_error"] = msg
        print(f"[WARN] {msg}", file=sys.stderr, flush=True)
        return None
    state["last_poll_ok_at"] = datetime.now(timezone.utc).isoformat()
    state["last_poll_error"] = None
    rows = res.json()
    return rows[0] if isinstance(rows, list) and rows else None


def _reset_stale_claimed_jobs() -> None:
    """Resets any jobs left in `claimed` status by this worker after an unexpected reboot/restart."""
    if not config.supabase_url or not config.supabase_service_key:
        return
    try:
        url = (
            f"{config.supabase_url}/rest/v1/background_jobs"
            f"?worker_id=eq.{config.worker_id}&status=eq.claimed"
        )
        requests.patch(
            url,
            headers=_supabase_headers(),
            json={"status": "pending", "last_error": "Recovered after worker restart"},
            timeout=10,
        )
    except Exception as exc:
        print(f"[WARN] Failed to reset stale claimed jobs on startup: {exc}", file=sys.stderr, flush=True)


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


def _local_lead_vocal_path(canonical_key: str) -> Optional[str]:
    safe_key = _safe_key(canonical_key)
    p = config.stems_cache_dir / safe_key / "lead_split" / "lead_vocals.flac"
    return str(p) if p.exists() else None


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


def _persist_local_subtitles(
    canonical_key: str,
    lyrics_synced: list[dict],
) -> tuple[Path, Path]:
    safe_key = re.sub(r"[^a-zA-Z0-9._-]", "_", canonical_key)[:100]
    target_dir = config.stems_cache_dir / safe_key
    target_dir.mkdir(parents=True, exist_ok=True)
    json_path = target_dir / "lyrics_synced.json"
    lrc_path = target_dir / "lyrics.lrc"
    json_path.write_text(json.dumps(lyrics_synced, ensure_ascii=False), encoding="utf-8")
    lrc_path.write_text(format_synced_lyrics_to_lrc(lyrics_synced), encoding="utf-8")
    return json_path, lrc_path


def _compute_next_voice_cover_version(
    existing_covers: dict,
    voice_id: str,
) -> tuple[int, str]:
    """Computes the next version number (1, 2, 3...) and coverId for `(song, voice_id)`."""
    vid = validate_voice_id(voice_id)
    found_versions: list[int] = []
    ver_suffix_re = re.compile(r"__v(\d+)$")

    for key, val in (existing_covers or {}).items():
        if not isinstance(val, dict):
            continue
        entry_vid = str(val.get("voiceId") or "").strip().lower()
        key_str = str(key).strip().lower()
        if entry_vid == vid or key_str == vid or key_str.startswith(f"{vid}__v"):
            v_num = 1
            raw_v = val.get("version")
            if isinstance(raw_v, (int, float)) and int(raw_v) >= 1:
                v_num = int(raw_v)
            else:
                m = ver_suffix_re.search(key_str)
                if m:
                    v_num = max(1, int(m.group(1)))
            found_versions.append(v_num)

    next_v = (max(found_versions) + 1) if found_versions else 1
    return next_v, f"{vid}__v{next_v}"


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
            lyrics_synced, lyrics_source, alignment_mode = build_synced_lyrics_with_meta(
                title,
                artist,
                str(vocals_wav),
                config,
                youtube_id=yt_id,
                actual_duration_sec=duration_sec,
                inst_paths=inst_paths,
                mode="auto",
                lead_vocals_path=_local_lead_vocal_path(canonical_key),
            )
        except Exception as lyrics_exc:
            print(
                f"[WARN] Lyrics alignment failed for {canonical_key} (continuing with 4-stem audio): {lyrics_exc}",
                file=sys.stderr,
                flush=True,
            )
            lyrics_synced, lyrics_source, alignment_mode = [], "none", "studio"

        folder_label = f"{title} - {artist}".strip(" -") if artist else title
        subtitles_meta: dict | None = None
        if lyrics_synced:
            try:
                json_sub_path, lrc_sub_path = _persist_local_subtitles(canonical_key, lyrics_synced)
                subtitles_meta = {
                    "jsonFileId": "",
                    "lrcFileId": "",
                    "mode": alignment_mode,
                    "lineCount": len(lyrics_synced),
                    "updatedAt": datetime.now(timezone.utc).isoformat(),
                }
                if config.gas_webapp_url and config.gas_shared_secret:
                    try:
                        drive_sub = upload_subtitles_to_drive(
                            config=config,
                            canonical_key=canonical_key,
                            lrc_path=lrc_sub_path,
                            json_path=json_sub_path,
                            song_folder_label=folder_label,
                        )
                        subtitles_meta.update(drive_sub)
                    except Exception as sub_drive_exc:
                        print(
                            f"[WARN] Subtitles Drive upload failed for {canonical_key}: {sub_drive_exc}",
                            file=sys.stderr,
                            flush=True,
                        )
            except Exception as sub_local_exc:
                print(
                    f"[WARN] Local subtitles save failed for {canonical_key}: {sub_local_exc}",
                    file=sys.stderr,
                    flush=True,
                )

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

        # Preserve previously generated formats, voiceCovers, and manual lyricsOffsetMs
        existing_drive_files = _get_existing_drive_files(song_id)
        formats_map = dict(existing_drive_files.get("formats") or {})
        formats_map[audio_format] = uploaded
        drive_files: dict = {
            **existing_drive_files,
            **uploaded,
            "formats": formats_map,
            "localCached": True,
        }
        if subtitles_meta is not None:
            drive_files["subtitles"] = subtitles_meta
        if drive_upload_error:
            drive_files["driveUploadError"] = drive_upload_error
        else:
            drive_files.pop("driveUploadError", None)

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
            state["current_task_label"] = f"กำลังแยก 4 แทร็ก: {req.title or req.canonical_key}"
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
                state["current_task_label"] = None
                lane1_queue.task_done()


async def _lane2_idle_loop() -> None:
    """Polls Supabase `claim_next_job` continuously (Lane 1 urgent first, Lane 2 when idle).

    Allows Vercel (even without Cloudflare Tunnel) to enqueue songs that this Home PC GPU
    claims automatically within ~4s. Hardened so sleep/wake or Wi-Fi hiccups never kill the loop.
    """
    state["supabase_poller_alive"] = True
    try:
        while True:
            try:
                await asyncio.sleep(max(2, config.lane2_poll_interval_sec))
                if lane1_lock.locked() or not lane1_queue.empty():
                    continue
                job = await asyncio.to_thread(_claim_supabase_job)
                if not job:
                    continue
                job_lane = int(job.get("lane", 2))
                async with lane1_lock:
                    if job_lane == 1:
                        state["busy_lane1"] = True
                    else:
                        state["busy_lane2"] = True
                    state["current_song_id"] = job["song_id"]
                    state["current_task_label"] = f"กำลังแยก 4 แทร็ก: {job.get('title') or job.get('canonical_key') or ''}"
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
                            job_lane,
                            "home_pc",
                        )
                    except Exception as exc:
                        err_msg = str(exc)[:500]
                        traceback.print_exc(file=sys.stderr)
                        try:
                            await asyncio.to_thread(
                                _update_supabase_song,
                                job["song_id"],
                                {"status": "failed", "error_message": err_msg},
                            )
                            await asyncio.to_thread(
                                _update_supabase_job, job["song_id"], "failed", err_msg
                            )
                        except Exception:
                            pass
                    finally:
                        shutil.rmtree(work_dir, ignore_errors=True)
                        state["busy_lane1"] = False
                        state["busy_lane2"] = False
                        state["current_song_id"] = None
                        state["current_task_label"] = None
            except asyncio.CancelledError:
                raise
            except Exception as loop_exc:
                err_text = str(loop_exc)[:300]
                state["last_poll_error"] = err_text
                print(
                    f"[WARN] Supabase poller transient error (retrying in 5s): {err_text}",
                    file=sys.stderr,
                    flush=True,
                )
                await asyncio.sleep(5)
    finally:
        state["supabase_poller_alive"] = False


_drive_voice_pull_lock = threading.Lock()
_drive_voice_pull_in_flight = False
_last_drive_voice_pull_ts = 0.0


def _trigger_bg_drive_voice_pull(force: bool = False) -> None:
    """Restores missing voice models from Google Drive `_VoiceModels/` in a non-blocking daemon thread."""
    global _drive_voice_pull_in_flight, _last_drive_voice_pull_ts
    if not config.gas_webapp_url or not config.gas_shared_secret:
        return
    now = time.monotonic()
    with _drive_voice_pull_lock:
        if _drive_voice_pull_in_flight:
            return
        if not force and _last_drive_voice_pull_ts > 0 and (now - _last_drive_voice_pull_ts) < 60.0:
            return
        _drive_voice_pull_in_flight = True
        _last_drive_voice_pull_ts = now

    def _run() -> None:
        global _drive_voice_pull_in_flight
        try:
            res = sync_voice_models_from_drive(config, force=force)
            dl = res.get("downloaded") or []
            if dl:
                print(
                    f"[drive-voices] Restored {len(dl)} voice model(s) from Google Drive: {', '.join(dl)}",
                    flush=True,
                )
        except Exception as exc:
            print(f"[WARN] Google Drive voice model auto-pull skipped: {exc}", file=sys.stderr, flush=True)
        finally:
            with _drive_voice_pull_lock:
                _drive_voice_pull_in_flight = False

    threading.Thread(target=_run, daemon=True).start()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    recover_interrupted_trainings(config)
    _trigger_bg_drive_voice_pull(force=False)
    await asyncio.to_thread(_reset_stale_claimed_jobs)
    lane1_task = asyncio.create_task(_lane1_worker_loop())
    lane2_task = asyncio.create_task(_lane2_idle_loop())
    yield
    lane1_task.cancel()
    lane2_task.cancel()


app = FastAPI(title="BandBox Karaoke Local GPU Worker", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "https://karaokeforlukyee.vercel.app",
    ],
    allow_origin_regex=r"^https://.*\.vercel\.app$",
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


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

    rvc_ready = False
    try:
        rvc_ready = bool(is_rvc_available(config).get("ready"))
    except Exception:
        pass

    return {
        "ok": True,
        "worker_id": config.worker_id,
        "worker_role": config.worker_role,
        "rvc_ready": rvc_ready,
        "gpu": gpu_name,
        "vram_gb": vram_gb,
        "vram_profile": config.vram_profile,
        "demucs_segment": config.demucs_segment,
        "default_audio_format": config.default_audio_format,
        "busy_lane1": state["busy_lane1"],
        "busy_lane2": state["busy_lane2"],
        "current_song_id": state["current_song_id"],
        "current_task_label": state["current_task_label"],
        "training_voice_id": voice_jobs_state["training_voice_id"],
        "converting_song_id": voice_jobs_state["converting_song_id"],
        "converting_stage": voice_jobs_state["converting_stage"],
        "lane2_idle_enabled": config.enable_lane2_idle,
        "poll_interval_sec": config.lane2_poll_interval_sec,
        "supabase_poller_alive": state["supabase_poller_alive"],
        "last_poll_ok_at": state["last_poll_ok_at"],
        "last_poll_error": state["last_poll_error"],
    }


@app.get("/stems/{canonical_key}/{audio_format}/{stem}", dependencies=[Depends(_verify_token)])
def serve_cached_stem(canonical_key: str, audio_format: AudioFormat, stem: str) -> FileResponse:
    path = _local_stem_path(canonical_key, audio_format, stem)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Stem not found in local worker cache")
    mime = FORMAT_SPEC[audio_format]["mime"]
    return FileResponse(path=path, media_type=mime, filename=path.name)


@app.get("/subtitles/{canonical_key}/{kind}", dependencies=[Depends(_verify_token)])
def serve_cached_subtitles(
    canonical_key: str, kind: Literal["json", "lrc"]
) -> FileResponse:
    safe_key = _safe_key(canonical_key)
    filename = "lyrics_synced.json" if kind == "json" else "lyrics.lrc"
    mime = "application/json; charset=utf-8" if kind == "json" else "text/plain; charset=utf-8"
    path = config.stems_cache_dir / safe_key / filename
    if not path.exists():
        raise HTTPException(status_code=404, detail="Cached subtitles not found")
    return FileResponse(path=path, media_type=mime, filename=filename)


@app.post("/realign-lyrics", dependencies=[Depends(_verify_token)])
async def realign_lyrics(req: RealignLyricsRequest) -> dict:
    """Re-aligns synced lyrics directly to already-cached 4-stem waveforms (supports Concert AI Mode)."""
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

    def _run_realign() -> tuple[list[dict], str, str]:
        return build_synced_lyrics_with_meta(
            req.title,
            req.artist,
            str(vocals_path),
            config,
            youtube_id=yt_id,
            inst_paths=inst_paths,
            mode=req.mode,
            lead_vocals_path=_local_lead_vocal_path(req.canonical_key),
            custom_lyrics=req.custom_lyrics,
        )

    async with lane1_lock:
        state["current_task_label"] = f"กำลัง AI ซิงค์เนื้อร้องตามคลื่นเสียง: {req.title or req.canonical_key}"
        try:
            lyrics_synced, lyrics_source, alignment_mode = await asyncio.to_thread(_run_realign)
        finally:
            state["current_task_label"] = None

    subtitles_meta: dict | None = None
    if lyrics_synced:
        json_sub_path, lrc_sub_path = await asyncio.to_thread(
            _persist_local_subtitles, req.canonical_key, lyrics_synced
        )
        subtitles_meta = {
            "jsonFileId": "",
            "lrcFileId": "",
            "mode": alignment_mode,
            "lineCount": len(lyrics_synced),
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        }
        if config.gas_webapp_url and config.gas_shared_secret:
            folder_label = f"{req.title} - {req.artist}".strip(" -") if req.artist else req.title
            try:
                drive_sub = await asyncio.to_thread(
                    upload_subtitles_to_drive,
                    config,
                    req.canonical_key,
                    lrc_sub_path,
                    json_sub_path,
                    folder_label,
                )
                subtitles_meta.update(drive_sub)
            except Exception as sub_exc:
                print(
                    f"[WARN] Subtitles Drive upload failed during realign: {sub_exc}",
                    file=sys.stderr,
                    flush=True,
                )

    existing_df = await asyncio.to_thread(_get_existing_drive_files, req.song_id)
    updated_df = {**existing_df, "lyricsOffsetMs": 0}
    if subtitles_meta is not None:
        updated_df["subtitles"] = subtitles_meta

    await asyncio.to_thread(
        _update_supabase_song,
        req.song_id,
        {
            "lyrics_synced": lyrics_synced,
            "lyrics_source": lyrics_source,
            "drive_files": updated_df,
        },
    )
    return {
        "ok": True,
        "song_id": req.song_id,
        "lines": len(lyrics_synced),
        "lyrics_source": lyrics_source,
        "mode": alignment_mode,
        "subtitles": subtitles_meta,
        "lyrics_synced": lyrics_synced,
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
    drive_files: dict = {
        **existing_drive_files,
        **uploaded,
        "formats": formats_map,
        "localCached": True,
    }
    drive_files.pop("driveUploadError", None)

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


def _local_voice_vocal_path(canonical_key: str, audio_format: AudioFormat, cover_id: str) -> Path:
    safe_key = _safe_key(canonical_key)
    cid = validate_cover_id(cover_id)
    if audio_format not in FORMAT_SPEC:
        raise HTTPException(status_code=400, detail="Invalid audio_format")
    ext = FORMAT_SPEC[audio_format]["ext"]
    return config.stems_cache_dir / safe_key / audio_format / f"vocals_voice_{cid}.{ext}"


@app.get("/voices", dependencies=[Depends(_verify_token)])
def get_voices() -> dict:
    voices = list_voices(config)
    if len(voices) == 0:
        _trigger_bg_drive_voice_pull(force=False)
    return {
        "ok": True,
        "rvc": is_rvc_available(config),
        "voices": voices,
        "active": voice_jobs_state,
    }


@app.post("/voices/pull-drive", dependencies=[Depends(_verify_token)])
async def pull_voices_from_drive(force: bool = Query(default=False)) -> dict:
    try:
        result = await asyncio.to_thread(sync_voice_models_from_drive, config, force)
        return {
            "ok": bool(result.get("ok", True)),
            **result,
            "voices": list_voices(config),
        }
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"ดึงโมเดลเสียงจาก Google Drive ไม่สำเร็จ: {str(exc)[:300]}",
        )


@app.post("/voices/import", dependencies=[Depends(_verify_token)])
async def import_voice(
    name: str = Form(...),
    pth_file: UploadFile = File(...),
    index_file: Optional[UploadFile] = File(default=None),
) -> dict:
    try:
        pth_bytes = await pth_file.read()
        index_bytes = await index_file.read() if index_file is not None else None
        meta = await asyncio.to_thread(
            import_voice_model,
            config,
            name,
            pth_bytes,
            pth_file.filename or "model.pth",
            index_bytes,
            index_file.filename if index_file is not None else None,
        )
        return {"ok": True, "voice": meta}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/voices/train", status_code=202, dependencies=[Depends(_verify_token)])
async def train_voice(
    name: str = Form(...),
    epochs: int = Form(150),
    sample_rate: int = Form(40000),
    auto_cleanup: bool = Form(True),
    files: list[UploadFile] = File(...),
) -> dict:
    if voice_jobs_state["training_voice_id"]:
        raise HTTPException(
            status_code=409,
            detail="กำลังเทรนโมเดลเสียงอื่นอยู่บนการ์ดจอ กรุณารอให้เสร็จก่อนครับ",
        )
    rvc_status = is_rvc_available(config)
    if not rvc_status.get("ready"):
        raise HTTPException(
            status_code=503,
            detail=f"RVC v2 engine ยังไม่พร้อม: {rvc_status.get('missingPackages')}",
        )

    capped_epochs = max(20, min(500, int(epochs)))
    valid_sr = int(sample_rate) if int(sample_rate) in (32000, 40000, 48000) else 40000
    display_name = name.strip() or "My Voice"
    voice_id = slugify_voice_id(display_name)

    uploaded_payload: list[tuple[str, bytes]] = []
    for f in files:
        content = await f.read()
        if content:
            uploaded_payload.append((f.filename or "clip.wav", content))

    try:
        dataset_dir, total_sec = await asyncio.to_thread(
            prepare_training_dataset, config, voice_id, uploaded_payload, valid_sr
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    meta = write_voice_meta(
        config,
        voice_id,
        {
            "id": voice_id,
            "name": display_name[:60],
            "status": "training",
            "source": "trained",
            "hasPth": False,
            "hasIndex": False,
            "sampleRate": valid_sr,
            "epochs": capped_epochs,
            "datasetDurationSec": total_sec,
            "autoCleanup": bool(auto_cleanup),
            "cleanedWith": None,
            "progressPct": 5,
            "stage": "อยู่ในคิวรอการ์ดจอเริ่มเทรน...",
            "errorMessage": None,
        },
    )

    async def _run_train_bg() -> None:
        voice_jobs_state["training_voice_id"] = voice_id
        voice_jobs_state["last_error"] = None
        async with lane1_lock:
            try:
                await asyncio.to_thread(
                    train_voice_model_sync,
                    config,
                    voice_id,
                    dataset_dir,
                    capped_epochs,
                    valid_sr,
                    None,
                    False,
                    bool(auto_cleanup),
                    False,
                )
            except Exception as exc:
                voice_jobs_state["last_error"] = str(exc)[:400]
                traceback.print_exc(file=sys.stderr)
            finally:
                voice_jobs_state["training_voice_id"] = None

    asyncio.create_task(_run_train_bg())
    return {"ok": True, "accepted": True, "voice": meta}


@app.post("/voices/{voice_id}/resume", status_code=202, dependencies=[Depends(_verify_token)])
async def resume_voice_training(voice_id: str, reclean: bool = False) -> dict:
    try:
        vid = validate_voice_id(voice_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    if voice_jobs_state["training_voice_id"]:
        raise HTTPException(
            status_code=409,
            detail="กำลังเทรนโมเดลเสียงอื่นอยู่บนการ์ดจอ กรุณารอให้เสร็จก่อนครับ",
        )
    rvc_status = is_rvc_available(config)
    if not rvc_status.get("ready"):
        raise HTTPException(
            status_code=503,
            detail=f"RVC v2 engine ยังไม่พร้อม: {rvc_status.get('missingPackages')}",
        )

    meta = read_voice_meta(config, vid)
    if not meta:
        raise HTTPException(status_code=404, detail="ไม่พบข้อมูลโมเดลเสียงนี้")
    if meta.get("status") == "ready" or meta.get("source") == "imported":
        raise HTTPException(status_code=400, detail="โมเดลเสียงนี้พร้อมใช้งานแล้ว ไม่จำเป็นต้องเทรนต่อ")

    dataset_dir = config.voices_dir / vid / "dataset_clean"
    if not dataset_dir.exists() or not any(dataset_dir.glob("*.wav")):
        raise HTTPException(
            status_code=400,
            detail="ไม่พบไฟล์เสียงเดิมในเครื่องสำหรับเทรนต่อ กรุณาอัปโหลดหรืออัดเสียงใหม่ครับ",
        )

    capped_epochs = max(20, min(500, int(meta.get("epochs") or 150)))
    valid_sr = int(meta.get("sampleRate") or 40000)
    if valid_sr not in (32000, 40000, 48000):
        valid_sr = 40000

    use_auto_cleanup = True if reclean else bool(meta.get("autoCleanup", True))
    initial_stage = (
        "กำลังเตรียมล้างเสียงรบกวน & เทรนใหม่จากไฟล์เดิม..."
        if reclean
        else "กำลังเทรนต่อจากไฟล์เสียงเดิม..."
    )
    updated = update_voice_meta(
        config,
        vid,
        status="training",
        autoCleanup=use_auto_cleanup,
        cleanedWith=None if reclean else meta.get("cleanedWith"),
        stage=initial_stage,
        errorMessage=None,
        progressPct=5 if reclean else max(5, int(meta.get("progressPct") or 5)),
    )

    async def _run_resume_bg() -> None:
        voice_jobs_state["training_voice_id"] = vid
        voice_jobs_state["last_error"] = None
        async with lane1_lock:
            try:
                await asyncio.to_thread(
                    train_voice_model_sync,
                    config,
                    vid,
                    dataset_dir,
                    capped_epochs,
                    valid_sr,
                    None,
                    not reclean,
                    use_auto_cleanup,
                    reclean,
                )
            except Exception as exc:
                voice_jobs_state["last_error"] = str(exc)[:400]
                traceback.print_exc(file=sys.stderr)
            finally:
                voice_jobs_state["training_voice_id"] = None

    asyncio.create_task(_run_resume_bg())
    return {"ok": True, "accepted": True, "resumed": True, "reclean": reclean, "voice": updated}


@app.delete("/voices/{voice_id}", dependencies=[Depends(_verify_token)])
async def remove_voice(voice_id: str) -> dict:
    try:
        vid = validate_voice_id(voice_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if voice_jobs_state["training_voice_id"] == vid:
        raise HTTPException(status_code=409, detail="ไม่สามารถลบโมเดลที่กำลังเทรนอยู่ได้")
    deleted = await asyncio.to_thread(delete_voice_model, config, vid)
    if not deleted:
        raise HTTPException(status_code=404, detail="Voice model not found")
    return {"ok": True, "deleted": vid}


@app.post("/voices/{voice_id}/sync-drive", dependencies=[Depends(_verify_token)])
async def sync_voice_drive(voice_id: str) -> dict:
    try:
        vid = validate_voice_id(voice_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    meta = read_voice_meta(config, vid)
    if not meta:
        raise HTTPException(status_code=404, detail="ไม่พบข้อมูลโมเดลเสียงนี้")
    if meta.get("status") != "ready":
        raise HTTPException(status_code=400, detail="โมเดลเสียงนี้ยังไม่พร้อมสำรองขึ้น Drive")

    try:
        updated = await asyncio.to_thread(sync_voice_model_to_drive, config, vid)
        return {"ok": True, "voice": updated}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"สำรองขึ้น Google Drive ไม่สำเร็จ: {str(exc)[:300]}")


@app.post("/voices/convert-song", status_code=202, dependencies=[Depends(_verify_token)])
async def convert_song_to_voice(req: ConvertSongVoiceRequest) -> dict:
    try:
        vid = validate_voice_id(req.voice_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    if voice_jobs_state["training_voice_id"]:
        raise HTTPException(
            status_code=409,
            detail="กำลังเทรนโมเดลเสียงอยู่บน GTX 1060 กรุณารอให้เสร็จก่อนครับ",
        )
    if voice_jobs_state["converting_song_id"]:
        raise HTTPException(
            status_code=409,
            detail="กำลังแปลงเสียงอีกเวอร์ชันอยู่บน GTX 1060 กรุณารอให้เสร็จก่อนครับ",
        )

    voice_meta = read_voice_meta(config, vid)
    if not voice_meta or voice_meta.get("status") != "ready":
        try:
            await asyncio.to_thread(sync_voice_models_from_drive, config, False)
            voice_meta = read_voice_meta(config, vid)
        except Exception:
            pass
    if not voice_meta or voice_meta.get("status") != "ready":
        raise HTTPException(status_code=404, detail="ไม่พบโมเดลเสียงที่พร้อมใช้งาน")

    pre_df = await asyncio.to_thread(_get_existing_drive_files, req.song_id)
    vocals_src = _local_stem_path(req.canonical_key, req.audio_format, "vocals")
    if not vocals_src.exists():
        # Cross-PC support: if another PC separated this song and uploaded vocals to Google Drive,
        # pull vocals.<fmt> automatically onto this PC before running RVC conversion!
        fmt_map = (pre_df.get("formats") or {}).get(req.audio_format) or {}
        vocals_file_id = (
            (fmt_map.get("vocals") or {}).get("fileId")
            or (pre_df.get("vocals") or {}).get("fileId")
        )
        if vocals_file_id and config.gas_webapp_url and config.gas_shared_secret:
            try:
                await asyncio.to_thread(
                    download_song_stem_from_drive,
                    config,
                    str(vocals_file_id),
                    vocals_src,
                )
            except Exception as dl_exc:
                raise HTTPException(
                    status_code=502,
                    detail=f"ดึงไฟล์เสียงร้อง (vocals) จาก Google Drive ไม่สำเร็จ: {str(dl_exc)[:240]}",
                )
    if not vocals_src.exists():
        raise HTTPException(
            status_code=404,
            detail="ยังไม่มีไฟล์เสียงร้องแยกแทร็ก (vocals) ของเพลงนี้ในเครื่อง กรุณาแยก 4 แทร็กก่อนครับ",
        )

    version_num, cover_id = _compute_next_voice_cover_version(
        pre_df.get("voiceCovers") or {}, vid
    )
    created_at_iso = datetime.now(timezone.utc).isoformat()
    out_path = _local_voice_vocal_path(req.canonical_key, req.audio_format, cover_id)

    async def _upload_voice_cover_drive_bg(
        converted_path: Path,
        mime_type: str,
        voice_name: str,
    ) -> None:
        """Uploads converted vocals FLAC + mixed 320k MP3 to Google Drive without blocking playback."""
        if not (config.gas_webapp_url and config.gas_shared_secret):
            return
        file_id = ""
        local_only = False
        full_cover_drive: dict = {}

        try:
            folder_label = (
                f"{req.title} - {req.artist}".strip(" -") if req.artist else req.title
            )
            session_url = await asyncio.to_thread(
                init_resumable_session,
                config,
                req.canonical_key,
                f"vocals_voice_{cover_id}",
                converted_path,
                mime_type,
                folder_label,
            )
            up_meta = await asyncio.to_thread(
                upload_file_in_chunks, converted_path, session_url, mime_type
            )
            file_id = str(up_meta.get("fileId") or "")
        except Exception as drive_exc:
            local_only = True
            print(
                f"[WARN] Voice cover Drive upload failed (serving from local cache): {drive_exc}",
                file=sys.stderr,
                flush=True,
            )

        try:
            guitar_p = _local_stem_path(req.canonical_key, req.audio_format, "guitar")
            drums_p = _local_stem_path(req.canonical_key, req.audio_format, "drums")
            others_p = _local_stem_path(req.canonical_key, req.audio_format, "others")
            if guitar_p.exists() and drums_p.exists() and others_p.exists():
                safe_key = _safe_key(req.canonical_key)
                exports_dir = config.stems_cache_dir / safe_key / "exports"
                mp3_file = exports_dir / f"{safe_key}_{cover_id}_cover.mp3"
                await asyncio.to_thread(
                    mix_full_cover_sync,
                    converted_path,
                    guitar_p,
                    drums_p,
                    others_p,
                    mp3_file,
                    "mp3",
                )
                version_tag = f"v{version_num}, pitch {int(req.pitch_shift):+d}"
                full_cover_drive = await asyncio.to_thread(
                    upload_voice_cover_to_drive,
                    config,
                    vid,
                    voice_name,
                    mp3_file,
                    req.title or req.canonical_key,
                    req.artist or "",
                    version_tag,
                )
        except Exception as cover_exc:
            print(
                f"[WARN] Full MP3 cover upload to _VoiceCovers skipped: {cover_exc}",
                file=sys.stderr,
                flush=True,
            )

        try:
            existing_df = await asyncio.to_thread(_get_existing_drive_files, req.song_id)
            voice_covers = dict(existing_df.get("voiceCovers") or {})
            # Do not resurrect this cover if the user deleted it while Drive upload was running
            if cover_id not in voice_covers:
                return
            cur_entry = dict(voice_covers.get(cover_id) or {})
            cur_entry.update(
                {
                    "coverId": cover_id,
                    "version": version_num,
                    "voiceId": vid,
                    "voiceName": voice_name,
                    "pitchShift": int(req.pitch_shift),
                    "indexRate": float(req.index_rate),
                    "addStudioReverb": bool(req.add_studio_reverb),
                    "separateBackingVocals": bool(req.separate_backing_vocals),
                    "matchLoudness": bool(req.match_loudness),
                    "createdAt": cur_entry.get("createdAt") or created_at_iso,
                    "fileId": file_id or cur_entry.get("fileId", ""),
                    "name": converted_path.name,
                    "bytes": converted_path.stat().st_size,
                    "mimeType": mime_type,
                    "localCached": True,
                    "localOnly": local_only,
                    "audioFormat": req.audio_format,
                }
            )
            if full_cover_drive:
                cur_entry.update(
                    {
                        "fullCoverFileId": full_cover_drive.get("fileId", ""),
                        "fullCoverUrl": full_cover_drive.get("fileUrl", ""),
                        "fullCoverName": full_cover_drive.get("name", ""),
                        "fullCoverFolderUrl": full_cover_drive.get("folderUrl", ""),
                    }
                )
            voice_covers[cover_id] = cur_entry
            await asyncio.to_thread(
                _update_supabase_song,
                req.song_id,
                {"drive_files": {**existing_df, "voiceCovers": voice_covers}},
            )
        except Exception as supa_exc:
            print(f"[WARN] Supabase update after background Drive upload failed: {supa_exc}", file=sys.stderr, flush=True)

    # Set active conversion state synchronously BEFORE returning 202 so immediate GET /voices
    # polling on Vercel never races with the background task startup!
    voice_jobs_state["converting_song_id"] = req.song_id
    voice_jobs_state["converting_voice_id"] = cover_id
    voice_jobs_state["converting_stage"] = f"อยู่ในคิวรอการ์ดจอ GTX 1060 (v{version_num})..."
    voice_jobs_state["last_error"] = None

    async def _run_convert_bg() -> None:
        converted_ok = False
        mime_type = FORMAT_SPEC[req.audio_format]["mime"]
        voice_name = str(voice_meta.get("name") or vid)

        def _on_progress(stage_msg: str) -> None:
            voice_jobs_state["converting_stage"] = f"[v{version_num}] {stage_msg}"

        async with lane1_lock:
            try:
                lead_split_dir = config.stems_cache_dir / _safe_key(req.canonical_key) / "lead_split"
                await asyncio.to_thread(
                    convert_song_vocals_sync,
                    config,
                    vocals_src,
                    out_path,
                    vid,
                    req.audio_format,
                    req.pitch_shift,
                    req.index_rate,
                    req.protect,
                    req.volume_envelope,
                    req.add_studio_reverb,
                    _on_progress,
                    req.separate_backing_vocals,
                    req.match_loudness,
                    0.92,
                    lead_split_dir,
                )

                # Unlock Host playback immediately using local cache (Drive upload runs async below)
                existing_df = await asyncio.to_thread(_get_existing_drive_files, req.song_id)
                voice_covers = dict(existing_df.get("voiceCovers") or {})
                voice_covers[cover_id] = {
                    "coverId": cover_id,
                    "version": version_num,
                    "voiceId": vid,
                    "voiceName": voice_name,
                    "pitchShift": int(req.pitch_shift),
                    "indexRate": float(req.index_rate),
                    "addStudioReverb": bool(req.add_studio_reverb),
                    "separateBackingVocals": bool(req.separate_backing_vocals),
                    "matchLoudness": bool(req.match_loudness),
                    "createdAt": created_at_iso,
                    "fileId": "",
                    "name": out_path.name,
                    "bytes": out_path.stat().st_size,
                    "mimeType": mime_type,
                    "localCached": True,
                    "localOnly": False,
                    "audioFormat": req.audio_format,
                }
                await asyncio.to_thread(
                    _update_supabase_song,
                    req.song_id,
                    {"drive_files": {**existing_df, "voiceCovers": voice_covers}},
                )
                converted_ok = True
            except Exception as exc:
                voice_jobs_state["last_error"] = str(exc)[:400]
                traceback.print_exc(file=sys.stderr)
            finally:
                voice_jobs_state["converting_song_id"] = None
                voice_jobs_state["converting_voice_id"] = None
                voice_jobs_state["converting_stage"] = None

        if converted_ok:
            asyncio.create_task(_upload_voice_cover_drive_bg(out_path, mime_type, voice_name))

    asyncio.create_task(_run_convert_bg())
    return {
        "ok": True,
        "accepted": True,
        "song_id": req.song_id,
        "voice_id": vid,
        "cover_id": cover_id,
        "version": version_num,
        "voice_name": voice_meta.get("name", vid),
    }


@app.delete(
    "/voices/covers/{canonical_key}/{audio_format}/{cover_id}",
    dependencies=[Depends(_verify_token)],
)
def delete_cached_voice_cover(
    canonical_key: str, audio_format: AudioFormat, cover_id: str
) -> dict:
    try:
        stem_path = _local_voice_vocal_path(canonical_key, audio_format, cover_id)
        cid = validate_cover_id(cover_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    safe_key = _safe_key(canonical_key)
    exports_dir = config.stems_cache_dir / safe_key / "exports"
    candidates = [
        stem_path,
        exports_dir / f"{safe_key}_{cid}_cover.mp3",
        exports_dir / f"{safe_key}_{cid}_cover.flac",
    ]
    deleted_local: list[str] = []
    for p in candidates:
        if p.exists():
            try:
                p.unlink()
                deleted_local.append(p.name)
            except OSError:
                pass
    return {"ok": True, "cover_id": cid, "deletedLocal": deleted_local}


@app.get(
    "/stems/{canonical_key}/{audio_format}/voice/{voice_id}",
    dependencies=[Depends(_verify_token)],
)
def serve_cached_voice_stem(
    canonical_key: str, audio_format: AudioFormat, voice_id: str
) -> FileResponse:
    try:
        path = _local_voice_vocal_path(canonical_key, audio_format, voice_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if not path.exists():
        raise HTTPException(status_code=404, detail="Converted AI voice stem not found")
    mime = FORMAT_SPEC[audio_format]["mime"]
    return FileResponse(path=path, media_type=mime, filename=path.name)


@app.get(
    "/voices/export-full/{canonical_key}/{audio_format}/{voice_id}",
    dependencies=[Depends(_verify_token)],
)
async def export_full_voice_cover(
    canonical_key: str,
    audio_format: AudioFormat,
    voice_id: str,
    out_format: Literal["mp3", "flac"] = "mp3",
) -> FileResponse:
    try:
        vocals_voice = _local_voice_vocal_path(canonical_key, audio_format, voice_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    guitar = _local_stem_path(canonical_key, audio_format, "guitar")
    drums = _local_stem_path(canonical_key, audio_format, "drums")
    others = _local_stem_path(canonical_key, audio_format, "others")

    for label, p in (("vocals_voice", vocals_voice), ("guitar", guitar), ("drums", drums), ("others", others)):
        if not p.exists():
            raise HTTPException(status_code=404, detail=f"Missing stem for full export: {label}")

    safe_key = _safe_key(canonical_key)
    cid = validate_cover_id(voice_id)
    exports_dir = config.stems_cache_dir / safe_key / "exports"
    out_file = exports_dir / f"{safe_key}_{cid}_cover.{out_format}"

    # Rebuild if missing or older than the converted vocals track
    if not out_file.exists() or out_file.stat().st_mtime < vocals_voice.stat().st_mtime:
        await asyncio.to_thread(
            mix_full_cover_sync, vocals_voice, guitar, drums, others, out_file, out_format
        )

    mime = "audio/flac" if out_format == "flac" else "audio/mpeg"
    return FileResponse(path=out_file, media_type=mime, filename=out_file.name)


@app.post("/process", status_code=202, dependencies=[Depends(_verify_token)])
async def process_song(req: ProcessRequest) -> dict:
    if state["current_song_id"] == req.song_id or req.song_id in queued_song_ids:
        return {
            "ok": True,
            "accepted": True,
            "alreadyQueued": True,
            "song_id": req.song_id,
        }

    if req.reject_if_busy and (
        lane1_lock.locked()
        or state["busy_lane1"]
        or state["busy_lane2"]
        or bool(voice_jobs_state["training_voice_id"])
        or bool(voice_jobs_state["converting_song_id"])
    ):
        raise HTTPException(status_code=409, detail="Worker is currently busy")

    fmt: AudioFormat = req.audio_format or config.default_audio_format
    claimed, owner = await asyncio.to_thread(
        _try_claim_specific_job, req.song_id, req.lane, fmt, req.replace_existing
    )
    if not claimed:
        return {
            "ok": True,
            "accepted": False,
            "alreadyQueued": True,
            "alreadyClaimedBy": owner,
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
