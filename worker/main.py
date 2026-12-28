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
from starlette.background import BackgroundTask

from audio_fetcher import fetch_audio_from_youtube, prepare_uploaded_audio
from config import AudioFormat, WorkerConfig, load_config
from drive_uploader import (
    download_song_stem_from_drive,
    find_existing_stems_on_drive,
    init_resumable_session,
    sync_voice_models_from_drive,
    upload_file_in_chunks,
    upload_stems_to_drive,
    upload_subtitles_to_drive,
    upload_voice_cover_to_drive,
)
from lyrics_engine import (
    build_synced_lyrics_with_meta,
    format_synced_lyrics_to_lrc,
)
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
from stem_separator import (
    FORMAT_SPEC,
    release_gpu_memory,
    separate_stems_with_backing,
    separate_to_four_stems,
)

SAFE_KEY_RE = re.compile(r"^[a-zA-Z0-9._-]{1,100}$")
VALID_STEMS = ("vocals", "guitar", "drums", "others")
OPTIONAL_STEMS = ("backing_vocals",)
ALL_VALID_STEMS = VALID_STEMS + OPTIONAL_STEMS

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
    mode: Literal["auto", "studio", "concert", "whisper"] = "concert"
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


def _get_song_row(song_id: str) -> dict | None:
    if not config.supabase_url or not config.supabase_service_key:
        return None
    url = (
        f"{config.supabase_url}/rest/v1/songs_cache"
        f"?id=eq.{song_id}&select=id,canonical_key,status,audio_format,drive_files"
    )
    try:
        res = requests.get(url, headers=_supabase_headers(), timeout=10)
        if res.status_code == 200:
            rows = res.json()
            if isinstance(rows, list) and rows and isinstance(rows[0], dict):
                return rows[0]
    except Exception:
        pass
    return None


def _get_song_drive_files_by_canonical_key(canonical_key: str) -> dict:
    if not config.supabase_url or not config.supabase_service_key:
        return {}
    safe_key = re.sub(r"[^a-zA-Z0-9._-]", "_", str(canonical_key or "").strip())[:100]
    if not safe_key:
        return {}
    url = (
        f"{config.supabase_url}/rest/v1/songs_cache"
        f"?canonical_key=eq.{safe_key}&select=drive_files"
    )
    try:
        res = requests.get(url, headers=_supabase_headers(), timeout=10)
        if res.status_code == 200:
            rows = res.json()
            if isinstance(rows, list) and rows and isinstance(rows[0].get("drive_files"), dict):
                return rows[0]["drive_files"]
    except Exception:
        pass
    return {}


def _has_all_drive_stem_ids(stem_map: object) -> bool:
    if not isinstance(stem_map, dict):
        return False
    for stem_name in VALID_STEMS:
        entry = stem_map.get(stem_name)
        if not isinstance(entry, dict):
            return False
        if entry.get("localOnly"):
            return False
        fid = str(entry.get("fileId") or "").strip()
        if not fid:
            return False
    return True


def _get_drive_stem_file_id(drive_files: dict, audio_format: AudioFormat, stem: str) -> str:
    if not isinstance(drive_files, dict):
        return ""
    fmt_map = (drive_files.get("formats") or {}).get(audio_format)
    if isinstance(fmt_map, dict):
        entry = fmt_map.get(stem)
        if isinstance(entry, dict) and not entry.get("localOnly"):
            fid = str(entry.get("fileId") or "").strip()
            if fid:
                return fid
    top_entry = drive_files.get(stem)
    if isinstance(top_entry, dict) and not top_entry.get("localOnly"):
        fid = str(top_entry.get("fileId") or "").strip()
        if fid:
            return fid
    return ""


def _prune_empty_dirs(start_dir: Path, stop_at: Path) -> None:
    try:
        stop_resolved = stop_at.resolve()
        cur = start_dir.resolve()
    except OSError:
        return
    while cur != stop_resolved and stop_resolved in cur.parents:
        try:
            if cur.exists() and cur.is_dir() and not any(cur.iterdir()):
                cur.rmdir()
            else:
                break
        except OSError:
            break
        cur = cur.parent


def _cleanup_local_base_stems(
    canonical_key: str,
    audio_format: AudioFormat,
    remove_subtitles: bool = False,
    cfg: WorkerConfig | None = None,
) -> tuple[int, int]:
    """Deletes ONLY the 4 base stem files for `(canonical_key, audio_format)` plus regenerable intermediates.

    Never deletes unsynced `vocals_voice_*` files sharing the same format directory.
    """
    active_cfg = cfg or config
    safe_key = re.sub(r"[^a-zA-Z0-9._-]", "_", str(canonical_key or "").strip())[:100]
    if not safe_key or audio_format not in FORMAT_SPEC:
        return 0, 0
    song_dir = active_cfg.stems_cache_dir / safe_key
    fmt_dir = song_dir / audio_format
    ext = FORMAT_SPEC[audio_format]["ext"]

    deleted_files = 0
    freed_bytes = 0

    if fmt_dir.exists():
        for stem_name in ALL_VALID_STEMS:
            p = fmt_dir / f"{stem_name}.{ext}"
            if p.exists() and p.is_file():
                try:
                    sz = p.stat().st_size
                    p.unlink()
                    deleted_files += 1
                    freed_bytes += sz
                except OSError:
                    pass
        _prune_empty_dirs(fmt_dir, active_cfg.stems_cache_dir)

    lead_dir = song_dir / "lead_split"
    if lead_dir.exists() and lead_dir.is_dir():
        try:
            for f in lead_dir.rglob("*"):
                if f.is_file():
                    freed_bytes += f.stat().st_size
                    deleted_files += 1
            shutil.rmtree(lead_dir, ignore_errors=True)
        except OSError:
            pass

    if remove_subtitles:
        for fname in ("lyrics_synced.json", "lyrics.lrc"):
            sp = song_dir / fname
            if sp.exists() and sp.is_file():
                try:
                    sz = sp.stat().st_size
                    sp.unlink()
                    deleted_files += 1
                    freed_bytes += sz
                except OSError:
                    pass

    _prune_empty_dirs(song_dir, active_cfg.stems_cache_dir)
    return deleted_files, freed_bytes


def _check_and_restore_already_separated_song(
    song_id: str,
    canonical_key: str,
    audio_format: AudioFormat,
    replace_existing: bool,
) -> dict | None:
    """Checks Supabase `songs_cache` first, then Google Drive directly, to skip redundant Demucs runs."""
    if replace_existing:
        return None

    row = _get_song_row(song_id) or {}
    existing_df = row.get("drive_files") if isinstance(row.get("drive_files"), dict) else {}
    fmt_map = (existing_df.get("formats") or {}).get(audio_format)
    if not _has_all_drive_stem_ids(fmt_map) and row.get("audio_format") == audio_format:
        fmt_map = existing_df

    # 1. Supabase `songs_cache` already has all 4 Drive fileIds for this format
    if _has_all_drive_stem_ids(fmt_map):
        if row.get("status") != "ready" or existing_df.get("driveUploadError"):
            cleaned_df = dict(existing_df)
            cleaned_df.pop("driveUploadError", None)
            if not config.keep_local_stem_cache:
                cleaned_df["localCached"] = False
            _update_supabase_song(
                song_id,
                {
                    "status": "ready",
                    "audio_format": audio_format,
                    "drive_files": cleaned_df,
                    "error_message": None,
                },
            )
            existing_df = cleaned_df
        _update_supabase_job(song_id, "done", None)
        if not config.keep_local_stem_cache:
            sub_meta = existing_df.get("subtitles") if isinstance(existing_df.get("subtitles"), dict) else {}
            _cleanup_local_base_stems(
                canonical_key,
                audio_format,
                remove_subtitles=bool(str(sub_meta.get("jsonFileId") or "").strip()),
            )
        return {"source": "supabase", "drive_files": existing_df}

    # 2. Direct Google Drive check (recovers even if Supabase metadata was cleared or reset)
    if config.gas_webapp_url and config.gas_shared_secret:
        try:
            found = find_existing_stems_on_drive(config, canonical_key, audio_format)
        except Exception as drive_chk_exc:
            print(
                f"[WARN] Direct Google Drive pre-check failed for {canonical_key}: {drive_chk_exc}",
                file=sys.stderr,
                flush=True,
            )
            found = None

        if found and _has_all_drive_stem_ids(found.get("stems")):
            uploaded = found["stems"]
            formats_map = dict(existing_df.get("formats") or {})
            formats_map[audio_format] = uploaded
            merged_df: dict = {
                **existing_df,
                **uploaded,
                "formats": formats_map,
                "localCached": bool(config.keep_local_stem_cache),
            }
            if "backing_vocals" in uploaded:
                merged_df["leadSplitDone"] = True
            merged_df.pop("driveUploadError", None)
            drive_sub = found.get("subtitles")
            if isinstance(drive_sub, dict) and (drive_sub.get("jsonFileId") or drive_sub.get("lrcFileId")):
                cur_sub = dict(existing_df.get("subtitles") or {})
                if not cur_sub.get("jsonFileId") and drive_sub.get("jsonFileId"):
                    cur_sub["jsonFileId"] = drive_sub["jsonFileId"]
                if not cur_sub.get("lrcFileId") and drive_sub.get("lrcFileId"):
                    cur_sub["lrcFileId"] = drive_sub["lrcFileId"]
                cur_sub.setdefault("updatedAt", datetime.now(timezone.utc).isoformat())
                merged_df["subtitles"] = cur_sub

            _update_supabase_song(
                song_id,
                {
                    "status": "ready",
                    "audio_format": audio_format,
                    "drive_files": merged_df,
                    "error_message": None,
                },
            )
            _update_supabase_job(song_id, "done", None)
            if not config.keep_local_stem_cache:
                sub_has_drive = bool(
                    isinstance(merged_df.get("subtitles"), dict)
                    and str(merged_df["subtitles"].get("jsonFileId") or "").strip()
                )
                _cleanup_local_base_stems(
                    canonical_key, audio_format, remove_subtitles=sub_has_drive
                )
            return {"source": "google_drive", "drive_files": merged_df}

    return None


def measure_local_stem_cache(cfg: WorkerConfig | None = None) -> dict:
    active_cfg = cfg or config
    root = active_cfg.stems_cache_dir
    total_bytes = 0
    folder_count = 0
    if root.exists():
        try:
            for child in root.iterdir():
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
        "keepLocalStemCache": bool(active_cfg.keep_local_stem_cache),
    }


def _active_canonical_keys_for_purge() -> set[str]:
    active_keys: set[str] = set()
    active_song_ids = {
        sid
        for sid in (state.get("current_song_id"), voice_jobs_state.get("converting_song_id"))
        if isinstance(sid, str) and sid.strip()
    }
    for sid in active_song_ids:
        row = _get_song_row(sid)
        if row and row.get("canonical_key"):
            active_keys.add(str(row["canonical_key"]).strip())
    return active_keys


def purge_drive_backed_local_stems(
    cfg: WorkerConfig | None = None,
    active_canonical_keys: set[str] | None = None,
) -> dict:
    """Safely purges local audio stem caches ONLY for songs/covers confirmed on Google Drive in Supabase."""
    active_cfg = cfg or config
    root = active_cfg.stems_cache_dir
    result = {
        "ok": True,
        "scannedFolders": 0,
        "purgedSongs": 0,
        "purgedFiles": 0,
        "freedBytes": 0,
        "freedMb": 0.0,
        "keptUnsynced": 0,
        "errors": [],
    }
    if not root.exists():
        return result
    if not active_cfg.supabase_url or not active_cfg.supabase_service_key:
        result["ok"] = False
        result["errors"].append("Supabase is not configured")
        return result

    skip_keys = set(active_canonical_keys or set())
    converting_cover_id = str(voice_jobs_state.get("converting_voice_id") or "").strip()

    try:
        headers = {
            "apikey": active_cfg.supabase_service_key,
            "Content-Type": "application/json",
            "User-Agent": "BandBoxKaraokeWorker/1.0",
        }
        if active_cfg.supabase_service_key.startswith("eyJ"):
            headers["Authorization"] = f"Bearer {active_cfg.supabase_service_key}"
        res = requests.get(
            f"{active_cfg.supabase_url}/rest/v1/songs_cache"
            "?select=id,canonical_key,status,audio_format,drive_files&limit=2000",
            headers=headers,
            timeout=20,
        )
        res.raise_for_status()
        rows = res.json()
        if not isinstance(rows, list):
            rows = []
    except Exception as exc:
        result["ok"] = False
        result["errors"].append(f"Supabase lookup failed: {str(exc)[:200]}")
        return result

    by_key: dict[str, dict] = {}
    for row in rows:
        if isinstance(row, dict) and row.get("canonical_key"):
            ck = re.sub(r"[^a-zA-Z0-9._-]", "_", str(row["canonical_key"]).strip())[:100]
            if ck:
                by_key[ck] = row

    voice_file_re = re.compile(r"^vocals_voice_([a-z0-9_-]+)\.(flac|opus|wav)$", re.IGNORECASE)

    for song_dir in sorted(root.iterdir(), key=lambda p: p.name):
        if not song_dir.is_dir():
            continue
        result["scannedFolders"] += 1
        safe_key = song_dir.name
        if safe_key in skip_keys:
            result["keptUnsynced"] += 1
            continue

        row = by_key.get(safe_key)
        if not row or row.get("status") != "ready":
            result["keptUnsynced"] += 1
            continue

        df = row.get("drive_files") if isinstance(row.get("drive_files"), dict) else {}
        formats_dict = df.get("formats") if isinstance(df.get("formats"), dict) else {}
        voice_covers = df.get("voiceCovers") if isinstance(df.get("voiceCovers"), dict) else {}

        song_deleted_files = 0
        song_freed_bytes = 0
        any_base_stem_kept_local = False
        purged_cover_ids: set[str] = set()

        for fmt in ("flac", "opus", "wav"):
            fmt_dir = song_dir / fmt
            if not fmt_dir.exists() or not fmt_dir.is_dir():
                continue
            ext = FORMAT_SPEC[fmt]["ext"]
            fmt_map = formats_dict.get(fmt)
            if not _has_all_drive_stem_ids(fmt_map) and row.get("audio_format") == fmt:
                fmt_map = df
            can_purge_base = _has_all_drive_stem_ids(fmt_map)

            for stem_name in ALL_VALID_STEMS:
                p = fmt_dir / f"{stem_name}.{ext}"
                if p.exists() and p.is_file():
                    if can_purge_base:
                        try:
                            sz = p.stat().st_size
                            p.unlink()
                            song_deleted_files += 1
                            song_freed_bytes += sz
                        except OSError as exc:
                            result["errors"].append(f"{safe_key}/{fmt}/{p.name}: {exc}")
                    else:
                        any_base_stem_kept_local = True

            for f in list(fmt_dir.iterdir()):
                if not f.is_file():
                    continue
                m = voice_file_re.match(f.name)
                if not m:
                    continue
                cid = m.group(1)
                if cid == converting_cover_id:
                    continue
                cov_entry = voice_covers.get(cid) if isinstance(voice_covers, dict) else None
                can_purge_cover = False
                if isinstance(cov_entry, dict):
                    if str(cov_entry.get("fileId") or "").strip() and not cov_entry.get("localOnly"):
                        can_purge_cover = True
                elif cov_entry is None:
                    # Orphaned cover file whose entry was deleted from Supabase voiceCovers
                    can_purge_cover = True

                if can_purge_cover:
                    try:
                        sz = f.stat().st_size
                        f.unlink()
                        song_deleted_files += 1
                        song_freed_bytes += sz
                        if isinstance(cov_entry, dict):
                            purged_cover_ids.add(cid)
                    except OSError as exc:
                        result["errors"].append(f"{safe_key}/{fmt}/{f.name}: {exc}")

            _prune_empty_dirs(fmt_dir, root)

        # Regenerable intermediates (`exports/` and `lead_split/`) for synced ready songs
        if not any_base_stem_kept_local:
            for sub_name in ("exports", "lead_split"):
                sub_dir = song_dir / sub_name
                if sub_dir.exists() and sub_dir.is_dir():
                    try:
                        for f in sub_dir.rglob("*"):
                            if f.is_file():
                                song_freed_bytes += f.stat().st_size
                                song_deleted_files += 1
                        shutil.rmtree(sub_dir, ignore_errors=True)
                    except OSError as exc:
                        result["errors"].append(f"{safe_key}/{sub_name}: {exc}")

            sub_meta = df.get("subtitles") if isinstance(df.get("subtitles"), dict) else {}
            if str(sub_meta.get("jsonFileId") or "").strip():
                for fname in ("lyrics_synced.json", "lyrics.lrc"):
                    sp = song_dir / fname
                    if sp.exists() and sp.is_file():
                        try:
                            sz = sp.stat().st_size
                            sp.unlink()
                            song_deleted_files += 1
                            song_freed_bytes += sz
                        except OSError:
                            pass

        _prune_empty_dirs(song_dir, root)

        if any_base_stem_kept_local:
            result["keptUnsynced"] += 1

        if song_deleted_files > 0:
            result["purgedSongs"] += 1
            result["purgedFiles"] += song_deleted_files
            result["freedBytes"] += song_freed_bytes

            # Update Supabase `localCached: False` cleanly when Drive-backed local files were removed
            needs_df_patch = False
            new_df = dict(df)
            if not any_base_stem_kept_local and new_df.get("localCached") is True:
                new_df["localCached"] = False
                needs_df_patch = True
            if purged_cover_ids and isinstance(new_df.get("voiceCovers"), dict):
                new_vc = dict(new_df["voiceCovers"])
                for cid in purged_cover_ids:
                    if isinstance(new_vc.get(cid), dict) and new_vc[cid].get("localCached") is True:
                        new_vc[cid] = {**new_vc[cid], "localCached": False}
                        needs_df_patch = True
                new_df["voiceCovers"] = new_vc
            if needs_df_patch and row.get("id"):
                try:
                    patch_headers = {**headers, "Prefer": "return=minimal"}
                    requests.patch(
                        f"{active_cfg.supabase_url}/rest/v1/songs_cache?id=eq.{row['id']}",
                        headers=patch_headers,
                        json={"drive_files": new_df},
                        timeout=15,
                    )
                except Exception as patch_exc:
                    result["errors"].append(f"Supabase patch {safe_key}: {str(patch_exc)[:120]}")

    result["freedMb"] = round(result["freedBytes"] / (1024 * 1024), 1)
    return result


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


def _serialize_banter_spans(spans: list[tuple[float, float]]) -> list[list[float]]:
    out: list[list[float]] = []
    for raw_st, raw_en in sorted(spans or [], key=lambda x: float(x[0])):
        try:
            st = max(0.0, float(raw_st))
            en = max(st, float(raw_en))
        except (TypeError, ValueError):
            continue
        if en - st < 0.25:
            continue
        out.append([round(st, 3), round(en, 3)])
    return out


def _parse_banter_spans(raw: object) -> list[tuple[float, float]]:
    if not isinstance(raw, list):
        return []
    out: list[tuple[float, float]] = []
    for item in raw:
        if not isinstance(item, (list, tuple)) or len(item) < 2:
            continue
        try:
            st = max(0.0, float(item[0]))
            en = max(st, float(item[1]))
        except (TypeError, ValueError):
            continue
        if en - st >= 0.25:
            out.append((st, en))
    return out


def _safe_key(val: str) -> str:
    cleaned = val.strip()
    if not SAFE_KEY_RE.match(cleaned) or ".." in cleaned:
        raise HTTPException(status_code=400, detail="Invalid canonical_key")
    return cleaned


def _local_stem_path(canonical_key: str, audio_format: AudioFormat, stem: str) -> Path:
    safe_key = _safe_key(canonical_key)
    if audio_format not in FORMAT_SPEC:
        raise HTTPException(status_code=400, detail="Invalid audio_format")
    if stem not in ALL_VALID_STEMS:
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
        if stem_name not in ALL_VALID_STEMS or not src_path.exists():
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
        stems, lead_wav, backing_wav, lead_split_done = separate_stems_with_backing(
            audio_path,
            job_dir,
            config,
            audio_format=audio_format,
            split_backing_vocals=True,
        )

        yt_id = canonical_key[3:] if canonical_key.startswith("yt_") else None
        inst_paths = [
            str(stems[s]) for s in ("guitar", "drums", "others") if s in stems
        ]
        banter_spans: list[tuple[float, float]] = []
        try:
            lyrics_synced, lyrics_source, alignment_mode = build_synced_lyrics_with_meta(
                title,
                artist,
                str(lead_wav),
                config,
                youtube_id=yt_id,
                actual_duration_sec=duration_sec,
                inst_paths=inst_paths,
                mode="auto",
                lead_vocals_path=str(lead_wav) if lead_split_done else _local_lead_vocal_path(canonical_key),
                banter_spans_out=banter_spans,
            )
        except Exception as lyrics_exc:
            print(
                f"[WARN] Lyrics alignment failed for {canonical_key} (continuing with separated audio): {lyrics_exc}",
                file=sys.stderr,
                flush=True,
            )
            lyrics_synced, lyrics_source, alignment_mode = [], "none", "studio"

        serialized_banter_spans = _serialize_banter_spans(banter_spans)
        if serialized_banter_spans:
            print(
                f"[banter-detect] Recorded {len(serialized_banter_spans)} MC stage banter span(s) for RVC clone muting on {canonical_key} (original vocals kept intact)",
                flush=True,
            )

        folder_label = f"{title} - {artist}".strip(" -") if artist else title
        subtitles_meta: dict | None = None
        if lyrics_synced:
            try:
                job_json_sub = job_dir / "lyrics_synced.json"
                job_lrc_sub = job_dir / "lyrics.lrc"
                job_json_sub.write_text(
                    json.dumps(lyrics_synced, ensure_ascii=False), encoding="utf-8"
                )
                job_lrc_sub.write_text(
                    format_synced_lyrics_to_lrc(lyrics_synced), encoding="utf-8"
                )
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
                            lrc_path=job_lrc_sub,
                            json_path=job_json_sub,
                            song_folder_label=folder_label,
                        )
                        subtitles_meta.update(drive_sub)
                    except Exception as sub_drive_exc:
                        print(
                            f"[WARN] Subtitles Drive upload failed for {canonical_key}: {sub_drive_exc}",
                            file=sys.stderr,
                            flush=True,
                        )
                if config.keep_local_stem_cache or not str(subtitles_meta.get("jsonFileId") or "").strip():
                    _persist_local_subtitles(canonical_key, lyrics_synced)
            except Exception as sub_local_exc:
                print(
                    f"[WARN] Subtitles save failed for {canonical_key}: {sub_local_exc}",
                    file=sys.stderr,
                    flush=True,
                )

        drive_upload_error: str | None = None
        uploaded: dict = {}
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

        all_uploaded_to_drive = (drive_upload_error is None) and _has_all_drive_stem_ids(uploaded)
        if not all_uploaded_to_drive or config.keep_local_stem_cache:
            local_stems = _persist_local_stems(canonical_key, audio_format, stems)
            local_cached = True
            if not all_uploaded_to_drive:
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
        else:
            local_cached = False

        # Preserve previously generated formats, voiceCovers, and manual lyricsOffsetMs
        existing_drive_files = _get_existing_drive_files(song_id)
        formats_map = dict(existing_drive_files.get("formats") or {})
        formats_map[audio_format] = uploaded
        drive_files: dict = {
            **existing_drive_files,
            **uploaded,
            "formats": formats_map,
            "localCached": local_cached,
            "leadSplitDone": bool(lead_split_done),
            "banterSpans": serialized_banter_spans,
        }
        drive_files.pop("banterMutedCount", None)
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
        try:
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
        except Exception:
            if not local_cached:
                try:
                    _persist_local_stems(canonical_key, audio_format, stems)
                except Exception:
                    pass
            raise

        if all_uploaded_to_drive and not config.keep_local_stem_cache:
            sub_uploaded = bool(
                subtitles_meta and str(subtitles_meta.get("jsonFileId") or "").strip()
            )
            _cleanup_local_base_stems(
                canonical_key, audio_format, remove_subtitles=sub_uploaded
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
            state["current_task_label"] = f"กำลังแยก 5 แทร็ก: {req.title or req.canonical_key}"
            work_dir = config.temp_dir / f"fetch_{uuid.uuid4().hex[:8]}"
            try:
                already = await asyncio.to_thread(
                    _check_and_restore_already_separated_song,
                    req.song_id,
                    req.canonical_key,
                    fmt,
                    req.replace_existing,
                )
                if already:
                    print(
                        f"[cache-hit] Song {req.canonical_key} ({fmt}) already separated on {already['source']} — skipped Demucs",
                        flush=True,
                    )
                else:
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
                    state["current_task_label"] = f"กำลังแยก 5 แทร็ก: {job.get('title') or job.get('canonical_key') or ''}"
                    work_dir = config.temp_dir / f"fetch_{uuid.uuid4().hex[:8]}"
                    try:
                        fmt: AudioFormat = job.get("audio_format") or config.default_audio_format
                        replace_flag = bool(job.get("replace_existing", False))
                        already = await asyncio.to_thread(
                            _check_and_restore_already_separated_song,
                            job["song_id"],
                            job["canonical_key"],
                            fmt,
                            replace_flag,
                        )
                        if already:
                            print(
                                f"[cache-hit] Song {job['canonical_key']} ({fmt}) already separated on {already['source']} — skipped Demucs",
                                flush=True,
                            )
                        else:
                            fetched = await asyncio.to_thread(
                                fetch_audio_from_youtube,
                                job["source_url"],
                                work_dir,
                                job.get("title", ""),
                                job.get("artist", ""),
                            )
                            await asyncio.to_thread(
                                _run_pipeline_sync,
                                job["song_id"],
                                job["canonical_key"],
                                fetched.audio_path,
                                fetched.title,
                                fetched.artist,
                                fetched.duration_sec,
                                fmt,
                                replace_flag,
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


def _trigger_bg_drive_cache_purge() -> None:
    """Reclaims local stem disk space on startup for songs already confirmed uploaded to Google Drive."""
    if config.keep_local_stem_cache:
        return
    if not config.supabase_url or not config.supabase_service_key:
        return

    def _run() -> None:
        time.sleep(5.0)
        try:
            active_keys = _active_canonical_keys_for_purge()
            res = purge_drive_backed_local_stems(config, active_canonical_keys=active_keys)
            if res.get("purgedFiles", 0) > 0:
                print(
                    f"[cache-purge] Reclaimed {res['freedMb']} MB ({res['purgedSongs']} song(s), {res['purgedFiles']} file(s)) already backed up on Google Drive",
                    flush=True,
                )
        except Exception as exc:
            print(f"[WARN] Startup Drive-backed cache purge skipped: {exc}", file=sys.stderr, flush=True)

    threading.Thread(target=_run, daemon=True).start()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    recover_interrupted_trainings(config)
    _trigger_bg_drive_voice_pull(force=False)
    _trigger_bg_drive_cache_purge()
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


@app.get("/cache/stats")
def cache_stats() -> dict:
    return {"ok": True, **measure_local_stem_cache(config)}


@app.post("/cache/purge-synced", dependencies=[Depends(_verify_token)])
async def purge_synced_cache() -> dict:
    active_keys = await asyncio.to_thread(_active_canonical_keys_for_purge)
    res = await asyncio.to_thread(purge_drive_backed_local_stems, config, active_keys)
    stats = await asyncio.to_thread(measure_local_stem_cache, config)
    return {**res, "localCache": stats}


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
    """Re-aligns synced lyrics directly to stem waveforms (auto-pulls from Google Drive if purged locally)."""
    vocals_path = _local_stem_path(req.canonical_key, req.audio_format, "vocals")
    inst_paths: list[str] = []
    realign_tmp_dir: Path | None = None
    existing_df = await asyncio.to_thread(_get_existing_drive_files, req.song_id)

    try:
        if vocals_path.exists():
            for s in ("guitar", "drums", "others"):
                p = _local_stem_path(req.canonical_key, req.audio_format, s)
                if p.exists():
                    inst_paths.append(str(p))
        else:
            vocals_fid = _get_drive_stem_file_id(existing_df, req.audio_format, "vocals")
            if not vocals_fid and config.gas_webapp_url and config.gas_shared_secret:
                found = await asyncio.to_thread(
                    find_existing_stems_on_drive, config, req.canonical_key, req.audio_format
                )
                if found and isinstance(found.get("stems"), dict):
                    existing_df = {
                        **existing_df,
                        **found["stems"],
                        "formats": {**(existing_df.get("formats") or {}), req.audio_format: found["stems"]},
                    }
                    vocals_fid = _get_drive_stem_file_id(existing_df, req.audio_format, "vocals")

            if not vocals_fid or not (config.gas_webapp_url and config.gas_shared_secret):
                raise HTTPException(
                    status_code=404,
                    detail="ไม่พบไฟล์เสียงร้อง (vocals) ทั้งในเครื่องและบน Google Drive สำหรับสั่ง AI ซิงค์ซับ",
                )

            realign_tmp_dir = config.temp_dir / f"realign_{uuid.uuid4().hex[:8]}"
            realign_tmp_dir.mkdir(parents=True, exist_ok=True)
            ext = FORMAT_SPEC[req.audio_format]["ext"]
            tmp_vocals = realign_tmp_dir / f"vocals.{ext}"
            try:
                await asyncio.to_thread(
                    download_song_stem_from_drive, config, vocals_fid, tmp_vocals
                )
            except Exception as dl_exc:
                raise HTTPException(
                    status_code=502,
                    detail=f"ดึงไฟล์เสียงร้อง (vocals) จาก Google Drive ไม่สำเร็จ: {str(dl_exc)[:240]}",
                )
            vocals_path = tmp_vocals

            for s in ("guitar", "drums", "others"):
                local_p = _local_stem_path(req.canonical_key, req.audio_format, s)
                if local_p.exists():
                    inst_paths.append(str(local_p))
                    continue
                sfid = _get_drive_stem_file_id(existing_df, req.audio_format, s)
                if sfid:
                    tmp_s = realign_tmp_dir / f"{s}.{ext}"
                    try:
                        await asyncio.to_thread(
                            download_song_stem_from_drive, config, sfid, tmp_s
                        )
                        inst_paths.append(str(tmp_s))
                    except Exception:
                        pass

        yt_id = req.youtube_id or (
            req.canonical_key[3:] if req.canonical_key.startswith("yt_") else None
        )
        lead_split_done = bool(
            existing_df.get("leadSplitDone")
            or _get_drive_stem_file_id(existing_df, req.audio_format, "backing_vocals")
        )
        banter_spans: list[tuple[float, float]] = []

        def _run_realign() -> tuple[list[dict], str, str]:
            return build_synced_lyrics_with_meta(
                req.title,
                req.artist,
                str(vocals_path),
                config,
                youtube_id=yt_id,
                inst_paths=inst_paths,
                mode=req.mode,
                lead_vocals_path=str(vocals_path) if lead_split_done else _local_lead_vocal_path(req.canonical_key),
                custom_lyrics=req.custom_lyrics,
                banter_spans_out=banter_spans,
            )

        async with lane1_lock:
            task_verb = (
                "กำลัง AI ถอดเนื้อเพลงจากเสียงร้อง"
                if req.mode == "whisper"
                else "กำลัง AI ซิงค์เนื้อร้องตามคลื่นเสียง"
            )
            state["current_task_label"] = f"{task_verb}: {req.title or req.canonical_key}"
            try:
                lyrics_synced, lyrics_source, alignment_mode = await asyncio.to_thread(_run_realign)
            finally:
                state["current_task_label"] = None

        subtitles_meta: dict | None = None
        if lyrics_synced:
            if realign_tmp_dir is None:
                realign_tmp_dir = config.temp_dir / f"realign_{uuid.uuid4().hex[:8]}"
                realign_tmp_dir.mkdir(parents=True, exist_ok=True)
            tmp_json_sub = realign_tmp_dir / "lyrics_synced.json"
            tmp_lrc_sub = realign_tmp_dir / "lyrics.lrc"
            tmp_json_sub.write_text(
                json.dumps(lyrics_synced, ensure_ascii=False), encoding="utf-8"
            )
            tmp_lrc_sub.write_text(
                format_synced_lyrics_to_lrc(lyrics_synced), encoding="utf-8"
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
                        tmp_lrc_sub,
                        tmp_json_sub,
                        folder_label,
                    )
                    subtitles_meta.update(drive_sub)
                except Exception as sub_exc:
                    print(
                        f"[WARN] Subtitles Drive upload failed during realign: {sub_exc}",
                        file=sys.stderr,
                        flush=True,
                    )
            if config.keep_local_stem_cache or not str(subtitles_meta.get("jsonFileId") or "").strip():
                await asyncio.to_thread(_persist_local_subtitles, req.canonical_key, lyrics_synced)

        latest_df = await asyncio.to_thread(_get_existing_drive_files, req.song_id) or existing_df
        updated_df = {**latest_df, "lyricsOffsetMs": 0}
        if subtitles_meta is not None:
            updated_df["subtitles"] = subtitles_meta
        if banter_spans or (req.mode in ("concert", "whisper") and not (req.custom_lyrics or "").strip()):
            updated_df["banterSpans"] = _serialize_banter_spans(banter_spans)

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
            "alignment_mode": alignment_mode,
            "banter_removed": len(banter_spans),
            "subtitles": subtitles_meta,
            "lyrics_synced": lyrics_synced,
            "first_line": lyrics_synced[0] if lyrics_synced else None,
        }
    finally:
        if realign_tmp_dir is not None:
            shutil.rmtree(realign_tmp_dir, ignore_errors=True)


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
    for opt_stem in OPTIONAL_STEMS:
        opt_p = _local_stem_path(req.canonical_key, req.audio_format, opt_stem)
        if opt_p.exists():
            local_stems[opt_stem] = opt_p

    folder_label = f"{req.title} - {req.artist}".strip(" -") if req.artist else req.title
    uploaded = await asyncio.to_thread(
        upload_stems_to_drive,
        config,
        req.canonical_key,
        local_stems,
        req.audio_format,
        folder_label,
    )

    all_uploaded = _has_all_drive_stem_ids(uploaded)
    keep_local = bool(config.keep_local_stem_cache or not all_uploaded)

    existing_drive_files = await asyncio.to_thread(_get_existing_drive_files, req.song_id)
    formats_map = dict(existing_drive_files.get("formats") or {})
    formats_map[req.audio_format] = uploaded
    drive_files: dict = {
        **existing_drive_files,
        **uploaded,
        "formats": formats_map,
        "localCached": keep_local,
    }
    drive_files.pop("driveUploadError", None)

    await asyncio.to_thread(
        _update_supabase_song,
        req.song_id,
        {"drive_files": drive_files, "error_message": None, "status": "ready"},
    )
    if all_uploaded and not config.keep_local_stem_cache:
        sub_meta = drive_files.get("subtitles") if isinstance(drive_files.get("subtitles"), dict) else {}
        await asyncio.to_thread(
            _cleanup_local_base_stems,
            req.canonical_key,
            req.audio_format,
            bool(str(sub_meta.get("jsonFileId") or "").strip()),
        )
    await asyncio.to_thread(_update_supabase_job, req.song_id, "done", None)

    return {
        "ok": True,
        "song_id": req.song_id,
        "audio_format": req.audio_format,
        "uploaded": uploaded,
        "localPurged": bool(all_uploaded and not config.keep_local_stem_cache),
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
            detail="กำลังเทรนโมเดลเสียงอยู่ กรุณารอให้เสร็จก่อนครับ",
        )
    if voice_jobs_state["converting_song_id"]:
        raise HTTPException(
            status_code=409,
            detail="กำลังสร้างเสียงโคลนอีกเวอร์ชันอยู่ กรุณารอให้เสร็จก่อนครับ",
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
    convert_tmp_dir: Path | None = None
    if not vocals_src.exists():
        # Pull vocals.<fmt> temporarily from Google Drive (cleaned up right after RVC conversion!)
        vocals_file_id = _get_drive_stem_file_id(pre_df, req.audio_format, "vocals")
        if vocals_file_id and config.gas_webapp_url and config.gas_shared_secret:
            convert_tmp_dir = config.temp_dir / f"rvc_src_{uuid.uuid4().hex[:8]}"
            convert_tmp_dir.mkdir(parents=True, exist_ok=True)
            ext = FORMAT_SPEC[req.audio_format]["ext"]
            tmp_vocals = convert_tmp_dir / f"vocals.{ext}"
            try:
                await asyncio.to_thread(
                    download_song_stem_from_drive,
                    config,
                    str(vocals_file_id),
                    tmp_vocals,
                )
                vocals_src = tmp_vocals
            except Exception as dl_exc:
                shutil.rmtree(convert_tmp_dir, ignore_errors=True)
                raise HTTPException(
                    status_code=502,
                    detail=f"ดึงไฟล์เสียงร้อง (vocals) จาก Google Drive ไม่สำเร็จ: {str(dl_exc)[:240]}",
                )
    if not vocals_src.exists():
        if convert_tmp_dir is not None:
            shutil.rmtree(convert_tmp_dir, ignore_errors=True)
        raise HTTPException(
            status_code=404,
            detail="ยังไม่มีไฟล์เสียงร้องแยกแทร็ก (vocals) ของเพลงนี้ทั้งในเครื่องและบน Google Drive กรุณาแยก 5 แทร็กก่อนครับ",
        )

    already_lead_split = bool(
        pre_df.get("leadSplitDone")
        or _get_drive_stem_file_id(pre_df, req.audio_format, "backing_vocals")
    )
    effective_separate_backing = False if already_lead_split else req.separate_backing_vocals
    banter_spans = _parse_banter_spans(pre_df.get("banterSpans"))

    version_num, cover_id = _compute_next_voice_cover_version(
        pre_df.get("voiceCovers") or {}, vid
    )
    created_at_iso = datetime.now(timezone.utc).isoformat()
    out_path = _local_voice_vocal_path(req.canonical_key, req.audio_format, cover_id)

    async def _upload_voice_cover_drive_bg(
        converted_path: Path,
        mime_type: str,
        voice_name: str,
        promoted_lead_path: Path | None = None,
        promoted_backing_path: Path | None = None,
        upgrade_cleanup_dir: Path | None = None,
    ) -> None:
        """Uploads converted vocals FLAC + optional upgraded lead/backing stems + mixed 320k MP3 to Google Drive."""
        try:
            if not (config.gas_webapp_url and config.gas_shared_secret):
                return
            file_id = ""
            local_only = False
            full_cover_drive: dict = {}
            uploaded_promoted: dict[str, dict] = {}
            folder_label = (
                f"{req.title} - {req.artist}".strip(" -") if req.artist else req.title
            )

            try:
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

            # Upload promoted clean Lead `vocals` + 5th `backing_vocals` track for legacy 4-stem songs!
            if (
                promoted_lead_path is not None
                and promoted_backing_path is not None
                and promoted_lead_path.exists()
                and promoted_backing_path.exists()
            ):
                try:
                    uploaded_promoted = await asyncio.to_thread(
                        upload_stems_to_drive,
                        config,
                        req.canonical_key,
                        {
                            "vocals": promoted_lead_path,
                            "backing_vocals": promoted_backing_path,
                        },
                        req.audio_format,
                        folder_label,
                    )
                    print(
                        f"[5-stem-upgrade] Uploaded clean lead vocals + backing_vocals to Drive for {req.canonical_key}",
                        flush=True,
                    )
                except Exception as prom_exc:
                    print(
                        f"[WARN] Promoted backing_vocals Drive upload failed: {prom_exc}",
                        file=sys.stderr,
                        flush=True,
                    )

            mix_tmp_dir = config.temp_dir / f"cover_mix_{uuid.uuid4().hex[:8]}"
            try:
                ext = FORMAT_SPEC[req.audio_format]["ext"]
                latest_df = await asyncio.to_thread(_get_existing_drive_files, req.song_id) or pre_df
                inst_map: dict[str, Path] = {}
                for s in ("guitar", "drums", "others"):
                    lp = _local_stem_path(req.canonical_key, req.audio_format, s)
                    if lp.exists():
                        inst_map[s] = lp
                        continue
                    sfid = _get_drive_stem_file_id(latest_df, req.audio_format, s)
                    if sfid:
                        mix_tmp_dir.mkdir(parents=True, exist_ok=True)
                        tp = mix_tmp_dir / f"{s}.{ext}"
                        await asyncio.to_thread(
                            download_song_stem_from_drive, config, sfid, tp
                        )
                        inst_map[s] = tp

                backing_mix_path: Path | None = None
                if promoted_backing_path is not None and promoted_backing_path.exists():
                    backing_mix_path = promoted_backing_path
                elif already_lead_split or uploaded_promoted.get("backing_vocals"):
                    bp_local = _local_stem_path(req.canonical_key, req.audio_format, "backing_vocals")
                    if bp_local.exists():
                        backing_mix_path = bp_local
                    else:
                        bfid = _get_drive_stem_file_id(latest_df, req.audio_format, "backing_vocals")
                        if bfid:
                            mix_tmp_dir.mkdir(parents=True, exist_ok=True)
                            tp_b = mix_tmp_dir / f"backing_vocals.{ext}"
                            try:
                                await asyncio.to_thread(
                                    download_song_stem_from_drive, config, bfid, tp_b
                                )
                                backing_mix_path = tp_b
                            except Exception:
                                backing_mix_path = None

                if len(inst_map) == 3:
                    mix_tmp_dir.mkdir(parents=True, exist_ok=True)
                    safe_key = _safe_key(req.canonical_key)
                    mp3_file = mix_tmp_dir / f"{safe_key}_{cover_id}_cover.mp3"
                    await asyncio.to_thread(
                        mix_full_cover_sync,
                        converted_path,
                        inst_map["guitar"],
                        inst_map["drums"],
                        inst_map["others"],
                        mp3_file,
                        "mp3",
                        backing_mix_path,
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
            finally:
                shutil.rmtree(mix_tmp_dir, ignore_errors=True)

            uploaded_cleanly = bool(file_id) and not local_only
            supabase_updated = False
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
                        "banterMutedCount": len(banter_spans),
                        "createdAt": cur_entry.get("createdAt") or created_at_iso,
                        "fileId": file_id or cur_entry.get("fileId", ""),
                        "name": converted_path.name,
                        "bytes": converted_path.stat().st_size,
                        "mimeType": mime_type,
                        "localCached": bool(config.keep_local_stem_cache or not uploaded_cleanly),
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
                next_df: dict = {**existing_df, "voiceCovers": voice_covers}
                if uploaded_promoted:
                    fmts = dict(existing_df.get("formats") or {})
                    cur_fmt_map = dict(fmts.get(req.audio_format) or {})
                    for s_key, s_meta in uploaded_promoted.items():
                        next_df[s_key] = s_meta
                        cur_fmt_map[s_key] = s_meta
                    fmts[req.audio_format] = cur_fmt_map
                    next_df["formats"] = fmts
                    next_df["leadSplitDone"] = True
                await asyncio.to_thread(
                    _update_supabase_song,
                    req.song_id,
                    {"drive_files": next_df},
                )
                supabase_updated = True
            except Exception as supa_exc:
                print(f"[WARN] Supabase update after background Drive upload failed: {supa_exc}", file=sys.stderr, flush=True)

            # After confirmed Drive upload + Supabase fileId save, wait 15s grace period for any in-flight Host playback
            # then delete local converted voice track (and promoted local lead/backing copies) to keep PC disk clean.
            if uploaded_cleanly and supabase_updated and not config.keep_local_stem_cache:
                await asyncio.sleep(15.0)
                try:
                    if converted_path.exists():
                        converted_path.unlink()
                    if uploaded_promoted:
                        for s_key in ("vocals", "backing_vocals"):
                            lp = _local_stem_path(req.canonical_key, req.audio_format, s_key)
                            if lp.exists():
                                lp.unlink()
                    _prune_empty_dirs(converted_path.parent, config.stems_cache_dir)
                except OSError:
                    pass
        finally:
            if upgrade_cleanup_dir is not None:
                shutil.rmtree(upgrade_cleanup_dir, ignore_errors=True)

    # Set active conversion state synchronously BEFORE returning 202 so immediate GET /voices
    # polling on Vercel never races with the background task startup!
    voice_jobs_state["converting_song_id"] = req.song_id
    voice_jobs_state["converting_voice_id"] = cover_id
    voice_jobs_state["converting_stage"] = f"อยู่ในคิวรอการ์ดจอ GPU (v{version_num})..."
    voice_jobs_state["last_error"] = None

    async def _run_convert_bg() -> None:
        nonlocal convert_tmp_dir
        converted_ok = False
        mime_type = FORMAT_SPEC[req.audio_format]["mime"]
        voice_name = str(voice_meta.get("name") or vid)
        ext = FORMAT_SPEC[req.audio_format]["ext"]
        upgrade_dir: Path | None = None
        promoted_lead: Path | None = None
        promoted_backing: Path | None = None

        def _on_progress(stage_msg: str) -> None:
            voice_jobs_state["converting_stage"] = f"[v{version_num}] {stage_msg}"

        async with lane1_lock:
            try:
                if config.keep_local_stem_cache:
                    lead_split_dir = config.stems_cache_dir / _safe_key(req.canonical_key) / "lead_split"
                else:
                    if convert_tmp_dir is None:
                        convert_tmp_dir = config.temp_dir / f"rvc_src_{uuid.uuid4().hex[:8]}"
                        convert_tmp_dir.mkdir(parents=True, exist_ok=True)
                    lead_split_dir = convert_tmp_dir / "lead_split"

                emit_lead_path: Path | None = None
                emit_backing_path: Path | None = None
                if effective_separate_backing:
                    upgrade_dir = config.temp_dir / f"rvc_upgrade_{uuid.uuid4().hex[:8]}"
                    upgrade_dir.mkdir(parents=True, exist_ok=True)
                    emit_lead_path = upgrade_dir / f"vocals.{ext}"
                    emit_backing_path = upgrade_dir / f"backing_vocals.{ext}"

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
                    effective_separate_backing,
                    req.match_loudness,
                    0.92,
                    lead_split_dir,
                    banter_spans or None,
                    False,
                    emit_lead_path,
                    emit_backing_path,
                )

                # If UVR split an older 4-stem song into Lead + Backing, promote them immediately so Host gets Track 5 BACKING!
                promoted_meta: dict[str, dict] = {}
                if (
                    emit_lead_path is not None
                    and emit_backing_path is not None
                    and emit_lead_path.exists()
                    and emit_backing_path.exists()
                ):
                    promoted_lead = emit_lead_path
                    promoted_backing = emit_backing_path
                    saved_local = await asyncio.to_thread(
                        _persist_local_stems,
                        req.canonical_key,
                        req.audio_format,
                        {"vocals": emit_lead_path, "backing_vocals": emit_backing_path},
                    )
                    if "backing_vocals" in saved_local:
                        bp = saved_local["backing_vocals"]
                        promoted_meta["backing_vocals"] = {
                            "fileId": "",
                            "name": bp.name,
                            "bytes": bp.stat().st_size,
                            "mimeType": mime_type,
                            "localOnly": True,
                        }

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
                    "banterMutedCount": len(banter_spans),
                    "createdAt": created_at_iso,
                    "fileId": "",
                    "name": out_path.name,
                    "bytes": out_path.stat().st_size,
                    "mimeType": mime_type,
                    "localCached": True,
                    "localOnly": False,
                    "audioFormat": req.audio_format,
                }
                immediate_df: dict = {**existing_df, "voiceCovers": voice_covers}
                if promoted_meta:
                    fmts = dict(existing_df.get("formats") or {})
                    cur_fmt_map = dict(fmts.get(req.audio_format) or {})
                    immediate_df["backing_vocals"] = promoted_meta["backing_vocals"]
                    cur_fmt_map["backing_vocals"] = promoted_meta["backing_vocals"]
                    fmts[req.audio_format] = cur_fmt_map
                    immediate_df["formats"] = fmts
                    immediate_df["leadSplitDone"] = True
                await asyncio.to_thread(
                    _update_supabase_song,
                    req.song_id,
                    {"drive_files": immediate_df},
                )
                converted_ok = True
            except Exception as exc:
                voice_jobs_state["last_error"] = str(exc)[:400]
                traceback.print_exc(file=sys.stderr)
            finally:
                if convert_tmp_dir is not None:
                    shutil.rmtree(convert_tmp_dir, ignore_errors=True)
                if not converted_ok and upgrade_dir is not None:
                    shutil.rmtree(upgrade_dir, ignore_errors=True)
                voice_jobs_state["converting_song_id"] = None
                voice_jobs_state["converting_voice_id"] = None
                voice_jobs_state["converting_stage"] = None

        if converted_ok:
            asyncio.create_task(
                _upload_voice_cover_drive_bg(
                    out_path,
                    mime_type,
                    voice_name,
                    promoted_lead,
                    promoted_backing,
                    upgrade_dir,
                )
            )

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
        cid = validate_cover_id(voice_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    safe_key = _safe_key(canonical_key)
    guitar = _local_stem_path(canonical_key, audio_format, "guitar")
    drums = _local_stem_path(canonical_key, audio_format, "drums")
    others = _local_stem_path(canonical_key, audio_format, "others")
    backing_local = _local_stem_path(canonical_key, audio_format, "backing_vocals")
    mime = "audio/flac" if out_format == "flac" else "audio/mpeg"

    all_local = (
        vocals_voice.exists() and guitar.exists() and drums.exists() and others.exists()
    )
    if all_local and config.keep_local_stem_cache:
        exports_dir = config.stems_cache_dir / safe_key / "exports"
        out_file = exports_dir / f"{safe_key}_{cid}_cover.{out_format}"
        if not out_file.exists() or out_file.stat().st_mtime < vocals_voice.stat().st_mtime:
            await asyncio.to_thread(
                mix_full_cover_sync,
                vocals_voice,
                guitar,
                drums,
                others,
                out_file,
                out_format,
                backing_local if backing_local.exists() else None,
            )
        return FileResponse(path=out_file, media_type=mime, filename=out_file.name)

    export_tmp_dir = config.temp_dir / f"export_{uuid.uuid4().hex[:8]}"
    export_tmp_dir.mkdir(parents=True, exist_ok=True)
    try:
        if all_local:
            out_file = export_tmp_dir / f"{safe_key}_{cid}_cover.{out_format}"
            await asyncio.to_thread(
                mix_full_cover_sync,
                vocals_voice,
                guitar,
                drums,
                others,
                out_file,
                out_format,
                backing_local if backing_local.exists() else None,
            )
            return FileResponse(
                path=out_file,
                media_type=mime,
                filename=out_file.name,
                background=BackgroundTask(shutil.rmtree, export_tmp_dir, True),
            )

        df = await asyncio.to_thread(_get_song_drive_files_by_canonical_key, canonical_key)
        voice_covers = df.get("voiceCovers") if isinstance(df.get("voiceCovers"), dict) else {}
        cov_entry = voice_covers.get(cid) if isinstance(voice_covers.get(cid), dict) else {}

        # Fast path: if MP3 full cover is already uploaded in Drive `_VoiceCovers/`, stream it directly!
        full_mp3_fid = str(cov_entry.get("fullCoverFileId") or "").strip()
        if (
            out_format == "mp3"
            and full_mp3_fid
            and config.gas_webapp_url
            and config.gas_shared_secret
        ):
            mp3_out = export_tmp_dir / f"{safe_key}_{cid}_cover.mp3"
            await asyncio.to_thread(
                download_song_stem_from_drive, config, full_mp3_fid, mp3_out
            )
            return FileResponse(
                path=mp3_out,
                media_type="audio/mpeg",
                filename=mp3_out.name,
                background=BackgroundTask(shutil.rmtree, export_tmp_dir, True),
            )

        ext = FORMAT_SPEC[audio_format]["ext"]
        if not vocals_voice.exists():
            vv_fid = str(cov_entry.get("fileId") or "").strip()
            if not vv_fid or not (config.gas_webapp_url and config.gas_shared_secret):
                raise HTTPException(
                    status_code=404, detail="Missing stem for full export: vocals_voice"
                )
            tmp_vv = export_tmp_dir / f"vocals_voice_{cid}.{ext}"
            await asyncio.to_thread(download_song_stem_from_drive, config, vv_fid, tmp_vv)
            vocals_voice = tmp_vv

        resolved_inst: dict[str, Path] = {"guitar": guitar, "drums": drums, "others": others}
        for s_name in ("guitar", "drums", "others"):
            if resolved_inst[s_name].exists():
                continue
            sfid = _get_drive_stem_file_id(df, audio_format, s_name)
            if not sfid or not (config.gas_webapp_url and config.gas_shared_secret):
                raise HTTPException(
                    status_code=404, detail=f"Missing stem for full export: {s_name}"
                )
            tmp_s = export_tmp_dir / f"{s_name}.{ext}"
            await asyncio.to_thread(download_song_stem_from_drive, config, sfid, tmp_s)
            resolved_inst[s_name] = tmp_s

        resolved_backing: Path | None = backing_local if backing_local.exists() else None
        if resolved_backing is None:
            bfid = _get_drive_stem_file_id(df, audio_format, "backing_vocals")
            if bfid and config.gas_webapp_url and config.gas_shared_secret:
                tmp_b = export_tmp_dir / f"backing_vocals.{ext}"
                try:
                    await asyncio.to_thread(download_song_stem_from_drive, config, bfid, tmp_b)
                    resolved_backing = tmp_b
                except Exception:
                    resolved_backing = None

        out_file = export_tmp_dir / f"{safe_key}_{cid}_cover.{out_format}"
        await asyncio.to_thread(
            mix_full_cover_sync,
            vocals_voice,
            resolved_inst["guitar"],
            resolved_inst["drums"],
            resolved_inst["others"],
            out_file,
            out_format,
            resolved_backing,
        )
        return FileResponse(
            path=out_file,
            media_type=mime,
            filename=out_file.name,
            background=BackgroundTask(shutil.rmtree, export_tmp_dir, True),
        )
    except Exception:
        shutil.rmtree(export_tmp_dir, ignore_errors=True)
        raise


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
