"""3-Stage Lyrics Waterfall Engine + Automatic MV Story-Intro Alignment:
1) LRCLIB pre-synced LRC (instant, free, high accuracy)
   + Automatic MV intro shift via SponsorBlock `music_offtopic` OR Whisper vocal-onset detection
2) Plain lyrics fallback (LRCLIB plainLyrics / clean web extraction)
3) AI Forced Alignment / transcription on isolated `vocals.wav` stem (faster-whisper)
"""

from __future__ import annotations

import difflib
import os
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path
from typing import Any, Literal

import numpy as np
import requests

from config import WorkerConfig, resolve_binary
from lyrics_forced_align import align_lines_to_vocals

LRC_LINE_RE = re.compile(r"^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$")
WORD_TAG_RE = re.compile(r"<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>\s*([^<]+)")
BRACKET_NOISE_RE = re.compile(r"\s*[\[\(「『].*?[\]\)」』]")
LIVE_CONCERT_RE = re.compile(
    r"(?:\blive\b|\bconcert\b|คอนเสิร์ต|แสดงสด|ร้องสด|เล่นสด|\bacoustic\b|"
    r"piano\s*&\s*i|\bpiano\b|\bfancam\b|\bunofficial\b|\bcover\b|\bsession\b|\bunplugged\b|"
    r"\bfestival\b|\bstage\b|\btour\b|\bmedley\b|the\s+mask|the\s+voice|ห้องซ้อม|เปิดหมวก|"
    r"เรียบเรียง|เวอร์ชั่?น|\bversion\b|\bver\.?\b|\bremix\b|\brearrange|\bmashup\b|"
    r"\borchestra\b|\bsymphony\b|\bjazz\b|\blo-?fi\b|\bslowed\b|sped\s*up)",
    re.IGNORECASE,
)
NORM_KEEP_RE = re.compile(r"[^\u0E00-\u0E7Fa-z0-9]+")
_THAI_TONE_RE = re.compile(r"[\u0E48-\u0E4C]")
_PUNCT_SPLIT_RE = re.compile(r"[\s,.;:!?~♪♫\-_/\"'()\[\]「」『』]+")

# Pure vocalizations / hype cries / melisma ad-libs (never real lyric lines)
_ALWAYS_ADLIB_TOKENS = {
    # Thai (after tone-mark removal & consecutive-char collapse)
    "โว", "โวว", "โอ", "โอว", "เฮ", "เฮฮ", "ฮฮ", "เย", "เยฮ", "อู", "อูว",
    "ฮู", "ฮูว", "ฮา", "ฮะ", "วู", "วูว", "วาว", "อืม", "อือ", "เออ",
    "โฮ", "โฮว", "โย", "โยว", "อะ", "อึ", "หือ", "หืม", "เหอ", "เหย",
    # English (after consecutive-letter collapse)
    "woah", "whoa", "woa", "woh", "oh", "o", "ah", "a", "uh", "u",
    "yeah", "yeh", "ya", "yah", "hey", "he", "yo", "wo", "woo", "hoo",
    "hu", "huh", "hm", "m", "ha", "hah", "ooh", "aah", "aye", "ay",
}
_REPEAT_ONLY_ADLIB_TOKENS = {"ลา", "นา", "ดา", "อา", "la", "na", "da", "ba", "do", "du", "pa"}

_STRONG_BANTER_PATTERNS = [
    re.compile(p, re.IGNORECASE)
    for p in (
        r"สวัสดี\s*ครับ",
        r"สวัสดี\s*ค่ะ",
        r"พวกเรา\s*วง",
        r"วงดนตรี",
        r"น้องใหม่",
        r"ชื่อ\s*วง\s*ว่า",
        r"ขอ\s*เสียง\s*(?:หน่อย|ปรบมือ|กรี๊ด|ดัง)",
        r"ปรบมือ\s*(?:ให้|หน่อย|ดัง)",
        r"ยกมือ\s*ขึ้น",
        r"ร้อง\s*(?:ตาม|ด้วยกัน|พร้อมกัน)",
        r"เพลง\s*(?:ต่อไป|ถัดไป|นี้|สุดท้าย|แรก)",
        r"ขอบคุณ\s*(?:ครับ|ค่ะ|ทุก\s*คน|ทุก\s*ท่าน)",
        r"ขอบคุณ\s*มาก\s*(?:ครับ|ค่ะ)",
        r"เจอกัน\s*(?:ใหม่|ครั้งหน้า)",
        r"สนุก\s*(?:มั้ย|ไหม|กัน)",
        r"พร้อม\s*(?:มั้ย|ไหม|หรือยัง|รึยัง)",
        r"เช็ก\s*เสียง",
        r"ซาวด์\s*เช็ก",
        r"แนะนำ\s*ตัว",
        r"\bladies\s+and\s+gentlemen\b",
        r"\bmake\s+some\s+noise\b",
        r"\bput\s+your\s+hands\s+up\b",
        r"\bsing\s+(?:it\s+)?with\s+me\b",
        r"\bthank\s+you\s+(?:so\s+much|everybody|everyone|guys)\b",
        r"\bhow\s+(?:are\s+)?you\s+doing\b",
        r"\bare\s+you\s+ready\b",
        r"\bgive\s+it\s+up\s+for\b",
        r"\bnext\s+song\b",
        r"\bwe\s+are\s+the\s+band\b",
        r"\bclap\s+your\s+hands\b",
    )
]

_SOFT_BANTER_PATTERNS = [
    re.compile(p, re.IGNORECASE)
    for p in (
        r"ครับผม",
        r"นะครับ",
        r"นะคะ",
        r"ขอบคุณ",
        r"สวัสดี",
        r"ทุกคน",
        r"ทุกท่าน",
        r"(?:^|\s)1\s*2\s*3(?:\s|$)",
        r"หนึ่ง\s*สอง\s*สาม",
    )
]


def _collapse_adlib_token(tok: str) -> tuple[str, bool]:
    """Normalizes an elongated vocalization token -> (collapsed_base, was_elongated)."""
    raw = tok.strip().lower().replace("ๆ", "")
    if not raw:
        return "", False
    # Elongated if any char repeats 3+ times or Thai/Latin vowel/consonant repeats
    was_elongated = bool(re.search(r"(.)\1{2,}", raw)) or "ๆ" in tok
    no_tone = _THAI_TONE_RE.sub("", raw)
    collapsed = re.sub(r"(.)\1+", r"\1", no_tone)
    return collapsed, was_elongated


def _is_vocalization_or_adlib(text: str) -> bool:
    """Returns True when text consists purely of vocalizations/hype cries (e.g. โว้ววววว, เฮฮฮฮ้, Woah oh oh)."""
    cleaned = BRACKET_NOISE_RE.sub(" ", (text or "").strip())
    if not cleaned:
        return True
    tokens = [t for t in _PUNCT_SPLIT_RE.split(cleaned) if t]
    if not tokens:
        return True

    # Also support joined Thai cries like "โว้ววววเฮ้" by checking token-by-token
    adlib_count = 0
    repeat_only_count = 0
    for tok in tokens:
        base, was_elongated = _collapse_adlib_token(tok)
        if not base:
            continue
        if base in _ALWAYS_ADLIB_TOKENS:
            adlib_count += 1
            continue
        if base in _REPEAT_ONLY_ADLIB_TOKENS:
            if was_elongated or len(tokens) >= 2:
                repeat_only_count += 1
                continue
            return False
        # Handle compound joined vocalizations without spaces (e.g. "โว้วววเฮ้", "อูวววอาาา")
        if len(base) <= 8:
            rem = base
            matched_compound = True
            while rem:
                found_piece = None
                for piece in sorted(_ALWAYS_ADLIB_TOKENS | _REPEAT_ONLY_ADLIB_TOKENS, key=len, reverse=True):
                    if len(piece) >= 2 and rem.startswith(piece):
                        found_piece = piece
                        break
                if not found_piece:
                    matched_compound = False
                    break
                rem = rem[len(found_piece) :]
            if matched_compound and base != "":
                adlib_count += 1
                continue
        return False

    return (adlib_count + repeat_only_count) > 0


def _is_stage_banter(text: str, sing_ratio: float = 0.0, strong_only: bool = False) -> bool:
    """Detects live concert MC talk / band introductions / crowd hype so it can be cut from lyrics & vocals."""
    cleaned = (text or "").strip()
    if not cleaned:
        return False

    for pat in _STRONG_BANTER_PATTERNS:
        if pat.search(cleaned):
            # Guard against ultra-short sung hooks that happen to share a word at very high sing ratio
            if sing_ratio >= 0.72 and len(_norm_lyric_text(cleaned)) < 10:
                continue
            return True

    if not strong_only and sing_ratio < 0.35:
        for pat in _SOFT_BANTER_PATTERNS:
            if pat.search(cleaned):
                return True

    return False


def mute_audio_spans(
    input_wav: Path,
    output_wav: Path,
    spans: list[tuple[float, float]],
    fade_sec: float = 0.06,
) -> int:
    """Smoothly fades out verified MC banter `(start, end)` spans in a WAV file with cosine ramps.

    Writes atomically (safe when `output_wav == input_wav`) and returns the number of muted spans.
    """
    if not spans:
        return 0
    import soundfile as sf

    data, sr = sf.read(str(input_wav), dtype="float32")
    if sr <= 0 or len(data) == 0:
        return 0
    dur = len(data) / float(sr)

    # Sort & merge overlapping or closely adjacent spans (gap <= 0.25s)
    cleaned: list[tuple[float, float]] = []
    for raw_st, raw_en in sorted(spans, key=lambda x: float(x[0])):
        st = max(0.0, min(dur, float(raw_st)))
        en = max(st, min(dur, float(raw_en)))
        if en - st < 0.25:
            continue
        if cleaned and st <= cleaned[-1][1] + 0.25:
            cleaned[-1] = (cleaned[-1][0], max(cleaned[-1][1], en))
        else:
            cleaned.append((st, en))

    if not cleaned:
        return 0

    gain = np.ones(len(data), dtype=np.float32)
    for st, en in cleaned:
        eff_fade = min(max(0.005, float(fade_sec)), (en - st) * 0.4)
        i_st = max(0, int(round(st * sr)))
        i_en = min(len(data), int(round(en * sr)))
        fade_samples = max(1, int(round(eff_fade * sr)))

        fo_end = min(i_en, i_st + fade_samples)
        fi_start = max(fo_end, i_en - fade_samples)

        if fo_end > i_st:
            t_out = np.linspace(0.0, 1.0, fo_end - i_st, dtype=np.float32)
            ramp_out = 0.5 * (1.0 + np.cos(np.pi * t_out))
            gain[i_st:fo_end] = np.minimum(gain[i_st:fo_end], ramp_out)
        if fi_start > fo_end:
            gain[fo_end:fi_start] = 0.0
        if i_en > fi_start:
            t_in = np.linspace(0.0, 1.0, i_en - fi_start, dtype=np.float32)
            ramp_in = 0.5 * (1.0 - np.cos(np.pi * t_in))
            gain[fi_start:i_en] = np.minimum(gain[fi_start:i_en], ramp_in)

    if data.ndim > 1:
        muted = data * gain[:, None]
    else:
        muted = data * gain

    output_wav.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_wav.with_name(output_wav.name + ".mute_part.wav")
    try:
        sf.write(str(tmp_path), np.clip(muted, -1.0, 1.0), sr, subtype="PCM_16")
        os.replace(tmp_path, output_wav)
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise
    return len(cleaned)


def is_likely_live_or_unofficial(
    title: str,
    artist: str = "",
    actual_duration_sec: float = 0.0,
    studio_duration_sec: float = 0.0,
) -> bool:
    """Detects concert/live/rearranged/acoustic/unofficial clips where studio LRC drifts."""
    combined = f"{title or ''} {artist or ''}"
    if LIVE_CONCERT_RE.search(combined):
        return True
    if actual_duration_sec > 0 and studio_duration_sec > 0:
        if abs(float(actual_duration_sec) - float(studio_duration_sec)) > 12.0:
            return True
    return False


def format_synced_lyrics_to_lrc(lines: list[dict[str, Any]]) -> str:
    """Formats synced lyric lines into standard `.lrc` format (`[MM:SS.cc]text`)."""
    out: list[str] = []
    for ln in lines or []:
        text = str(ln.get("text") or "").strip()
        if not text:
            continue
        sec = max(0.0, float(ln.get("start") or 0.0))
        total_cs = int(round(sec * 100.0))
        mins = total_cs // 6000
        secs = (total_cs % 6000) // 100
        cs = total_cs % 100
        out.append(f"[{mins:02d}:{secs:02d}.{cs:02d}]{text}")
    return "\n".join(out) + ("\n" if out else "")


def _detect_primary_language(text: str) -> str | None:
    if not text:
        return None
    thai_chars = sum(1 for ch in text if "\u0E00" <= ch <= "\u0E7F")
    latin_chars = sum(1 for ch in text if ("a" <= ch.lower() <= "z"))
    total_alpha = thai_chars + latin_chars
    if thai_chars >= 10 or (total_alpha > 0 and thai_chars / float(total_alpha) >= 0.20):
        return "th"
    return None


def _norm_lyric_text(text: str) -> str:
    cleaned = BRACKET_NOISE_RE.sub(" ", (text or "").lower())
    return NORM_KEEP_RE.sub("", cleaned)


def _char_bigrams(s: str) -> set[str]:
    if len(s) < 2:
        return {s} if s else set()
    return {s[i : i + 2] for i in range(len(s) - 1)}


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
        gap = lines[idx + 1]["start"] - lines[idx]["start"]
        if gap > 9.0:
            est_dur = max(3.5, min(8.5, len(lines[idx]["text"]) * 0.22))
            lines[idx]["end"] = min(lines[idx + 1]["start"], lines[idx]["start"] + est_dur)
        else:
            lines[idx]["end"] = max(lines[idx]["start"] + 0.5, lines[idx + 1]["start"])
    return lines


def parse_custom_lyrics(raw_text: str) -> list[dict[str, Any]]:
    """Parses user-provided per-song lyrics (either LRC with [MM:SS] tags or plain text lines)."""
    text = (raw_text or "").strip()
    if not text:
        return []
    parsed_lrc = parse_lrc(text)
    if parsed_lrc:
        return parsed_lrc
    raw_lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return [
        {"start": idx * 4.0, "end": (idx + 1) * 4.0, "text": txt, "words": []}
        for idx, txt in enumerate(raw_lines)
    ]


def _read_mono_audio(path: str) -> tuple[np.ndarray, int]:
    """Reads an audio stem (WAV/FLAC/Opus) as float32 mono, with FFmpeg fallback."""
    try:
        import soundfile as sf

        data, sr = sf.read(path, dtype="float32")
        mono = data.mean(axis=1) if data.ndim > 1 else data
        return mono.astype(np.float32, copy=False), int(sr)
    except Exception:
        return _load_mono_16k_float32(path), 16000


def _compute_stem_envelopes(
    vocals_path: str,
    inst_paths: list[str] | None = None,
    fps: int = 20,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, float, int]:
    """Computes 20 Hz vocal + instrumental RMS envelopes and an instrumental-gated singing mask.

    Dry spoken MV prologues have vocal energy while guitar/drums/others are silent (inst ~ 0),
    so gating singing by local instrumental presence (±4s window) filters out opening drama speech.
    """
    voc, sr = _read_mono_audio(vocals_path)
    dur_sec = float(len(voc)) / float(sr) if sr > 0 else 0.0
    hop = max(1, sr // fps)
    n = len(voc) // hop
    if n <= 0:
        empty = np.zeros(0, dtype=bool)
        empty_f = np.zeros(0, dtype=np.float32)
        return empty, empty_f, empty_f, dur_sec, fps

    v_rms = np.sqrt(np.mean(voc[: n * hop].reshape(n, hop) ** 2, axis=1)).astype(np.float32)

    i_rms = np.zeros(n, dtype=np.float32)
    valid_inst = [p for p in (inst_paths or []) if p]
    if valid_inst:
        inst_accum = np.zeros(n * hop, dtype=np.float32)
        loaded_any = False
        for ipath in valid_inst:
            try:
                d, d_sr = _read_mono_audio(ipath)
                if d_sr != sr and d_sr > 0:
                    d_hop = max(1, d_sr // fps)
                    d_n = min(n, len(d) // d_hop)
                    if d_n > 0:
                        i_rms[:d_n] += np.sqrt(
                            np.mean(d[: d_n * d_hop].reshape(d_n, d_hop) ** 2, axis=1)
                        ).astype(np.float32)
                        loaded_any = True
                else:
                    m = min(len(inst_accum), len(d))
                    if m > 0:
                        inst_accum[:m] += np.abs(d[:m])
                        loaded_any = True
            except Exception:
                continue
        if loaded_any and float(inst_accum.max()) > 0.0:
            i_rms += np.sqrt(np.mean(inst_accum.reshape(n, hop) ** 2, axis=1)).astype(np.float32)

    v_nz = v_rms[v_rms > 0.003]
    v_thr = max(0.012, float(np.percentile(v_nz, 85)) * 0.14) if len(v_nz) > 0 else 0.015

    i_nz = i_rms[i_rms > 0.003]
    has_instruments = len(i_nz) > 0 and float(np.percentile(i_nz, 80)) >= 0.015
    if has_instruments:
        i_thr = max(0.015, float(np.percentile(i_nz, 80)) * 0.08)
        win = fps * 4  # ±4s instrumental neighborhood
        # Fast sliding-window max using padded chunks / prefix-suffix trick
        pad_l = win
        pad_r = win
        padded = np.pad(i_rms, (pad_l, pad_r), mode="constant", constant_values=0.0)
        k = 2 * win + 1
        # Sliding max via stride_tricks (exact, vectorized, ~1ms for 6000 frames)
        from numpy.lib.stride_tricks import sliding_window_view

        i_local = sliding_window_view(padded, k).max(axis=1)
        sing = (v_rms > v_thr) & (i_local > i_thr)
    else:
        # Pure a cappella track fallback
        sing = v_rms > v_thr

    # Close brief consonant/breath gaps <= 0.25s (5 frames) inside phrases
    clean = sing.copy()
    idx = 0
    while idx < n:
        if not clean[idx]:
            j = idx
            while j < n and not clean[j]:
                j += 1
            if idx > 0 and j < n and (j - idx) <= 5:
                clean[idx:j] = True
            idx = j
        else:
            idx += 1

    return clean, v_rms, i_rms, dur_sec, fps


def _detect_music_start_sec(i_rms: np.ndarray, fps: int) -> float:
    """Finds first sustained instrumental activity (>= 1.5s) to skip dry spoken MV prologues."""
    if len(i_rms) == 0:
        return 0.0
    i_nz = i_rms[i_rms > 0.003]
    if len(i_nz) == 0 or float(np.percentile(i_nz, 80)) < 0.015:
        return 0.0
    i_thr = max(0.015, float(np.percentile(i_nz, 80)) * 0.08)
    active = i_rms > i_thr
    run = 0
    needed = max(1, int(fps * 1.5))
    for idx, flag in enumerate(active):
        if flag:
            run += 1
            if run >= needed:
                return max(0.0, (idx - needed + 1) / float(fps))
        else:
            run = 0
    return 0.0


def _snap_line_boundaries_to_sing_mask(
    lines: list[dict[str, Any]],
    sing: np.ndarray,
    fps: int,
    max_dur: float,
    snap_starts: bool = True,
) -> list[dict[str, Any]]:
    """Snaps line ends (and post-break starts) to real vocal activity in `sing`."""
    n = len(sing)
    if n == 0 or not lines:
        return lines

    filtered = [ln for ln in lines if max_dur <= 0 or float(ln["start"]) < max_dur - 0.5]
    if not filtered:
        return lines

    snapped: list[dict[str, Any]] = []
    for idx, ln in enumerate(filtered):
        ast = max(0.0, float(ln["start"]))
        if idx + 1 < len(filtered):
            anxt = max(ast + 0.4, float(filtered[idx + 1]["start"]))
        else:
            anxt = min(max_dur, ast + 6.0) if max_dur > 0 else ast + 6.0

        gap_before = (ast - snapped[-1]["end"]) if snapped else 99.0
        real_start = ast

        # Gently snap line start to actual vocal onset after instrumental breaks or on line 0
        if snap_starts and (idx == 0 or gap_before >= 2.0):
            s0 = max(0, int(round((ast - 0.6) * fps)))
            s1 = min(n, int(round(min(anxt - 0.2, ast + 1.0) * fps)))
            if s1 > s0:
                window = sing[s0:s1]
                run = 0
                for k, flag in enumerate(window):
                    if flag:
                        run += 1
                        if run >= 5:  # >= 0.25s real vocal onset
                            cand_start = (s0 + k - 4) / float(fps)
                            if not snapped or cand_start >= snapped[-1]["end"] - 0.05:
                                real_start = cand_start
                            break
                    else:
                        run = 0

        # Trim trailing instrumental silence from line end without stretching across solos/bleed
        max_line_span = max(4.5, len(ln["text"]) * 0.34)
        search_end = min(max(real_start + 0.4, anxt - 0.1), real_start + max_line_span)
        i0 = max(0, int(round(real_start * fps)))
        i1 = min(n, int(round(search_end * fps)))
        real_end = min(anxt, real_start + max_line_span, max(real_start + 0.4, float(ln.get("end", anxt))))

        if i1 > i0:
            seg = sing[i0:i1]
            if seg.any():
                first_on = int(np.argmax(seg))
                # Forward scan: stop search window if a massive solo silence (>= 3.5s = 70 frames) starts after singing
                sung_frames = 0
                silent_run = 0
                upper_bound = len(seg)
                for k in range(first_on, len(seg)):
                    if seg[k]:
                        sung_frames += 1
                        silent_run = 0
                    else:
                        silent_run += 1
                        if sung_frames >= 8 and silent_run >= 70:
                            upper_bound = k - silent_run + 1
                            break

                # Backward scan within [first_on, upper_bound): find last real vocal burst (>= 0.30s = 6 frames)
                last_burst_end: int | None = None
                run_len = 0
                burst_end_idx = upper_bound - 1
                for k in range(upper_bound - 1, first_on - 1, -1):
                    if seg[k]:
                        if run_len == 0:
                            burst_end_idx = k
                        run_len += 1
                        if run_len >= 6:
                            last_burst_end = burst_end_idx
                            break
                    else:
                        run_len = 0

                if last_burst_end is None:
                    # Short sung syllable (< 0.30s): fall back to last active frame before upper_bound
                    active_indices = np.flatnonzero(seg[:upper_bound])
                    if len(active_indices) > 0:
                        last_burst_end = int(active_indices[-1])

                if last_burst_end is not None:
                    cand_end = (i0 + last_burst_end + 3) / float(fps)  # +0.15s breath tail
                    real_end = min(anxt - 0.05 if idx + 1 < len(filtered) else max_dur or anxt, cand_end)
                    real_end = max(real_start + 0.4, real_end)
            else:
                # No vocal energy detected inside this window: cap cleanly so it never crawls across a solo
                est_dur = max(2.5, min(6.5, len(ln["text"]) * 0.2))
                real_end = min(anxt, real_start + est_dur)

        words = []
        for w in ln.get("words") or []:
            ws = max(real_start, min(real_end - 0.05, float(w["start"])))
            we = max(ws + 0.05, min(real_end, float(w["end"])))
            words.append({"start": round(ws, 3), "end": round(we, 3), "text": w["text"]})

        snapped.append(
            {
                "start": round(real_start, 3),
                "end": round(real_end, 3),
                "text": ln["text"],
                "words": words,
            }
        )

    return snapped


def _align_lyrics_to_vocal_waveform_scored(
    lines: list[dict[str, Any]],
    vocals_wav_path: str,
    inst_paths: list[str] | None = None,
    actual_duration_sec: float = 0.0,
) -> tuple[list[dict[str, Any]], float]:
    """Aligns LRCLIB synced lyrics directly to the separated 4-stem waveforms (10-40ms accuracy).

    Returns (aligned_lines, confidence_score in [0.0, 1.0]) where confidence measures
    what fraction of shifted lyric lines genuinely overlap active singing energy.
    """
    if not lines:
        return lines, 0.0

    sing, _v_rms, _i_rms, wav_dur, fps = _compute_stem_envelopes(
        vocals_wav_path, inst_paths=inst_paths, fps=20
    )
    n = len(sing)
    max_dur = actual_duration_sec if actual_duration_sec > 0 else wav_dur
    if n < fps * 10 or not sing.any():
        return lines, 0.0

    # Stage 1: Coarse full-song cross-correlation over [-90s, +150s] at 0.1s step
    lrc_dur = max(fps * 10, int((float(lines[-1]["start"]) + 10.0) * fps))
    tmpl = np.full(lrc_dur, -0.6, dtype=np.float32)
    for idx, ln in enumerate(lines):
        st = float(ln["start"])
        nxt = float(lines[idx + 1]["start"]) if idx + 1 < len(lines) else st + 4.0
        est = min(max(0.5, nxt - st), max(1.2, min(6.0, len(ln["text"]) * 0.16)))
        a = max(0, int(st * fps))
        b = min(lrc_dur, int((st + est) * fps))
        if b > a:
            tmpl[a:b] = 1.0

    sig = np.where(sing, 1.0, -0.6).astype(np.float32)
    best_score = -1e12
    coarse_d = 0.0
    for d_f in range(-90 * fps, 150 * fps, 2):
        a_s = max(0, d_f)
        a_t = max(0, -d_f)
        overlap = min(len(sig) - a_s, len(tmpl) - a_t)
        if overlap < 20 * fps:
            continue
        score = float(np.dot(sig[a_s : a_s + overlap], tmpl[a_t : a_t + overlap]))
        if score > best_score:
            best_score = score
            coarse_d = d_f / float(fps)

    # Stage 2: Fine onset-edge lock (±2.5s at 0.05s precision)
    # Require sustained singing (>= 0.55s within 0.90s) so short isolated hype cries ("โว้ว!", "เฮ้!")
    # before verse 1 never steal the first line's onset anchor.
    edges: list[float] = []
    for k in range(30, n - 18):
        if sing[k] and not sing[k - 1]:
            if not sing[max(0, k - 30) : k].any() and int(sing[k : k + 18].sum()) >= 11:
                edges.append(k / float(fps))

    anchors: list[float] = [float(lines[0]["start"])]
    for idx in range(1, len(lines)):
        if float(lines[idx]["start"]) - float(lines[idx - 1]["start"]) >= 5.0:
            anchors.append(float(lines[idx]["start"]))

    best_fine_score = -1e12
    fine_d = coarse_d
    for step in range(-50, 51):
        cand = coarse_d + step * 0.05
        edge_score = 0.0
        if edges:
            for anc in anchors:
                t_anc = anc + cand
                dist = min(abs(t_anc - e) for e in edges)
                if dist < 1.2:
                    edge_score += (1.2 - dist) * 40.0
        d_f = int(round(cand * fps))
        a_s = max(0, d_f)
        a_t = max(0, -d_f)
        overlap = min(len(sig) - a_s, len(tmpl) - a_t)
        cov = float(np.dot(sig[a_s : a_s + overlap], tmpl[a_t : a_t + overlap])) if overlap > 0 else 0.0
        total = edge_score + cov * 0.15
        if total > best_fine_score:
            best_fine_score = total
            fine_d = cand

    shifted = shift_lyrics(lines, fine_d)

    # Measure how many shifted lines actually hit vocal activity (detects mid-song concert drift)
    hit_count = 0
    total_checked = 0
    for ln in shifted:
        st = float(ln["start"])
        if max_dur > 0 and st >= max_dur - 0.5:
            continue
        total_checked += 1
        en = min(max_dur if max_dur > 0 else st + 4.0, max(st + 0.6, min(float(ln["end"]), st + 4.0)))
        i0 = max(0, int(round(st * fps)))
        i1 = min(n, int(round(en * fps)))
        if i1 > i0 and float(sing[i0:i1].mean()) >= 0.20:
            hit_count += 1
    confidence = (hit_count / float(total_checked)) if total_checked > 0 else 0.0

    snapped = _snap_line_boundaries_to_sing_mask(shifted, sing, fps, max_dur, snap_starts=True)
    return snapped, confidence


def align_lyrics_to_vocal_waveform(
    lines: list[dict[str, Any]],
    vocals_wav_path: str,
    inst_paths: list[str] | None = None,
    actual_duration_sec: float = 0.0,
) -> list[dict[str, Any]]:
    aligned, _conf = _align_lyrics_to_vocal_waveform_scored(
        lines,
        vocals_wav_path,
        inst_paths=inst_paths,
        actual_duration_sec=actual_duration_sec,
    )
    return aligned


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


def _clean_search_term(text: str) -> str:
    cleaned = BRACKET_NOISE_RE.sub(" ", text or "")
    return re.sub(r"\s+", " ", cleaned).strip()


def _query_lrclib_once(query: str) -> tuple[list[dict[str, Any]], str | None, float]:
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


def fetch_lrclib(
    title: str, artist: str = ""
) -> tuple[list[dict[str, Any]], str | None, float]:
    """Queries LRCLIB for synced lyrics first, returning (lines, plainLyrics, studioDurationSec)."""
    clean_title = _clean_search_term(title)
    clean_artist = _clean_search_term(artist)
    queries: list[str] = []
    if clean_artist and clean_title:
        queries.append(f"{clean_artist} {clean_title}")
    if clean_title:
        queries.append(clean_title)

    plain_fallback: str | None = None
    dur_fallback = 0.0
    for q in queries:
        lines, plain, dur = _query_lrclib_once(q)
        if lines:
            return lines, plain, dur
        if plain and not plain_fallback:
            plain_fallback = plain
            dur_fallback = dur

    return [], plain_fallback, dur_fallback


def _load_mono_16k_float32(audio_path: str) -> np.ndarray:
    """Decodes audio to 16 kHz mono float32 PCM via FFmpeg, bypassing PyAV/faster-whisper incompatibilities."""
    cmd = [
        resolve_binary("ffmpeg"),
        "-v",
        "error",
        "-i",
        audio_path,
        "-f",
        "f32le",
        "-ac",
        "1",
        "-ar",
        "16000",
        "pipe:1",
    ]
    res = subprocess.run(cmd, capture_output=True, check=False)
    if res.returncode != 0 or not res.stdout:
        err = res.stderr.decode("utf-8", errors="ignore").strip()[:300]
        raise RuntimeError(f"FFmpeg 16k decode failed ({res.returncode}): {err}")
    return np.frombuffer(res.stdout, dtype=np.float32).copy()


def _is_missing_local_model_error(exc: Exception) -> bool:
    """Returns True when an exception indicates a model is not yet cached locally (vs CUDA/GPU error)."""
    if isinstance(exc, FileNotFoundError):
        return True
    mro_names = {cls.__name__ for cls in type(exc).__mro__}
    if mro_names & {"LocalEntryNotFoundError", "EntryNotFoundError", "RepositoryNotFoundError"}:
        return True
    msg = str(exc).lower()
    if any(gpu_tok in msg for gpu_tok in ("cuda", "cublas", "cudnn", "out of memory", "compute type")):
        return False
    if isinstance(exc, (OSError, ValueError, RuntimeError)):
        return any(
            tok in msg
            for tok in (
                "local",
                "not found",
                "cannot find",
                "offline",
                "does not exist",
                "no such file",
                "unable to open file",
                "cached",
                "snapshot",
            )
        )
    return False


def _create_whisper_model(
    config: WorkerConfig,
    force_cpu: bool = False,
    model_override: str | None = None,
):
    from faster_whisper import WhisperModel

    model_name = (model_override or config.whisper_model or "small").strip()
    hf_home = Path(config.cache_dir) / "huggingface"
    download_root = hf_home / "hub"
    download_root.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("HF_HOME", str(hf_home))

    def _load_on_device(target_device: str, target_compute: str):
        try:
            model = WhisperModel(
                model_name,
                device=target_device,
                compute_type=target_compute,
                download_root=str(download_root),
                local_files_only=True,
            )
            print(
                f"[whisper] Loaded model '{model_name}' from local PC cache (offline, {target_device}/{target_compute})",
                file=sys.stderr,
                flush=True,
            )
            return model
        except Exception as exc:
            if not _is_missing_local_model_error(exc):
                raise
            print(
                f"[whisper] Model '{model_name}' not found locally; performing one-time download to {download_root}...",
                file=sys.stderr,
                flush=True,
            )
            return WhisperModel(
                model_name,
                device=target_device,
                compute_type=target_compute,
                download_root=str(download_root),
                local_files_only=False,
            )

    device = "cpu"
    if not force_cpu:
        try:
            import torch

            if torch.cuda.is_available():
                device = "cuda"
        except Exception:
            device = "cpu"

    if device == "cuda":
        try:
            return _load_on_device("cuda", config.whisper_compute_type), "cuda"
        except Exception as exc:
            print(
                f"[WARN] Whisper CUDA init ({model_name}) failed, falling back to CPU int8: {exc}",
                file=sys.stderr,
                flush=True,
            )

    return _load_on_device("cpu", "int8"), "cpu"


def detect_first_vocal_onset_sec(vocals_wav_path: str, config: WorkerConfig) -> float | None:
    """Uses faster-whisper VAD on isolated vocals stem to locate when singing actually starts in an MV."""
    try:
        audio_16k = _load_mono_16k_float32(vocals_wav_path)
    except Exception as exc:
        print(f"[WARN] Vocal onset decode failed: {exc}", file=sys.stderr, flush=True)
        return None

    for force_cpu in (False, True):
        model = None
        used_device = "cpu"
        try:
            model, used_device = _create_whisper_model(config, force_cpu=force_cpu)
            segments, _ = model.transcribe(audio_16k, vad_filter=True, word_timestamps=False)
            for seg in segments:
                if (seg.text or "").strip():
                    return float(seg.start)
            return None
        except Exception as exc:
            print(
                f"[WARN] Whisper onset detection failed on {used_device}: {exc}",
                file=sys.stderr,
                flush=True,
            )
            if used_device == "cpu" or force_cpu:
                return None
        finally:
            if model is not None:
                del model
    return None


def align_with_whisper_vocals(
    vocals_wav_path: str,
    config: WorkerConfig,
    plain_lyrics_hint: str | None = None,
    start_offset_sec: float = 0.0,
) -> list[dict[str, Any]]:
    """Generates word-level karaoke timestamps from isolated vocals using faster-whisper."""
    try:
        audio_16k = _load_mono_16k_float32(vocals_wav_path)
    except Exception as exc:
        print(f"[WARN] Whisper audio decode failed: {exc}", file=sys.stderr, flush=True)
        return []

    offset = max(0.0, float(start_offset_sec))
    start_sample = int(offset * 16000)
    if 0 < start_sample < len(audio_16k) - 16000:
        audio_16k = audio_16k[start_sample:]
    else:
        offset = 0.0

    initial_prompt = (plain_lyrics_hint or "")[:400] if plain_lyrics_hint else None

    for force_cpu in (False, True):
        model = None
        used_device = "cpu"
        try:
            model, used_device = _create_whisper_model(config, force_cpu=force_cpu)
            segments, _info = model.transcribe(
                audio_16k,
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
                                    "start": round(float(w.start) + offset, 3),
                                    "end": round(float(w.end) + offset, 3),
                                    "text": w_text,
                                }
                            )
                lines.append(
                    {
                        "start": round(float(seg.start) + offset, 3),
                        "end": round(float(seg.end) + offset, 3),
                        "text": text,
                        "words": words,
                    }
                )
            return lines
        except Exception as exc:
            print(
                f"[WARN] Whisper transcription failed on {used_device}: {exc}",
                file=sys.stderr,
                flush=True,
            )
            if used_device == "cpu" or force_cpu:
                return []
        finally:
            if model is not None:
                del model
    return []


def _release_whisper_cuda() -> None:
    try:
        import gc
        import torch

        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _transcribe_vocals_words(
    vocals_wav_path: str,
    config: WorkerConfig,
    language_hint: str | None = None,
    initial_prompt: str | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Transcribes isolated vocals stem with `large-v3-turbo` (falling back to `small`) and word timestamps.

    Safe on GTX 1060 6GB (`int8` uses ~1.5 GB VRAM and frees VRAM immediately on exit).
    """
    try:
        audio_16k = _load_mono_16k_float32(vocals_wav_path)
    except Exception as exc:
        print(f"[WARN] Concert Whisper audio decode failed: {exc}", file=sys.stderr, flush=True)
        return [], []

    prompt = (initial_prompt or "").strip()[:240] or None
    preferred_model = getattr(config, "concert_whisper_model", None) or config.whisper_model
    attempts: list[tuple[str, bool]] = [(preferred_model, False)]
    if preferred_model != config.whisper_model:
        attempts.append((config.whisper_model, False))
    attempts.append((config.whisper_model, True))

    for model_name, force_cpu in attempts:
        model = None
        used_device = "cpu"
        try:
            model, used_device = _create_whisper_model(
                config, force_cpu=force_cpu, model_override=model_name
            )
            transcribe_kwargs: dict[str, Any] = {
                "word_timestamps": True,
                "vad_filter": True,
                "vad_parameters": {"min_silence_duration_ms": 450},
                "beam_size": 3,
                "condition_on_previous_text": False,
            }
            if language_hint:
                transcribe_kwargs["language"] = language_hint
            if prompt:
                transcribe_kwargs["initial_prompt"] = prompt

            segments, _info = model.transcribe(audio_16k, **transcribe_kwargs)
            flat_words: list[dict[str, Any]] = []
            seg_lines: list[dict[str, Any]] = []

            for seg in segments:
                text = (seg.text or "").strip()
                if not text:
                    continue
                seg_start = max(0.0, float(seg.start))
                seg_end = max(seg_start + 0.1, float(seg.end))
                words_in_seg: list[dict[str, Any]] = []
                repeat_norm = ""
                repeat_run = 0
                if getattr(seg, "words", None):
                    for w in seg.words:
                        w_text = (w.word or "").strip()
                        if not w_text:
                            continue
                        w_norm = _norm_lyric_text(w_text)
                        if w_norm and w_norm == repeat_norm and len(w_norm) <= 4:
                            repeat_run += 1
                            if repeat_run >= 5:
                                continue  # Strip Whisper hallucination loops
                        else:
                            repeat_norm = w_norm
                            repeat_run = 0
                        ws = max(0.0, float(w.start))
                        we = max(ws + 0.05, float(w.end))
                        w_entry = {"start": round(ws, 3), "end": round(we, 3), "text": w_text}
                        words_in_seg.append(w_entry)
                        flat_words.append(w_entry)
                else:
                    flat_words.append(
                        {"start": round(seg_start, 3), "end": round(seg_end, 3), "text": text}
                    )

                if words_in_seg or text:
                    seg_lines.append(
                        {
                            "start": round(seg_start, 3),
                            "end": round(seg_end, 3),
                            "text": text,
                            "words": words_in_seg,
                        }
                    )
            print(
                f"[INFO] Concert Whisper ({model_name}/{used_device}) transcribed {len(flat_words)} words across {len(seg_lines)} segments.",
                file=sys.stderr,
                flush=True,
            )
            return flat_words, seg_lines
        except Exception as exc:
            print(
                f"[WARN] Concert Whisper ({model_name}/{used_device}) failed: {exc}",
                file=sys.stderr,
                flush=True,
            )
        finally:
            if model is not None:
                del model
            _release_whisper_cuda()
    return [], []


def _lyric_similarity(a: str, b: str) -> float:
    """Combined SequenceMatcher + character-bigram Dice similarity (robust to Thai singing typos)."""
    if not a or not b:
        return 0.0
    seq = difflib.SequenceMatcher(None, a, b).ratio()
    bg_a = _char_bigrams(a)
    bg_b = _char_bigrams(b)
    if not bg_a or not bg_b:
        return seq
    dice = (2.0 * len(bg_a & bg_b)) / float(len(bg_a) + len(bg_b))
    return 0.55 * seq + 0.45 * dice


def _group_whisper_words_into_phrases(
    whisper_words: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Groups chronological Whisper word entries into natural acoustic singing phrases."""
    phrases: list[dict[str, Any]] = []
    cur_words: list[dict[str, Any]] = []
    cur_norm_len = 0

    def _flush() -> None:
        nonlocal cur_words, cur_norm_len
        if not cur_words:
            return
        st = max(0.0, float(cur_words[0]["start"]))
        en = max(st + 0.15, float(cur_words[-1]["end"]))
        raw_text = " ".join(str(w["text"]).strip() for w in cur_words if str(w["text"]).strip())
        norm_text = _norm_lyric_text(raw_text)
        if norm_text:
            phrases.append(
                {
                    "start": st,
                    "end": en,
                    "text": raw_text,
                    "norm": norm_text,
                    "words": list(cur_words),
                }
            )
        cur_words = []
        cur_norm_len = 0

    for w in whisper_words:
        txt = str(w.get("text") or "").strip()
        norm_w = _norm_lyric_text(txt)
        if not norm_w:
            continue
        ws = max(0.0, float(w.get("start") or 0.0))
        we = max(ws + 0.05, float(w.get("end") or ws + 0.2))
        entry = {"start": ws, "end": we, "text": txt, "norm": norm_w}

        if cur_words:
            gap = ws - float(cur_words[-1]["end"])
            dur_if_added = we - float(cur_words[0]["start"])
            if gap > 0.68 or dur_if_added > 7.4 or (cur_norm_len + len(norm_w) > 52 and gap > 0.18):
                _flush()

        cur_words.append(entry)
        cur_norm_len += len(norm_w)

    _flush()
    return phrases


def _split_phrase_time_by_char_ratio(
    phrase: dict[str, Any],
    ratio: float,
) -> tuple[float, float, float, float]:
    """Splits a phrase's real acoustic [start, end] cleanly at a character ratio using word timestamps."""
    st = float(phrase["start"])
    en = float(phrase["end"])
    ratio = max(0.15, min(0.85, ratio))
    words = phrase.get("words") or []
    total_chars = sum(len(str(w.get("norm") or _norm_lyric_text(str(w.get("text") or "")))) for w in words)
    if total_chars <= 0 or len(words) <= 1:
        mid = st + (en - st) * ratio
        return st, max(st + 0.25, mid - 0.03), min(en - 0.25, mid), en

    target_chars = total_chars * ratio
    accum = 0
    split_t = st + (en - st) * ratio
    for idx, w in enumerate(words):
        w_len = len(str(w.get("norm") or _norm_lyric_text(str(w.get("text") or ""))))
        if accum + w_len >= target_chars:
            if w_len > 0:
                frac = max(0.0, min(1.0, (target_chars - accum) / float(w_len)))
                split_t = float(w["start"]) + frac * max(0.05, float(w["end"]) - float(w["start"]))
            else:
                split_t = float(w["end"])
            # Prefer snapping to exact word gap if very close
            if idx + 1 < len(words) and abs(split_t - float(w["end"])) < 0.18:
                split_t = (float(w["end"]) + float(words[idx + 1]["start"])) / 2.0
            break
        accum += w_len

    mid = max(st + 0.3, min(en - 0.3, split_t))
    return st, max(st + 0.25, mid - 0.03), mid, en


def _align_lrclib_to_whisper_stream(
    lrclib_lines: list[dict[str, Any]],
    whisper_words: list[dict[str, Any]],
    max_dur: float = 0.0,
    sing_mask: np.ndarray | None = None,
    sing_fps: int = 20,
    banter_spans_out: list[tuple[float, float]] | None = None,
) -> tuple[list[dict[str, Any]], float]:
    """Audio-First Rearrangement-Safe Aligner for live concerts, acoustic & rearranged versions.

    Walks the ACTUAL sung acoustic phrases in chronological order and maps each sung phrase
    to the best matching clean canonical LRCLIB lyric line (with continuity bonus for normal
    verse/chorus flow, while natively supporting repeated choruses, skipped bridges, tempo
    rubato, ad-lib rejection, hybrid extra-verse fill-in, and MC stage banter cutting!).
    """
    if not lrclib_lines or not whisper_words:
        return [], 0.0

    phrases = _group_whisper_words_into_phrases(whisper_words)
    if not phrases:
        return [], 0.0

    lrc_entries: list[dict[str, Any]] = []
    for idx, ln in enumerate(lrclib_lines):
        txt = str(ln.get("text") or "").strip()
        norm = _norm_lyric_text(txt)
        if not norm:
            continue
        lrc_entries.append({"idx": idx, "text": txt, "norm": norm})

    if not lrc_entries:
        return [], 0.0

    def _continuity_bonus(cand_j: int, prev_j: int | None) -> float:
        if prev_j is None:
            return 0.06 if cand_j <= 2 else 0.0
        diff = cand_j - prev_j
        if diff == 1:
            return 0.16
        if diff == 2:
            return 0.09
        if 3 <= diff <= 4:
            return 0.04
        if diff == 0:
            return -0.18
        return 0.0

    def _phrase_sing_ratio(st: float, en: float) -> float:
        if sing_mask is None or len(sing_mask) == 0:
            return 0.0
        i0 = max(0, int(round(st * sing_fps)))
        i1 = min(len(sing_mask), int(round(en * sing_fps)))
        if i1 <= i0:
            return 0.0
        return float(sing_mask[i0:i1].mean())

    aligned: list[dict[str, Any]] = []
    last_lrc_pos: int | None = None
    matched_lrc_indices: set[int] = set()
    p_idx = 0
    n_phrases = len(phrases)
    n_lrc = len(lrc_entries)

    while p_idx < n_phrases:
        p = phrases[p_idx]
        p_text = str(p["text"]).strip()
        p_norm = str(p["norm"])
        p_st = float(p["start"])
        p_en = float(p["end"])
        p_sr = _phrase_sing_ratio(p_st, p_en)

        # 0. Reject pure vocalizations / hype cries ("โว้ววววว", "เฮฮฮฮ้", "Woah oh oh")
        if _is_vocalization_or_adlib(p_text):
            p_idx += 1
            continue

        # 1. Score single LRCLIB lines against current acoustic phrase
        best_j = -1
        best_raw = 0.0
        best_score = -1.0
        for j, entry in enumerate(lrc_entries):
            raw = _lyric_similarity(p_norm, entry["norm"])
            score = raw + _continuity_bonus(j, last_lrc_pos)
            # Small bonus if exact same line has not yet been used (disambiguates Chorus #1 vs #2 vs #3!)
            if j not in matched_lrc_indices:
                score += 0.03
            if score > best_score:
                best_score = score
                best_raw = raw
                best_j = j

        # 1.5 Cut live MC stage banter (drop from lyrics + record strong MC spans for audio muting)
        if _is_stage_banter(p_text, sing_ratio=p_sr, strong_only=False) and best_raw < 0.28:
            if banter_spans_out is not None and _is_stage_banter(
                p_text, sing_ratio=p_sr, strong_only=True
            ):
                banter_spans_out.append((p_st, p_en))
            p_idx += 1
            continue

        # 2. Check if singer merged TWO adjacent LRCLIB lines into one breath (common in ballads!)
        best_pair: tuple[int, float, float] | None = None
        if len(p_norm) >= 16:
            for j in range(n_lrc - 1):
                comb_norm = lrc_entries[j]["norm"] + lrc_entries[j + 1]["norm"]
                if len(p_norm) < len(comb_norm) * 0.58:
                    continue
                pair_raw = _lyric_similarity(p_norm, comb_norm)
                pair_score = pair_raw + _continuity_bonus(j, last_lrc_pos)
                if j not in matched_lrc_indices:
                    pair_score += 0.03
                if best_pair is None or pair_score > best_pair[2]:
                    best_pair = (j, pair_raw, pair_score)

        if best_pair is not None and best_pair[1] >= 0.44 and best_pair[2] >= best_score + 0.06:
            j0 = best_pair[0]
            len1 = max(1, len(lrc_entries[j0]["norm"]))
            len2 = max(1, len(lrc_entries[j0 + 1]["norm"]))
            ratio = len1 / float(len1 + len2)
            s1, e1, s2, e2 = _split_phrase_time_by_char_ratio(p, ratio)
            aligned.append(
                {"start": s1, "end": e1, "text": lrc_entries[j0]["text"], "words": []}
            )
            aligned.append(
                {"start": s2, "end": e2, "text": lrc_entries[j0 + 1]["text"], "words": []}
            )
            matched_lrc_indices.add(j0)
            matched_lrc_indices.add(j0 + 1)
            last_lrc_pos = j0 + 1
            p_idx += 1
            continue

        # 3. Check if ONE long LRCLIB line was split across two adjacent acoustic phrases (p + p+1)
        if p_idx + 1 < n_phrases:
            p_next = phrases[p_idx + 1]
            p_next_text = str(p_next["text"]).strip()
            gap_next = float(p_next["start"]) - p_en
            comb_dur = float(p_next["end"]) - p_st
            if (
                0.0 <= gap_next <= 1.6
                and comb_dur <= 9.5
                and not _is_vocalization_or_adlib(p_next_text)
                and not _is_stage_banter(p_next_text, sing_ratio=_phrase_sing_ratio(float(p_next["start"]), float(p_next["end"])), strong_only=True)
            ):
                merged_norm = p_norm + str(p_next["norm"])
                best_mj = -1
                best_mraw = 0.0
                best_mscore = -1.0
                for j, entry in enumerate(lrc_entries):
                    raw = _lyric_similarity(merged_norm, entry["norm"])
                    score = raw + _continuity_bonus(j, last_lrc_pos)
                    if j not in matched_lrc_indices:
                        score += 0.03
                    if score > best_mscore:
                        best_mscore = score
                        best_mraw = raw
                        best_mj = j
                if best_mj >= 0 and best_mraw >= 0.42 and best_mscore >= best_score + 0.08:
                    aligned.append(
                        {
                            "start": p_st,
                            "end": float(p_next["end"]),
                            "text": lrc_entries[best_mj]["text"],
                            "words": [],
                        }
                    )
                    matched_lrc_indices.add(best_mj)
                    last_lrc_pos = best_mj
                    p_idx += 2
                    continue

        # 4. Accept strong single-line match (strict threshold for non-sequential jumps, forgiving for exact next line)
        is_sequential = last_lrc_pos is not None and best_j == last_lrc_pos + 1
        min_raw = 0.26 if is_sequential else 0.36
        if best_j >= 0 and best_raw >= min_raw:
            aligned.append(
                {
                    "start": p_st,
                    "end": p_en,
                    "text": lrc_entries[best_j]["text"],
                    "words": [],
                }
            )
            matched_lrc_indices.add(best_j)
            last_lrc_pos = best_j
            p_idx += 1
            continue

        # 5. Hybrid unmatched phrase: fill genuinely sung missing/changed verse from Whisper
        #    while strictly dropping spoken stage banter & ad-libs!
        if (
            sing_mask is not None
            and len(p_norm) >= 6
            and (p_en - p_st) >= 1.0
            and p_sr >= 0.42
            and not _is_vocalization_or_adlib(p_text)
            and not _is_stage_banter(p_text, sing_ratio=p_sr, strong_only=False)
        ):
            clean_words = [
                {
                    "start": round(float(w["start"]), 3),
                    "end": round(float(w["end"]), 3),
                    "text": str(w["text"]),
                }
                for w in (p.get("words") or [])
            ]
            aligned.append(
                {
                    "start": p_st,
                    "end": p_en,
                    "text": p_text,
                    "words": clean_words,
                }
            )
        p_idx += 1

    match_ratio = len(matched_lrc_indices) / float(max(1, n_lrc))
    if len(matched_lrc_indices) < 3 and len(aligned) < 4:
        return [], match_ratio

    # Enforce strict monotonic non-overlapping timestamps & sane per-line duration bounds
    final_lines: list[dict[str, Any]] = []
    for item in aligned:
        st = max(0.0, float(item["start"]))
        en = max(st + 0.35, float(item["end"]))
        if en - st > 10.5:
            en = st + 10.5
        if max_dur > 0:
            if st >= max_dur - 0.3:
                continue
            en = min(en, max_dur)
        if final_lines:
            prev = final_lines[-1]
            if st < prev["start"] + 0.2:
                st = prev["start"] + 0.2
            if prev["end"] > st:
                prev["end"] = round(max(prev["start"] + 0.25, st - 0.03), 3)
        final_lines.append(
            {
                "start": round(st, 3),
                "end": round(max(st + 0.35, en), 3),
                "text": str(item["text"]).strip(),
                "words": item.get("words") or [],
            }
        )

    return final_lines, match_ratio


def transcribe_vocals_pure_whisper(
    vocals_wav_path: str,
    config: WorkerConfig,
    inst_paths: list[str] | None = None,
    actual_duration_sec: float = 0.0,
    lead_vocals_path: str | None = None,
    title_hint: str = "",
    banter_spans_out: list[tuple[float, float]] | None = None,
) -> tuple[list[dict[str, Any]], str, str]:
    """Pure Whisper AI transcription directly from isolated vocals (skips LRCLIB completely).

    Strips vocalizations/ad-libs and MC stage banter (recording high-confidence banter spans
    for audio muting), then refines word timestamps via MMS_FA CTC Forced Alignment.
    """
    sing, _v_rms, _i_rms, wav_dur, fps = _compute_stem_envelopes(
        vocals_wav_path, inst_paths=inst_paths, fps=20
    )
    max_dur = actual_duration_sec if actual_duration_sec > 0 else wav_dur
    lang_hint = _detect_primary_language(title_hint)

    whisper_words, whisper_segs = _transcribe_vocals_words(
        vocals_wav_path,
        config,
        language_hint=lang_hint,
        initial_prompt=None,
    )

    raw_phrases = (
        _group_whisper_words_into_phrases(whisper_words) if whisper_words else []
    )
    if not raw_phrases and whisper_segs:
        for seg in whisper_segs:
            txt = str(seg.get("text") or "").strip()
            if txt:
                raw_phrases.append(
                    {
                        "start": float(seg["start"]),
                        "end": float(seg["end"]),
                        "text": txt,
                        "norm": _norm_lyric_text(txt),
                        "words": seg.get("words") or [],
                    }
                )

    def _sr(st: float, en: float) -> float:
        if len(sing) == 0:
            return 0.0
        i0 = max(0, int(round(st * fps)))
        i1 = min(len(sing), int(round(en * fps)))
        if i1 <= i0:
            return 0.0
        return float(sing[i0:i1].mean())

    cleaned_lines: list[dict[str, Any]] = []
    for p in raw_phrases:
        txt = str(p.get("text") or "").strip()
        if not txt or _is_vocalization_or_adlib(txt):
            continue
        st = max(0.0, float(p["start"]))
        en = max(st + 0.35, float(p["end"]))
        sr = _sr(st, en)
        if _is_stage_banter(txt, sing_ratio=sr, strong_only=False):
            if banter_spans_out is not None and _is_stage_banter(
                txt, sing_ratio=sr, strong_only=True
            ):
                banter_spans_out.append((st, en))
            continue
        if max_dur > 0:
            if st >= max_dur - 0.3:
                continue
            en = min(en, max_dur)
        if en - st > 10.5:
            en = st + 10.5
        if cleaned_lines:
            prev = cleaned_lines[-1]
            if st < prev["start"] + 0.2:
                st = prev["start"] + 0.2
            if prev["end"] > st:
                prev["end"] = round(max(prev["start"] + 0.25, st - 0.03), 3)
        words = [
            {
                "start": round(max(st, float(w["start"])), 3),
                "end": round(min(en, max(float(w["start"]) + 0.05, float(w["end"]))), 3),
                "text": str(w["text"]),
            }
            for w in (p.get("words") or [])
            if str(w.get("text") or "").strip()
        ]
        cleaned_lines.append(
            {
                "start": round(st, 3),
                "end": round(max(st + 0.35, en), 3),
                "text": txt,
                "words": words,
            }
        )

    if not cleaned_lines:
        return [], "none", "whisper"

    _release_whisper_cuda()
    fa_res = align_lines_to_vocals(
        cleaned_lines,
        vocals_wav_path,
        lead_vocals_path=lead_vocals_path,
        allow_local_repair=False,
        unload_after=config.unload_between_stages,
    )
    if fa_res is not None:
        fa_lines, fa_meta = fa_res
        if fa_lines and float(fa_meta.get("median_score") or 0.0) >= 0.03:
            return fa_lines, "web_whisper", "whisper"

    if len(sing) > 0 and sing.any():
        cleaned_lines = _snap_line_boundaries_to_sing_mask(
            cleaned_lines, sing, fps, max_dur, snap_starts=False
        )
    return cleaned_lines, "web_whisper", "whisper"


def align_concert_lyrics_with_whisper(
    lrclib_lines: list[dict[str, Any]],
    plain_lyrics: str | None,
    vocals_wav_path: str,
    config: WorkerConfig,
    inst_paths: list[str] | None = None,
    actual_duration_sec: float = 0.0,
    lead_vocals_path: str | None = None,
    banter_spans_out: list[tuple[float, float]] | None = None,
) -> tuple[list[dict[str, Any]], str, str]:
    """2-Stage Concert AI Aligner:
      Stage 1: Whisper (`large-v3-turbo`) discovers which lines are sung and in what order
               (handling repeated choruses, skipped verses, ad-libs, and 45s+ fan banter).
      Stage 2: CTC Forced Alignment (`MMS_FA`) locks every word & syllable directly to the
               clean vocal waveform so melisma and pauses follow the singer tightly.

    Returns (aligned_lines, lyrics_source, alignment_mode) where lyrics_source is strictly
    'lrclib' or 'web_whisper' (matching Supabase CHECK constraint).
    """
    sing, _v_rms, _i_rms, wav_dur, fps = _compute_stem_envelopes(
        vocals_wav_path, inst_paths=inst_paths, fps=20
    )
    max_dur = actual_duration_sec if actual_duration_sec > 0 else wav_dur

    hint_text = " ".join(str(ln.get("text") or "") for ln in lrclib_lines[:10]).strip()
    if not hint_text and plain_lyrics:
        hint_text = plain_lyrics[:300]
    lang_hint = _detect_primary_language(hint_text)

    whisper_words, whisper_segs = _transcribe_vocals_words(
        vocals_wav_path,
        config,
        language_hint=lang_hint,
        initial_prompt=hint_text or None,
    )

    candidate_lines = list(lrclib_lines)
    if not candidate_lines and plain_lyrics:
        raw_lines = [ln.strip() for ln in plain_lyrics.splitlines() if ln.strip()]
        candidate_lines = [
            {"start": idx * 4.0, "end": (idx + 1) * 4.0, "text": txt, "words": []}
            for idx, txt in enumerate(raw_lines)
        ]

    if candidate_lines and whisper_words:
        aligned, match_ratio = _align_lrclib_to_whisper_stream(
            candidate_lines,
            whisper_words,
            max_dur=max_dur,
            sing_mask=sing,
            sing_fps=fps,
            banter_spans_out=banter_spans_out,
        )
        if aligned and (match_ratio >= 0.18 or len(aligned) >= 6):
            fa_res = align_lines_to_vocals(
                aligned,
                vocals_wav_path,
                lead_vocals_path=lead_vocals_path,
                allow_local_repair=False,
                unload_after=config.unload_between_stages,
            )
            if fa_res is not None:
                fa_lines, fa_meta = fa_res
                if fa_lines and float(fa_meta.get("median_score") or 0.0) >= 0.03:
                    return fa_lines, "lrclib", "concert"

            if len(sing) > 0:
                aligned = _snap_line_boundaries_to_sing_mask(
                    aligned, sing, fps, max_dur, snap_starts=False
                )
            return aligned, "lrclib", "concert"

    # Fallback: Whisper's own word-level karaoke segments (filtering ad-libs & MC banter)
    if whisper_segs:
        filtered_segs: list[dict[str, Any]] = []
        for seg in whisper_segs:
            txt = str(seg.get("text") or "").strip()
            if not txt or _is_vocalization_or_adlib(txt):
                continue
            st = float(seg["start"])
            en = float(seg["end"])
            sr = 0.0
            if len(sing) > 0:
                i0 = max(0, int(round(st * fps)))
                i1 = min(len(sing), int(round(en * fps)))
                if i1 > i0:
                    sr = float(sing[i0:i1].mean())
            if _is_stage_banter(txt, sing_ratio=sr, strong_only=False):
                if banter_spans_out is not None and _is_stage_banter(
                    txt, sing_ratio=sr, strong_only=True
                ):
                    banter_spans_out.append((st, en))
                continue
            filtered_segs.append(seg)

        chosen = filtered_segs
        if len(sing) > 0 and sing.any():
            sung_only = []
            for seg in filtered_segs:
                i0 = max(0, int(round(float(seg["start"]) * fps)))
                i1 = min(len(sing), int(round(float(seg["end"]) * fps)))
                if i1 > i0 and float(sing[i0:i1].mean()) >= 0.10:
                    sung_only.append(seg)
            if len(sung_only) >= 4:
                chosen = sung_only

        if chosen:
            fa_res = align_lines_to_vocals(
                chosen,
                vocals_wav_path,
                lead_vocals_path=lead_vocals_path,
                allow_local_repair=False,
                unload_after=config.unload_between_stages,
            )
            if fa_res is not None:
                fa_lines, fa_meta = fa_res
                if fa_lines and float(fa_meta.get("median_score") or 0.0) >= 0.03:
                    return fa_lines, "web_whisper", "whisper"

            if len(sing) > 0 and sing.any():
                chosen = _snap_line_boundaries_to_sing_mask(
                    chosen, sing, fps, max_dur, snap_starts=False
                )
            return chosen, "web_whisper", "whisper"

    return [], "none", "studio"


def build_synced_lyrics_with_meta(
    title: str,
    artist: str,
    vocals_wav_path: str | None,
    config: WorkerConfig,
    youtube_id: str | None = None,
    actual_duration_sec: float = 0.0,
    inst_paths: list[str] | None = None,
    mode: Literal["auto", "studio", "concert", "whisper"] = "auto",
    lead_vocals_path: str | None = None,
    custom_lyrics: str | None = None,
    banter_spans_out: list[tuple[float, float]] | None = None,
) -> tuple[list[dict[str, Any]], str, str]:
    """Runs the per-song lyrics waterfall + Forced Vocal Alignment (Studio / Concert / Whisper / Custom).

    Returns `(lyrics_synced, lyrics_source, alignment_mode)` where:
    - `lyrics_source` is strictly one of `'lrclib' | 'web_whisper' | 'none'` (DB constraint safe)
    - `alignment_mode` is `'studio' | 'concert' | 'whisper'`
    """
    # Path 0: User-provided per-song custom lyrics -> align directly to this song's vocal stem
    if custom_lyrics and custom_lyrics.strip():
        custom_lines = parse_custom_lyrics(custom_lyrics)
        if custom_lines:
            if vocals_wav_path:
                fa_res = align_lines_to_vocals(
                    custom_lines,
                    vocals_wav_path,
                    lead_vocals_path=lead_vocals_path,
                    allow_local_repair=False,
                    unload_after=config.unload_between_stages,
                )
                if fa_res is not None and fa_res[0]:
                    return fa_res[0], "lrclib", "concert"
            return custom_lines, "lrclib", "concert"

    # Path 0.5: Explicit Pure Whisper Transcription mode (skips LRCLIB completely)
    if vocals_wav_path and mode == "whisper":
        return transcribe_vocals_pure_whisper(
            vocals_wav_path,
            config,
            inst_paths=inst_paths,
            actual_duration_sec=actual_duration_sec,
            lead_vocals_path=lead_vocals_path,
            title_hint=f"{title or ''} {artist or ''}".strip(),
            banter_spans_out=banter_spans_out,
        )

    synced_lines, plain_lyrics, studio_dur = fetch_lrclib(title, artist)
    title_looks_live = bool(LIVE_CONCERT_RE.search(f"{title or ''} {artist or ''}"))

    # Path 1: Genuine live/concert/acoustic/rearranged title OR explicit concert mode -> Whisper Hybrid + MMS_FA
    if vocals_wav_path and (title_looks_live or mode == "concert") and mode != "studio":
        try:
            concert_lines, concert_src, concert_mode = align_concert_lyrics_with_whisper(
                synced_lines,
                plain_lyrics,
                vocals_wav_path,
                config,
                inst_paths=inst_paths,
                actual_duration_sec=actual_duration_sec,
                lead_vocals_path=lead_vocals_path,
                banter_spans_out=banter_spans_out,
            )
            if concert_lines:
                return concert_lines, concert_src, concert_mode
        except Exception as exc:
            print(
                f"[WARN] Concert Whisper+FA alignment failed, falling back to direct forced align: {exc}",
                file=sys.stderr,
                flush=True,
            )

    # Path 2: Studio / Official MV (including MV story intros & mid-song drama cuts)
    candidate_lines = list(synced_lines)
    if not candidate_lines and plain_lyrics:
        candidate_lines = parse_custom_lyrics(plain_lyrics)

    if candidate_lines and vocals_wav_path:
        wave_aligned: list[dict[str, Any]] | None = None
        wave_conf = 0.0
        if synced_lines:
            try:
                wave_aligned, wave_conf = _align_lyrics_to_vocal_waveform_scored(
                    synced_lines,
                    vocals_wav_path,
                    inst_paths=inst_paths,
                    actual_duration_sec=actual_duration_sec,
                )
            except Exception as exc:
                print(
                    f"[WARN] Studio waveform anchor failed: {exc}",
                    file=sys.stderr,
                    flush=True,
                )

        fa_input = wave_aligned if (wave_aligned and len(wave_aligned) == len(candidate_lines)) else candidate_lines
        dur_ref = actual_duration_sec
        if dur_ref <= 0:
            try:
                _voc_tmp, _sr_tmp = _read_mono_audio(vocals_wav_path)
                dur_ref = float(len(_voc_tmp)) / float(_sr_tmp) if _sr_tmp > 0 else 0.0
            except Exception:
                dur_ref = 0.0
        dur_gap = abs(dur_ref - studio_dur) if (dur_ref > 0 and studio_dur > 0) else 999.0
        allow_repair = bool(synced_lines and wave_aligned and wave_conf >= 0.85 and dur_gap <= 20.0)

        fa_res = align_lines_to_vocals(
            fa_input,
            vocals_wav_path,
            lead_vocals_path=lead_vocals_path,
            prior_lines=wave_aligned if allow_repair else None,
            allow_local_repair=allow_repair,
            unload_after=config.unload_between_stages,
        )
        if fa_res is not None:
            fa_lines, fa_meta = fa_res
            med_score = float(fa_meta.get("median_score") or 0.0)
            crushed_ratio = float(fa_meta.get("crushed_ratio") or 0.0)
            min_med_score = 0.035 if (synced_lines and wave_conf >= 0.85) else 0.05
            if fa_lines and med_score >= min_med_score and crushed_ratio < 0.15:
                out_mode = "concert" if mode == "concert" else "studio"
                return fa_lines, "lrclib", out_mode

            # Unlabeled rearranged/shortened live clip -> escalate to Whisper structure discovery + MMS_FA
            if mode != "studio":
                print(
                    f"[INFO] Direct forced align fit weak (median_score={med_score:.3f}, "
                    f"crushed_ratio={crushed_ratio:.2f}), escalating to Whisper+FA concert mode...",
                    file=sys.stderr,
                    flush=True,
                )
                try:
                    c_lines, c_src, c_mode = align_concert_lyrics_with_whisper(
                        synced_lines,
                        plain_lyrics,
                        vocals_wav_path,
                        config,
                        inst_paths=inst_paths,
                        actual_duration_sec=actual_duration_sec,
                        lead_vocals_path=lead_vocals_path,
                        banter_spans_out=banter_spans_out,
                    )
                    if c_lines:
                        return c_lines, c_src, c_mode
                except Exception as c_exc:
                    print(
                        f"[WARN] Escalated concert alignment failed: {c_exc}",
                        file=sys.stderr,
                        flush=True,
                    )

            # Even if escalated Whisper failed, prefer forced-aligned lines over unaligned fallback if non-empty
            if fa_lines and med_score >= 0.03:
                return fa_lines, "lrclib", ("concert" if mode == "concert" else "studio")

        # Fallback if MMS_FA is disabled/unavailable
        if wave_aligned:
            if mode != "studio" and wave_conf < 0.72:
                try:
                    c_lines, c_src, c_mode = align_concert_lyrics_with_whisper(
                        synced_lines,
                        plain_lyrics,
                        vocals_wav_path,
                        config,
                        inst_paths=inst_paths,
                        actual_duration_sec=actual_duration_sec,
                        lead_vocals_path=lead_vocals_path,
                        banter_spans_out=banter_spans_out,
                    )
                    if c_lines:
                        return c_lines, c_src, c_mode
                except Exception:
                    pass
            return wave_aligned, "lrclib", "studio"

    if synced_lines:
        # Fallback when no vocal stem is available: SponsorBlock MV prologue shift
        intro_sec = fetch_sponsorblock_intro_sec(youtube_id)
        if intro_sec > 3.0:
            return shift_lyrics(synced_lines, intro_sec), "lrclib", "studio"

        if (
            actual_duration_sec > 0
            and studio_dur > 0
            and abs(actual_duration_sec - studio_dur) > 8.0
            and vocals_wav_path
        ):
            vocal_start = detect_first_vocal_onset_sec(vocals_wav_path, config)
            if vocal_start is not None:
                delta = vocal_start - float(synced_lines[0]["start"])
                if -60.0 <= delta <= 120.0 and abs(delta) > 1.5:
                    return shift_lyrics(synced_lines, delta), "lrclib", "studio"

        return synced_lines, "lrclib", "studio"

    # Path 3: No LRCLIB match -> Pure Whisper transcription (with ad-lib & banter filtering) + MMS_FA
    if vocals_wav_path:
        pure_lines, pure_src, pure_mode = transcribe_vocals_pure_whisper(
            vocals_wav_path,
            config,
            inst_paths=inst_paths,
            actual_duration_sec=actual_duration_sec,
            lead_vocals_path=lead_vocals_path,
            title_hint=f"{title or ''} {artist or ''}".strip(),
            banter_spans_out=banter_spans_out,
        )
        if pure_lines:
            return pure_lines, pure_src, pure_mode

    if plain_lyrics:
        fallback = parse_custom_lyrics(plain_lyrics)
        if fallback:
            return fallback, "lrclib", "studio"

    return [], "none", "studio"


def build_synced_lyrics(
    title: str,
    artist: str,
    vocals_wav_path: str | None,
    config: WorkerConfig,
    youtube_id: str | None = None,
    actual_duration_sec: float = 0.0,
    inst_paths: list[str] | None = None,
    mode: Literal["auto", "studio", "concert", "whisper"] = "auto",
    lead_vocals_path: str | None = None,
    custom_lyrics: str | None = None,
    banter_spans_out: list[tuple[float, float]] | None = None,
) -> tuple[list[dict[str, Any]], str]:
    lines, source, _mode = build_synced_lyrics_with_meta(
        title,
        artist,
        vocals_wav_path,
        config,
        youtube_id=youtube_id,
        actual_duration_sec=actual_duration_sec,
        inst_paths=inst_paths,
        mode=mode,
        lead_vocals_path=lead_vocals_path,
        custom_lyrics=custom_lyrics,
        banter_spans_out=banter_spans_out,
    )
    return lines, source
