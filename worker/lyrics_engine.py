"""3-Stage Lyrics Waterfall Engine:
1) LRCLIB pre-synced LRC (instant, free, high accuracy)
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
            for idx, wm in enumerate(word_matches):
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


def fetch_lrclib(title: str, artist: str = "") -> tuple[list[dict[str, Any]], str | None]:
    """Queries LRCLIB for synced lyrics first, then plain lyrics."""
    query = f"{artist} {title}".strip() if artist else title.strip()
    if not query:
        return [], None

    url = f"https://lrclib.net/api/search?q={urllib.parse.quote(query)}"
    try:
        res = requests.get(url, headers={"User-Agent": "BandBoxKaraoke/1.0"}, timeout=8)
        if res.status_code != 200:
            return [], None
        items = res.json()
        if not isinstance(items, list) or not items:
            return [], None

        # Prefer first entry with syncedLyrics
        for item in items:
            synced = item.get("syncedLyrics")
            if synced:
                parsed = parse_lrc(synced)
                if parsed:
                    return parsed, item.get("plainLyrics")

        # Fallback: return plainLyrics from top match for AI alignment
        plain = items[0].get("plainLyrics")
        return [], plain
    except Exception:
        return [], None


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
) -> tuple[list[dict[str, Any]], str]:
    """Runs the 3-stage lyrics waterfall and returns (lines, source_label)."""
    synced_lines, plain_lyrics = fetch_lrclib(title, artist)
    if synced_lines:
        return synced_lines, "lrclib"

    if vocals_wav_path:
        aligned = align_with_whisper_vocals(vocals_wav_path, config, plain_lyrics_hint=plain_lyrics)
        if aligned:
            return aligned, "web_whisper"

    # Last fallback: evenly distribute plain lyrics if available so user still sees lyrics + can offset
    if plain_lyrics:
        raw_lines = [ln.strip() for ln in plain_lyrics.splitlines() if ln.strip()]
        if raw_lines:
            fallback = [
                {"start": idx * 4.0, "end": (idx + 1) * 4.0, "text": ln, "words": []}
                for idx, ln in enumerate(raw_lines)
            ]
            return fallback, "lrclib"

    return [], "none"
