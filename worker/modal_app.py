"""Tier 3 Serverless Cloud GPU Worker (Modal.com) — Fallback when Home PC is OFF.

COST PROTECTION RULE:
This endpoint STRICTLY enforces `lane == 1` ONLY (HTTP 400 for Lane 2).
Soft-deleted and far-queue wishlist songs (Lane 2) are NEVER processed on Cloud GPU!
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

try:
    import modal
except ImportError:  # Allows syntax check & local import without modal installed
    modal = None  # type: ignore[assignment]


if modal is not None:
    image = (
        modal.Image.debian_slim(python_version="3.11")
        .apt_install("ffmpeg")
        .pip_install(
            "torch==2.5.1",
            "torchaudio==2.5.1",
            "demucs",
            "faster-whisper",
            "yt-dlp",
            "requests",
            "fastapi[standard]",
            "pydantic",
        )
        .add_local_dir(Path(__file__).parent, remote_path="/root/worker")
    )

    app = modal.App("bandbox-karaoke-worker")

    @app.function(
        image=image,
        gpu="T4",
        timeout=600,
        scaledown_window=60,
        secrets=[modal.Secret.from_name("bandbox-karaoke-secrets")],
    )
    @modal.fastapi_endpoint(method="POST")
    def process_lane1(payload: dict, authorization: Optional[str] = None) -> dict:
        import shutil
        import sys
        import uuid

        from fastapi import HTTPException

        sys.path.insert(0, "/root/worker")
        from audio_fetcher import fetch_audio_from_youtube
        from config import load_config
        from main import _run_pipeline_sync

        expected = os.getenv("WORKER_AUTH_TOKEN", "")
        if expected and authorization != f"Bearer {expected}":
            raise HTTPException(status_code=401, detail="Unauthorized")

        # Hard cost guard: NEVER allow Lane 2 wishlist jobs on Modal Cloud GPU
        lane = int(payload.get("lane", 1))
        if lane != 1:
            raise HTTPException(
                status_code=400,
                detail="Modal Cloud GPU strictly processes Lane 1 urgent songs only.",
            )

        cfg = load_config()
        work_dir = cfg.temp_dir / f"modal_{uuid.uuid4().hex[:8]}"
        try:
            fetched = fetch_audio_from_youtube(
                payload["source_url"],
                work_dir,
                payload.get("title", ""),
                payload.get("artist", ""),
            )
            audio_format = payload.get("audio_format") or cfg.default_audio_format
            return _run_pipeline_sync(
                song_id=payload["song_id"],
                canonical_key=payload["canonical_key"],
                audio_path=fetched.audio_path,
                title=fetched.title,
                artist=fetched.artist,
                duration_sec=fetched.duration_sec,
                audio_format=audio_format,
                replace_existing=bool(payload.get("replace_existing", False)),
                lane=1,
                tier="modal",
            )
        finally:
            shutil.rmtree(work_dir, ignore_errors=True)
