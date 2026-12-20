"""Chunked Resumable Google Drive Uploader via Code.gs session initialization.

Every intermediate chunk MUST be an exact multiple of 256 KiB (262,144 bytes).
We use 8 MiB (32 * 256 KiB = 8,388,608 bytes) per PUT chunk directly to Google Drive.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Dict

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
