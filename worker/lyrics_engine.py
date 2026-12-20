"""3-Stage Lyrics Waterfall Engine + Automatic MV Story-Intro Alignment:
1) LRCLIB pre-synced LRC (instant, free, high accuracy)
   + Automatic MV intro shift via SponsorBlock `music_offtopic` OR Whisper vocal-onset detection
2) Plain lyrics fallback (LRCLIB plainLyrics / clean web extraction)
3) AI Forced Alignment / transcription on isolated `vocals.wav` stem (faster-whisper)
"""

from __future__ import annotations

import re
import urllib.parse
from typing import Any

import requests

from config import WorkerConfig

LRC_LINE_RE = re.compile(r"^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$")
WORD_TAG_RE = re.compile(r"<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>\s*([^<]+)")


def _ts_to_sec(minutes: str, seconds: str, frac: str | None) -> float:
    ms = 0.0
    if frac:
        ms = float(frac.ljust(3, "0")[:3]) / 1000.0
    return int(minutes) * 60.0 + int(seconds) + ms


def parse_lrc(lrc_text: str) -> list[dict[str, Any]]:
    lines: list[dict[str, Any]] = []
    for raw in lrc_text.splitlines():
        m = LRC_LINE_RE.match(raw.strip())
        if not m:
            continue
        start = _ts_to_sec(m.group(1), m.group(2), m.group(3))
        body = m.group(4).strip()
        if not body:
            continue

        words: list[dict[str, Any]] = []
        word_matches = list(WORD_TAG_RE.finditer(body))
        if word_matches:
            clean_parts: list[str] = []
            for wm in word_matches:
                w_start = _ts_to_sec(wm.group(1), wm.group(2), wm.group(3))
                w_text = wm.group(4).strip()
                clean_parts.append(w_text)
                words.append({"start": w_start, "end": w_start + 0.4, "text": w_text})
            for idx in range(len(words) - 1):
                words[idx]["end"] = words[idx + 1]["start"]
            text = " ".join(clean_parts)
        else:
            text = body

        lines.append({"start": start, "end": start + 4.0, "text": text, "words": words})

    lines.sort(key=lambda item: item["start"])
    for idx in range(len(lines) - 1):
        lines[idx]["end"] = max(lines[idx]["start"] + 0.5, lines[idx + 1]["start"])
    return lines


def shift_lyrics(lines: list[dict[str, Any]], delta_sec: float) -> list[dict[str, Any]]:
    if abs(delta_sec) < 0.05:
        return lines
    shifted: list[dict[str, Any]] = []
    for ln in lines:
        new_words = [
            {
                "start": round(max(0.0, float(w["start"]) + delta_sec), 3),
                "end": round(max(0.0, float(w["end"]) + delta_sec), 3),
                "text": w["text"],
            }
            for w in ln.get("words") or []
        ]
        shifted.append(
            {
                "start": round(max(0.0, float(ln["start"]) + delta_sec), 3),
                "end": round(max(0.0, float(ln["end"]) + delta_sec), 3),
                "text": ln["text"],
                "words": new_words,
            }
        )
    return shifted


def fetch_sponsorblock_intro_sec(youtube_id: str | None) -> float:
    if not youtube_id or not re.match(r"^[a-zA-Z0-9_-]{11}$", youtube_id):
        return 0.0
    try:
        url = (
            f"https://sponsor.ajay.app/api/skipSegments?videoID={youtube_id}"
            '&categories=["music_offtopic","intro"]'
        )
        res = requests.get(url, headers={"User-Agent": "BandBoxKaraoke/1.0"}, timeout=4)
        if res.status_code != 200:
            return 0.0
        segments = res.json()
        if not isinstance(segments, list):
            return 0.0
        for preferred in ("music_offtopic", "intro"):
            for seg in segments:
                bounds = seg.get("segment")
                if (
                    seg.get("category") == preferred
                    and isinstance(bounds, list)
                    and len(bounds) == 2
                    and bounds[0] <= 3
                    and bounds[1] > 3
                ):
                    return float(bounds[1])
    except Exception:
        pass
    return 0.0


def fetch_lrclib(
    title: str, artist: str = ""
) -> tuple[list[dict[str, Any]], str | None, float]:
    """Queries LRCLIB for synced lyrics first, returning (lines, plainLyrics, studioDurationSec)."""
    query = f"{artist} {title}".strip() if artist else title.strip()
    if not query:
        return [], None, 0.0

    url = f"https://lrclib.net/api/search?q={urllib.parse.quote(query)}"
    try:
        res = requests.get(url, headers={"User-Agent": "BandBoxKaraoke/1.0"}, timeout=8)
        if res.status_code != 200:
            return [], None, 0.0
        items = res.json()
        if not isinstance(items, list) or not items:
            return [], None, 0.0

        for item in items:
            synced = item.get("syncedLyrics")
            if synced:
                parsed = parse_lrc(synced)
                if parsed:
                    return parsed, item.get("plainLyrics"), float(item.get("duration") or 0.0)

        plain = items[0].get("plainLyrics")
        return [], plain, float(items[0].get("duration") or 0.0)
    except Exception:
        return [], None, 0.0


def detect_first_vocal_onset_sec(vocals_wav_path: str, config: WorkerConfig) -> float | None:
    """Uses faster-whisper VAD on isolated vocals stem to locate when singing actually starts in an MV."""
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        return None

    device = "cpu"
    try:
        import torch

        if torch.cuda.is_available():
            device = "cuda"
    except Exception:
        pass

    compute_type = config.whisper_compute_type if device == "cuda" else "int8"
    model = WhisperModel(config.whisper_model, device=device, compute_type=compute_type)
    try:
        segments, _ = model.transcribe(vocals_wav_path, vad_filter=True, word_timestamps=False)
        for seg in segments:
            if (seg.text or "").strip():
                return float(seg.start)
    finally:
        del model
    return None


def align_with_whisper_vocals(
    vocals_wav_path: str,
    config: WorkerConfig,
    plain_lyrics_hint: str | None = None,
) -> list[dict[str, Any]]:
    """Generates word-level karaoke timestamps from isolated vocals using faster-whisper."""
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        return []

    device = "cpu"
    try:
        import torch

        if torch.cuda.is_available():
            device = "cuda"
    except Exception:
        pass

    compute_type = config.whisper_compute_type if device == "cuda" else "int8"
    model = WhisperModel(config.whisper_model, device=device, compute_type=compute_type)
    initial_prompt = (plain_lyrics_hint or "")[:400] if plain_lyrics_hint else None

    segments, _info = model.transcribe(
        vocals_wav_path,
        word_timestamps=True,
        vad_filter=True,
        initial_prompt=initial_prompt,
    )

    lines: list[dict[str, Any]] = []
    for seg in segments:
        text = (seg.text or "").strip()
        if not text:
            continue
        words = []
        if getattr(seg, "words", None):
            for w in seg.words:
                w_text = (w.word or "").strip()
                if w_text:
                    words.append(
                        {
                            "start": round(float(w.start), 3),
                            "end": round(float(w.end), 3),
                            "text": w_text,
                        }
                    )
        lines.append(
            {
                "start": round(float(seg.start), 3),
                "end": round(float(seg.end), 3),
                "text": text,
                "words": words,
            }
        )

    del model
    return lines


def build_synced_lyrics(
    title: str,
    artist: str,
    vocals_wav_path: str | None,
    config: WorkerConfig,
    youtube_id: str | None = None,
    actual_duration_sec: float = 0.0,
) -> tuple[list[dict[str, Any]], str]:
    """Runs the 3-stage lyrics waterfall + automatic MV story-intro alignment."""
    synced_lines, plain_lyrics, studio_dur = fetch_lrclib(title, artist)
    if synced_lines:
        # 1. Exact MV story prologue shift via SponsorBlock (e.g. +27.39s for Official MVs)
        intro_sec = fetch_sponsorblock_intro_sec(youtube_id)
        if intro_sec > 3.0:
            return shift_lyrics(synced_lines, intro_sec), "lrclib"

        # 2. If MV duration differs significantly from studio duration (>8s), align using isolated vocals onset
        if (
            actual_duration_sec > 0
            and studio_dur > 0
            and abs(actual_duration_sec - studio_dur) > 8.0
            and vocals_wav_path
        ):
            vocal_start = detect_first_vocal_onset_sec(vocals_wav_path, config)
            if vocal_start is not None:
                delta = vocal_start - float(synced_lines[0]["start"])
                if -5.0 <= delta <= 120.0 and abs(delta) > 1.5:
                    return shift_lyrics(synced_lines, delta), "lrclib"

        return synced_lines, "lrclib"

    if vocals_wav_path:
        aligned = align_with_whisper_vocals(vocals_wav_path, config, plain_lyrics_hint=plain_lyrics)
        if aligned:
            return aligned, "web_whisper"

    if plain_lyrics:
        raw_lines = [ln.strip() for ln in plain_lyrics.splitlines() if ln.strip()]
        if raw_lines:
            fallback = [
                {"start": idx * 4.0, "end": (idx + 1) * 4.0, "text": ln, "words": []}
                for idx, ln in enumerate(raw_lines)
            ]
            return fallback, "lrclib"

    return [], "none"
