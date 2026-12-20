"""Audio fetcher & metadata probe for local uploaded files or personal YouTube extraction."""

from __future__ import annotations

import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from config import resolve_binary

KARAOKE_KEYWORDS = (
    "คาราโอเกะ",
    "karaoke",
    "instrumental",
    "off vocal",
    "no vocal",
    "backing track",
    "minus one",
    "ดนตรีอย่างเดียว",
    "ไม่มีเสียงร้อง",
)


@dataclass
class FetchedAudio:
    audio_path: Path
    title: str
    artist: str
    duration_sec: float
    is_karaoke_direct: bool


def detect_karaoke_direct(title: str) -> bool:
    lower = title.lower()
    return any(keyword in lower for keyword in KARAOKE_KEYWORDS)


def parse_artist_title(raw_title: str) -> tuple[str, str]:
    cleaned = re.sub(
        r"\s*[\[(](official\s*m/?v|official\s*audio|official\s*video|lyrics?|mv|hd|4k|คาราโอเกะ)[\])]",
        "",
        raw_title,
        flags=re.IGNORECASE,
    ).strip()

    for sep in (" - ", " — ", " – ", " | "):
        if sep in cleaned:
            left, right = cleaned.split(sep, 1)
            return left.strip(), right.strip()
    return "", cleaned or raw_title


def probe_duration_sec(audio_path: Path) -> float:
    cmd = [
        resolve_binary("ffprobe"),
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "json",
        str(audio_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        return 0.0
    try:
        data = json.loads(res.stdout)
        return float(data.get("format", {}).get("duration", 0.0))
    except Exception:
        return 0.0


def fetch_audio_from_youtube(
    source_url: str,
    job_dir: Path,
    fallback_title: str = "",
    fallback_artist: str = "",
) -> FetchedAudio:
    """Downloads best audio track using yt-dlp (intended strictly for private/home personal use)."""
    job_dir.mkdir(parents=True, exist_ok=True)
    output_template = str(job_dir / "source.%(ext)s")

    cmd = [
        sys.executable,
        "-m",
        "yt_dlp",
        "--no-playlist",
        "-f",
        "bestaudio/best",
        "--extract-audio",
        "--audio-format",
        "wav",
        "--audio-quality",
        "0",
        "--print-json",
        "-o",
        output_template,
    ]
    node_bin = Path(resolve_binary("node"))
    cmd.extend(["--js-runtimes", f"node:{node_bin}" if node_bin.exists() else "node"])
    cmd.extend(["--remote-components", "ejs:github"])
    ffmpeg_bin = Path(resolve_binary("ffmpeg"))
    if ffmpeg_bin.exists():
        cmd.extend(["--ffmpeg-location", str(ffmpeg_bin.parent)])
    cmd.append(source_url)
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"yt-dlp failed ({res.returncode}): {res.stderr.strip()[:500]}")

    raw_title = fallback_title
    duration = 0.0
    for line in res.stdout.splitlines():
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                meta = json.loads(line)
                raw_title = meta.get("title") or raw_title
                duration = float(meta.get("duration") or 0.0)
            except Exception:
                pass

    wav_path = job_dir / "source.wav"
    if not wav_path.exists():
        candidates = list(job_dir.glob("source.*"))
        if not candidates:
            raise FileNotFoundError("yt-dlp did not produce an audio file")
        wav_path = candidates[0]

    if duration <= 0:
        duration = probe_duration_sec(wav_path)

    parsed_artist, parsed_title = parse_artist_title(raw_title or "Untitled")
    artist = fallback_artist or parsed_artist
    title = fallback_title or parsed_title

    return FetchedAudio(
        audio_path=wav_path,
        title=title,
        artist=artist,
        duration_sec=duration,
        is_karaoke_direct=detect_karaoke_direct(raw_title or title),
    )


def prepare_uploaded_audio(
    uploaded_path: Path,
    title: Optional[str] = None,
    artist: Optional[str] = None,
) -> FetchedAudio:
    duration = probe_duration_sec(uploaded_path)
    raw_name = title or uploaded_path.stem
    parsed_artist, parsed_title = parse_artist_title(raw_name)
    return FetchedAudio(
        audio_path=uploaded_path,
        title=title or parsed_title,
        artist=artist or parsed_artist,
        duration_sec=duration,
        is_karaoke_direct=detect_karaoke_direct(raw_name),
    )
