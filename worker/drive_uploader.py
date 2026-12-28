"""Chunked Resumable Google Drive Uploader via Code.gs session initialization.

Every intermediate chunk MUST be an exact multiple of 256 KiB (262,144 bytes).
We use 8 MiB (32 * 256 KiB = 8,388,608 bytes) per PUT chunk directly to Google Drive.
"""

from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict

import requests

from config import WorkerConfig
from stem_separator import FORMAT_SPEC

CHUNK_ALIGNMENT_BYTES = 262_144  # 256 KiB (Google Drive strict requirement)
DEFAULT_CHUNK_SIZE = CHUNK_ALIGNMENT_BYTES * 32  # 8 MiB


def init_resumable_session(
    config: WorkerConfig,
    canonical_key: str,
    stem_name: str,
    file_path: Path,
    mime_type: str,
    song_folder_label: str = "",
) -> str:
    if not config.gas_webapp_url or not config.gas_shared_secret:
        raise RuntimeError("GAS_WEBAPP_URL and GAS_SHARED_SECRET must be set to upload to Drive")

    payload = {
        "secret": config.gas_shared_secret,
        "action": "initResumableUpload",
        "canonicalKey": canonical_key,
        "songFolderLabel": song_folder_label,
        "stemName": stem_name,
        "fileName": file_path.name,
        "mimeType": mime_type,
        "fileSize": file_path.stat().st_size,
    }
    res = requests.post(config.gas_webapp_url, json=payload, timeout=30)
    res.raise_for_status()
    data = res.json()
    if not data.get("ok") or not data.get("sessionUrl"):
        raise RuntimeError(f"Code.gs initResumableUpload failed: {data}")
    return str(data["sessionUrl"])


def upload_file_in_chunks(
    file_path: Path,
    session_url: str,
    mime_type: str,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
) -> dict:
    if chunk_size % CHUNK_ALIGNMENT_BYTES != 0:
        raise ValueError("chunk_size must be a multiple of 262,144 bytes (256 KiB)")

    total_size = file_path.stat().st_size
    offset = 0

    with file_path.open("rb") as fh:
        while offset < total_size:
            fh.seek(offset)
            data = fh.read(chunk_size)
            if not data:
                break
            end = offset + len(data) - 1
            headers = {
                "Content-Length": str(len(data)),
                "Content-Range": f"bytes {offset}-{end}/{total_size}",
                "Content-Type": mime_type,
            }

            response = None
            for attempt in range(4):
                response = requests.put(session_url, headers=headers, data=data, timeout=120)
                if response.status_code in (200, 201, 308):
                    break
                if response.status_code in (429, 500, 502, 503, 504):
                    time.sleep(2**attempt)
                    continue
                raise RuntimeError(
                    f"Drive chunk PUT failed ({response.status_code}): {response.text[:400]}"
                )

            assert response is not None
            if response.status_code == 308:
                offset += len(data)
            elif response.status_code in (200, 201):
                meta = response.json()
                return {
                    "fileId": meta["id"],
                    "name": meta.get("name", file_path.name),
                    "bytes": total_size,
                    "mimeType": mime_type,
                }
            else:
                raise RuntimeError(f"Unexpected Drive status {response.status_code}")

    raise RuntimeError("Upload loop exited without Drive 200/201 confirmation")


def upload_stems_to_drive(
    config: WorkerConfig,
    canonical_key: str,
    stems: Dict[str, Path],
    audio_format: str,
    song_folder_label: str = "",
) -> Dict[str, dict]:
    mime_type = FORMAT_SPEC[audio_format]["mime"]
    uploaded: Dict[str, dict] = {}
    for stem_name, file_path in stems.items():
        session_url = init_resumable_session(
            config=config,
            canonical_key=canonical_key,
            stem_name=stem_name,
            file_path=file_path,
            mime_type=mime_type,
            song_folder_label=song_folder_label,
        )
        uploaded[stem_name] = upload_file_in_chunks(file_path, session_url, mime_type)
    return uploaded


def _escape_drive_query(value: str) -> str:
    return value.replace("\\", "\\\\").replace("'", "\\'")


def _clean_drive_label(value: str, fallback: str = "item", max_len: int = 80) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]+', " ", str(value or ""))
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return (cleaned[:max_len].strip() if cleaned else fallback)[:max_len]


def _get_drive_context(config: WorkerConfig) -> tuple[str, str]:
    if not config.gas_webapp_url or not config.gas_shared_secret:
        raise RuntimeError("GAS_WEBAPP_URL and GAS_SHARED_SECRET must be set to upload to Drive")

    ping_res = requests.post(
        config.gas_webapp_url,
        json={"secret": config.gas_shared_secret, "action": "ping"},
        timeout=30,
    )
    ping_res.raise_for_status()
    ping_data = ping_res.json()
    if not ping_data.get("ok") or not ping_data.get("rootFolderId"):
        raise RuntimeError(f"Code.gs ping failed: {ping_data}")

    tok_res = requests.post(
        config.gas_webapp_url,
        json={"secret": config.gas_shared_secret, "action": "getHostToken"},
        timeout=30,
    )
    tok_res.raise_for_status()
    tok_data = tok_res.json()
    if not tok_data.get("ok") or not tok_data.get("accessToken"):
        raise RuntimeError(f"Code.gs getHostToken failed: {tok_data}")

    return str(ping_data["rootFolderId"]), str(tok_data["accessToken"])


def _ensure_drive_folder(
    access_token: str,
    folder_name: str,
    parent_id: str,
    match_tag: str | None = None,
) -> str:
    headers = {"Authorization": f"Bearer {access_token}"}
    if match_tag:
        tag = _escape_drive_query(f"[{match_tag}]")
        q_tag = (
            f"mimeType='application/vnd.google-apps.folder' and '{parent_id}' in parents "
            f"and name contains '{tag}' and trashed=false"
        )
        r_tag = requests.get(
            "https://www.googleapis.com/drive/v3/files",
            params={
                "q": q_tag,
                "fields": "files(id,name)",
                "pageSize": 1,
                "supportsAllDrives": "true",
                "includeItemsFromAllDrives": "true",
            },
            headers=headers,
            timeout=20,
        )
        if r_tag.status_code == 200:
            files = r_tag.json().get("files") or []
            if files:
                return str(files[0]["id"])

    escaped_name = _escape_drive_query(folder_name)
    q_exact = (
        f"mimeType='application/vnd.google-apps.folder' and '{parent_id}' in parents "
        f"and name='{escaped_name}' and trashed=false"
    )
    r_exact = requests.get(
        "https://www.googleapis.com/drive/v3/files",
        params={
            "q": q_exact,
            "fields": "files(id,name)",
            "pageSize": 1,
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
        },
        headers=headers,
        timeout=20,
    )
    if r_exact.status_code == 200:
        files = r_exact.json().get("files") or []
        if files:
            return str(files[0]["id"])

    create_res = requests.post(
        "https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true",
        headers={**headers, "Content-Type": "application/json; charset=UTF-8"},
        json={
            "name": folder_name,
            "mimeType": "application/vnd.google-apps.folder",
            "parents": [parent_id],
        },
        timeout=20,
    )
    if create_res.status_code not in (200, 201):
        raise RuntimeError(
            f"Drive folder create '{folder_name}' failed ({create_res.status_code}): {create_res.text[:300]}"
        )
    return str(create_res.json()["id"])


def _trash_duplicate_files(access_token: str, folder_id: str, exact_name: str) -> None:
    headers = {"Authorization": f"Bearer {access_token}"}
    escaped = _escape_drive_query(exact_name)
    q = f"'{folder_id}' in parents and name='{escaped}' and trashed=false"
    res = requests.get(
        "https://www.googleapis.com/drive/v3/files",
        params={
            "q": q,
            "fields": "files(id,name)",
            "pageSize": 20,
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
        },
        headers=headers,
        timeout=20,
    )
    if res.status_code != 200:
        return
    for f in res.json().get("files") or []:
        fid = f.get("id")
        if not fid:
            continue
        requests.patch(
            f"https://www.googleapis.com/drive/v3/files/{fid}?supportsAllDrives=true",
            headers={**headers, "Content-Type": "application/json; charset=UTF-8"},
            json={"trashed": True},
            timeout=15,
        )


def _upload_file_to_folder(
    access_token: str,
    folder_id: str,
    file_path: Path,
    upload_name: str,
    mime_type: str,
) -> dict[str, Any]:
    file_size = file_path.stat().st_size
    if file_size <= 0:
        raise ValueError(f"Cannot upload empty file: {file_path}")

    _trash_duplicate_files(access_token, folder_id, upload_name)

    init_res = requests.post(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size,mimeType",
        headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Type": mime_type,
            "X-Upload-Content-Length": str(file_size),
        },
        data=json.dumps(
            {"name": upload_name, "mimeType": mime_type, "parents": [folder_id]},
            ensure_ascii=False,
        ).encode("utf-8"),
        timeout=30,
    )
    session_url = init_res.headers.get("Location") or init_res.headers.get("location")
    if init_res.status_code not in (200, 201) or not session_url:
        raise RuntimeError(
            f"Drive resumable init failed ({init_res.status_code}): {init_res.text[:300]}"
        )

    uploaded = upload_file_in_chunks(file_path, session_url, mime_type)
    return {**uploaded, "folderId": folder_id}


def upload_voice_model_to_drive(
    config: WorkerConfig,
    voice_id: str,
    voice_dir: Path,
    meta: dict[str, Any],
) -> dict[str, Any]:
    """Backs up a trained/imported RVC v2 voice model into `เพลง/_VoiceModels/<name> [<voice_id>]/`."""
    pth_path = voice_dir / "model.pth"
    if not pth_path.exists():
        raise FileNotFoundError(f"model.pth not found in {voice_dir}")

    root_id, token = _get_drive_context(config)
    models_root_id = _ensure_drive_folder(token, "_VoiceModels", root_id)
    display_name = _clean_drive_label(str(meta.get("name") or voice_id), voice_id, 60)
    folder_name = f"{display_name} [{voice_id}]"
    voice_folder_id = _ensure_drive_folder(
        token, folder_name, models_root_id, match_tag=voice_id
    )

    pth_res = _upload_file_to_folder(
        token, voice_folder_id, pth_path, "model.pth", "application/octet-stream"
    )

    idx_res = None
    idx_path = voice_dir / "model.index"
    if idx_path.exists() and idx_path.stat().st_size > 0:
        idx_res = _upload_file_to_folder(
            token, voice_folder_id, idx_path, "model.index", "application/octet-stream"
        )

    meta_res = None
    meta_path = voice_dir / "meta.json"
    if meta_path.exists() and meta_path.stat().st_size > 0:
        meta_res = _upload_file_to_folder(
            token, voice_folder_id, meta_path, "meta.json", "application/json"
        )

    return {
        "folderId": voice_folder_id,
        "folderName": folder_name,
        "folderUrl": f"https://drive.google.com/drive/folders/{voice_folder_id}",
        "pthFileId": pth_res["fileId"],
        "indexFileId": idx_res["fileId"] if idx_res else None,
        "metaFileId": meta_res["fileId"] if meta_res else None,
        "syncedAt": datetime.now(timezone.utc).isoformat(),
        "error": None,
    }


def upload_subtitles_to_drive(
    config: WorkerConfig,
    canonical_key: str,
    lrc_path: Path,
    json_path: Path,
    song_folder_label: str = "",
) -> dict[str, Any]:
    """Uploads `lyrics.lrc` and `lyrics_synced.json` into the song's dedicated Drive 5TB folder."""
    lrc_id = ""
    json_id = ""

    if lrc_path.exists() and lrc_path.stat().st_size > 0:
        lrc_session = init_resumable_session(
            config=config,
            canonical_key=canonical_key,
            stem_name="lyrics_lrc",
            file_path=lrc_path,
            mime_type="text/plain; charset=utf-8",
            song_folder_label=song_folder_label,
        )
        lrc_res = upload_file_in_chunks(lrc_path, lrc_session, "text/plain; charset=utf-8")
        lrc_id = str(lrc_res.get("fileId") or "")

    if json_path.exists() and json_path.stat().st_size > 0:
        json_session = init_resumable_session(
            config=config,
            canonical_key=canonical_key,
            stem_name="lyrics_json",
            file_path=json_path,
            mime_type="application/json; charset=utf-8",
            song_folder_label=song_folder_label,
        )
        json_res = upload_file_in_chunks(json_path, json_session, "application/json; charset=utf-8")
        json_id = str(json_res.get("fileId") or "")

    return {
        "lrcFileId": lrc_id,
        "jsonFileId": json_id,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }


def upload_voice_cover_to_drive(
    config: WorkerConfig,
    voice_id: str,
    voice_name: str,
    cover_path: Path,
    song_title: str,
    song_artist: str = "",
    version_tag: str = "",
) -> dict[str, Any]:
    """Uploads a full mixed cover MP3/FLAC into `เพลง/_VoiceCovers/<voice_name> [<voice_id>]/`."""
    if not cover_path.exists():
        raise FileNotFoundError(f"Full cover file not found: {cover_path}")

    root_id, token = _get_drive_context(config)
    covers_root_id = _ensure_drive_folder(token, "_VoiceCovers", root_id)
    clean_voice = _clean_drive_label(voice_name or voice_id, voice_id, 60)
    voice_folder_name = f"{clean_voice} [{voice_id}]"
    voice_folder_id = _ensure_drive_folder(
        token, voice_folder_name, covers_root_id, match_tag=voice_id
    )

    raw_label = f"{song_title} - {song_artist}".strip(" -") if song_artist else song_title
    if version_tag.strip():
        raw_label = f"{raw_label} ({version_tag.strip()})"
    ext = cover_path.suffix.lower() or ".mp3"
    upload_name = f"{_clean_drive_label(raw_label, cover_path.stem, 110)}{ext}"
    mime_type = "audio/flac" if ext == ".flac" else "audio/mpeg"

    res = _upload_file_to_folder(token, voice_folder_id, cover_path, upload_name, mime_type)
    file_id = str(res["fileId"])
    return {
        "folderId": voice_folder_id,
        "folderName": voice_folder_name,
        "folderUrl": f"https://drive.google.com/drive/folders/{voice_folder_id}",
        "fileId": file_id,
        "fileUrl": f"https://drive.google.com/file/d/{file_id}/view",
        "name": upload_name,
        "bytes": res["bytes"],
        "mimeType": mime_type,
    }


def download_drive_file_by_id(
    access_token: str,
    file_id: str,
    dest_path: Path,
    timeout: int = 180,
) -> Path:
    """Streams a Google Drive file by fileId to disk atomically via a `.part` temp file."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest_path.with_name(dest_path.name + ".part")
    url = f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media&supportsAllDrives=true"
    headers = {"Authorization": f"Bearer {access_token}"}
    try:
        with requests.get(url, headers=headers, stream=True, timeout=timeout) as res:
            res.raise_for_status()
            written = 0
            with tmp_path.open("wb") as fh:
                for chunk in res.iter_content(chunk_size=1024 * 1024):
                    if chunk:
                        fh.write(chunk)
                        written += len(chunk)
        if written <= 0:
            raise RuntimeError(f"Downloaded empty file from Drive (fileId={file_id})")
        os.replace(tmp_path, dest_path)
        return dest_path
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except Exception:
            pass
        raise


def download_song_stem_from_drive(
    config: WorkerConfig,
    file_id: str,
    dest_path: Path,
) -> Path:
    """Downloads a single separated stem file from Google Drive onto this worker PC."""
    _, token = _get_drive_context(config)
    return download_drive_file_by_id(token, file_id, dest_path)


def find_existing_stems_on_drive(
    config: WorkerConfig,
    canonical_key: str,
    audio_format: str,
) -> dict[str, Any] | None:
    """Checks Google Drive directly for an existing 4-stem folder matching `[canonical_key]`.

    Returns `{"folderId", "stems": {vocals/guitar/drums/others}, "subtitles": ...}` ONLY when
    all 4 base stems for `audio_format` exist with non-zero size, otherwise `None`.
    """
    if not config.gas_webapp_url or not config.gas_shared_secret:
        return None
    if audio_format not in FORMAT_SPEC:
        return None

    clean_key = re.sub(r"[^a-zA-Z0-9._-]", "_", str(canonical_key or "").strip())[:80]
    if not clean_key:
        return None

    root_id, token = _get_drive_context(config)
    headers = {"Authorization": f"Bearer {token}"}
    escaped_tag = _escape_drive_query(f"[{clean_key}]")
    q_folder = (
        f"mimeType='application/vnd.google-apps.folder' and '{root_id}' in parents "
        f"and name contains '{escaped_tag}' and trashed=false"
    )
    folder_res = requests.get(
        "https://www.googleapis.com/drive/v3/files",
        params={
            "q": q_folder,
            "fields": "files(id,name)",
            "pageSize": 5,
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
        },
        headers=headers,
        timeout=20,
    )
    if folder_res.status_code != 200:
        return None
    folders = folder_res.json().get("files") or []
    if not folders:
        return None

    ext = FORMAT_SPEC[audio_format]["ext"]
    default_mime = FORMAT_SPEC[audio_format]["mime"]
    required_names = {stem: f"{stem}.{ext}" for stem in ("vocals", "guitar", "drums", "others")}

    for folder in folders:
        folder_id = str(folder.get("id") or "").strip()
        if not folder_id:
            continue
        files_res = requests.get(
            "https://www.googleapis.com/drive/v3/files",
            params={
                "q": f"'{folder_id}' in parents and trashed=false",
                "fields": "files(id,name,size,mimeType)",
                "pageSize": 50,
                "supportsAllDrives": "true",
                "includeItemsFromAllDrives": "true",
            },
            headers=headers,
            timeout=20,
        )
        if files_res.status_code != 200:
            continue
        children = files_res.json().get("files") or []
        by_name: dict[str, dict[str, Any]] = {}
        for f in children:
            fname = str(f.get("name") or "").strip()
            fid = str(f.get("id") or "").strip()
            if fname and fid:
                by_name[fname.lower()] = f

        stems_found: dict[str, dict[str, Any]] = {}
        all_present = True
        for stem_name, expected_fname in required_names.items():
            f = by_name.get(expected_fname.lower())
            if not f:
                all_present = False
                break
            fsize = int(f.get("size") or 0)
            if fsize <= 0:
                all_present = False
                break
            stems_found[stem_name] = {
                "fileId": str(f["id"]),
                "name": str(f.get("name") or expected_fname),
                "bytes": fsize,
                "mimeType": str(f.get("mimeType") or default_mime),
            }

        if not all_present:
            continue

        # Optional 5th stem: upfront UVR backing/chorus track
        backing_fname = f"backing_vocals.{ext}"
        backing_f = by_name.get(backing_fname.lower())
        if backing_f and int(backing_f.get("size") or 0) > 0:
            stems_found["backing_vocals"] = {
                "fileId": str(backing_f["id"]),
                "name": str(backing_f.get("name") or backing_fname),
                "bytes": int(backing_f.get("size") or 0),
                "mimeType": str(backing_f.get("mimeType") or default_mime),
            }

        json_f = by_name.get("lyrics_synced.json")
        lrc_f = by_name.get("lyrics.lrc")
        subtitles = (
            {
                "jsonFileId": str(json_f["id"]) if json_f else "",
                "lrcFileId": str(lrc_f["id"]) if lrc_f else "",
            }
            if (json_f or lrc_f)
            else None
        )
        return {
            "folderId": folder_id,
            "stems": stems_found,
            "subtitles": subtitles,
        }

    return None


def _find_drive_folder_readonly(
    access_token: str,
    folder_name: str,
    parent_id: str,
) -> str | None:
    headers = {"Authorization": f"Bearer {access_token}"}
    escaped_name = _escape_drive_query(folder_name)
    q = (
        f"mimeType='application/vnd.google-apps.folder' and '{parent_id}' in parents "
        f"and name='{escaped_name}' and trashed=false"
    )
    res = requests.get(
        "https://www.googleapis.com/drive/v3/files",
        params={
            "q": q,
            "fields": "files(id,name)",
            "pageSize": 1,
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
        },
        headers=headers,
        timeout=20,
    )
    if res.status_code != 200:
        return None
    files = res.json().get("files") or []
    return str(files[0]["id"]) if files else None


def _parse_voice_folder_tag(folder_name: str) -> tuple[str, str]:
    """Parses `<display name> [<voice_id>]` -> (safe_voice_id, display_name)."""
    raw = str(folder_name or "").strip()
    m = re.search(r"^(.*?)\s*\[([a-zA-Z0-9_-]{1,64})\]\s*$", raw)
    if m:
        display = m.group(1).strip() or m.group(2).strip()
        raw_id = m.group(2).strip()
    else:
        display = raw or "Voice Model"
        raw_id = raw or "voice_model"
    clean_id = re.sub(r"[^a-z0-9_-]+", "_", raw_id.lower()).strip("_-")[:48]
    if not clean_id:
        clean_id = "voice_model"
    return clean_id, display


def sync_voice_models_from_drive(
    config: WorkerConfig,
    force: bool = False,
) -> dict[str, Any]:
    """Restores missing RVC voice models from Google Drive `_VoiceModels/` into `config.voices_dir`."""
    if not config.gas_webapp_url or not config.gas_shared_secret:
        return {
            "ok": False,
            "skipped": True,
            "reason": "Google Drive is not configured",
            "downloaded": [],
            "alreadyLocal": [],
            "totalRemote": 0,
            "errors": [],
        }

    root_id, token = _get_drive_context(config)
    models_root_id = _find_drive_folder_readonly(token, "_VoiceModels", root_id)
    if not models_root_id:
        return {
            "ok": True,
            "downloaded": [],
            "alreadyLocal": [],
            "totalRemote": 0,
            "errors": [],
        }

    headers = {"Authorization": f"Bearer {token}"}
    list_res = requests.get(
        "https://www.googleapis.com/drive/v3/files",
        params={
            "q": (
                f"mimeType='application/vnd.google-apps.folder' and '{models_root_id}' in parents "
                f"and trashed=false"
            ),
            "fields": "files(id,name)",
            "pageSize": 100,
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
        },
        headers=headers,
        timeout=25,
    )
    list_res.raise_for_status()
    folders = list_res.json().get("files") or []

    downloaded: list[str] = []
    already_local: list[str] = []
    errors: list[str] = []
    now_iso = datetime.now(timezone.utc).isoformat()

    for folder in folders:
        folder_id = str(folder.get("id") or "").strip()
        folder_name = str(folder.get("name") or "").strip()
        if not folder_id or not folder_name:
            continue

        voice_id, display_name = _parse_voice_folder_tag(folder_name)
        vdir = config.voices_dir / voice_id
        pth_local = vdir / "model.pth"
        idx_local = vdir / "model.index"
        meta_local = vdir / "meta.json"

        if (
            not force
            and pth_local.exists()
            and pth_local.stat().st_size > 0
            and meta_local.exists()
        ):
            already_local.append(voice_id)
            continue

        try:
            files_res = requests.get(
                "https://www.googleapis.com/drive/v3/files",
                params={
                    "q": f"'{folder_id}' in parents and trashed=false",
                    "fields": "files(id,name,size)",
                    "pageSize": 50,
                    "supportsAllDrives": "true",
                    "includeItemsFromAllDrives": "true",
                },
                headers=headers,
                timeout=20,
            )
            files_res.raise_for_status()
            children = files_res.json().get("files") or []

            pth_file = next(
                (f for f in children if str(f.get("name", "")).lower() == "model.pth"),
                None,
            ) or next(
                (f for f in children if str(f.get("name", "")).lower().endswith(".pth")),
                None,
            )
            if not pth_file or not pth_file.get("id"):
                continue

            idx_file = next(
                (f for f in children if str(f.get("name", "")).lower() == "model.index"),
                None,
            ) or next(
                (f for f in children if str(f.get("name", "")).lower().endswith(".index")),
                None,
            )
            meta_file = next(
                (f for f in children if str(f.get("name", "")).lower() == "meta.json"),
                None,
            )

            vdir.mkdir(parents=True, exist_ok=True)
            download_drive_file_by_id(token, str(pth_file["id"]), pth_local)
            if idx_file and idx_file.get("id"):
                download_drive_file_by_id(token, str(idx_file["id"]), idx_local)

            meta_data: dict[str, Any] = {}
            if meta_file and meta_file.get("id"):
                tmp_meta = vdir / "meta.drive.json"
                try:
                    download_drive_file_by_id(token, str(meta_file["id"]), tmp_meta, timeout=30)
                    parsed = json.loads(tmp_meta.read_text(encoding="utf-8"))
                    if isinstance(parsed, dict):
                        meta_data = parsed
                except Exception:
                    meta_data = {}
                finally:
                    try:
                        if tmp_meta.exists():
                            tmp_meta.unlink()
                    except Exception:
                        pass

            meta_data["id"] = voice_id
            meta_data["name"] = str(meta_data.get("name") or display_name)
            meta_data["source"] = meta_data.get("source") or "imported"
            meta_data["status"] = "ready"
            meta_data["progressPct"] = 100
            meta_data["hasPth"] = True
            meta_data["hasIndex"] = idx_local.exists() and idx_local.stat().st_size > 0
            meta_data["sampleRate"] = int(meta_data.get("sampleRate") or 40000)
            meta_data["epochs"] = int(meta_data.get("epochs") or 0)
            meta_data["datasetDurationSec"] = float(meta_data.get("datasetDurationSec") or 0.0)
            meta_data["errorMessage"] = None
            meta_data["createdAt"] = meta_data.get("createdAt") or now_iso
            meta_data["updatedAt"] = now_iso
            meta_data["stage"] = meta_data.get("stage") or "ดาวน์โหลดโมเดลเสียงจาก Google Drive พร้อมใช้งาน"
            meta_data["driveBackup"] = {
                "folderId": folder_id,
                "folderName": folder_name,
                "folderUrl": f"https://drive.google.com/drive/folders/{folder_id}",
                "pthFileId": str(pth_file["id"]),
                "indexFileId": str(idx_file["id"]) if idx_file and idx_file.get("id") else None,
                "metaFileId": str(meta_file["id"]) if meta_file and meta_file.get("id") else None,
                "syncedAt": now_iso,
                "error": None,
            }

            tmp_out = vdir / "meta.json.part"
            tmp_out.write_text(
                json.dumps(meta_data, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            os.replace(tmp_out, meta_local)
            downloaded.append(voice_id)
        except Exception as exc:
            errors.append(f"{voice_id}: {str(exc)[:180]}")

    return {
        "ok": True,
        "downloaded": downloaded,
        "alreadyLocal": already_local,
        "totalRemote": len(folders),
        "errors": errors,
    }
