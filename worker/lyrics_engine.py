"""3-Stage Lyrics Waterfall Engine + Automatic MV Story-Intro Alignment:
1) LRCLIB pre-synced LRC (instant, free, high accuracy)
   + Automatic MV intro shift via SponsorBlock `music_offtopic` OR Whisper vocal-onset detection
2) Plain lyrics fallback (LRCLIB plainLyrics / clean web extraction)
3) AI Forced Alignment / transcription on isolated `vocals.wav` stem (faster-whisper)
"""

from __future__ import annotations

import difflib
import re
import subprocess
import sys
import urllib.parse
from typing import Any, Literal

import numpy as np
import requests

from config import WorkerConfig, resolve_binary

LRC_LINE_RE = re.compile(r"^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$")
WORD_TAG_RE = re.compile(r"<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>\s*([^<]+)")
BRACKET_NOISE_RE = re.compile(r"\s*[\[\(「『].*?[\]\)」』]")
LIVE_CONCERT_RE = re.compile(
    r"(?:\blive\b|\bconcert\b|คอนเสิร์ต|แสดงสด|ร้องสด|เล่นสด|\bacoustic\b|"
    r"piano\s*&\s*i|\bfancam\b|\bunofficial\b|\bcover\b|\bsession\b|\bunplugged\b|"
    r"\bfestival\b|\bstage\b|\btour\b|\bmedley\b|the\s+mask|ห้องซ้อม|เปิดหมวก)",
    re.IGNORECASE,
)
NORM_KEEP_RE = re.compile(r"[^\u0E00-\u0E7Fa-z0-9]+")


def is_likely_live_or_unofficial(
    title: str,
    artist: str = "",
    actual_duration_sec: float = 0.0,
    studio_duration_sec: float = 0.0,
) -> bool:
    """Detects concert/live/unofficial clips where studio LRC drifts due to banter or tempo."""
    combined = f"{title or ''} {artist or ''}"
    if LIVE_CONCERT_RE.search(combined):
        return True
    if actual_duration_sec > 0 and studio_duration_sec > 0:
        if abs(float(actual_duration_sec) - float(studio_duration_sec)) > 20.0:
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

        # Trim trailing instrumental silence from line end without chopping 2-part chorus lines
        i0 = max(0, int(round(real_start * fps)))
        i1 = min(n, int(round(max(real_start + 0.4, anxt - 0.1) * fps)))
        real_end = min(anxt, max(real_start + 0.4, float(ln.get("end", anxt))))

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
    edges: list[float] = []
    for k in range(30, n - 12):
        if sing[k] and not sing[k - 1]:
            if not sing[max(0, k - 30) : k].any() and int(sing[k : k + 12].sum()) >= 8:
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


def _create_whisper_model(config: WorkerConfig, force_cpu: bool = False):
    from faster_whisper import WhisperModel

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
            return WhisperModel(
                config.whisper_model,
                device="cuda",
                compute_type=config.whisper_compute_type,
            ), "cuda"
        except Exception as exc:
            print(
                f"[WARN] Whisper CUDA init failed, falling back to CPU int8: {exc}",
                file=sys.stderr,
                flush=True,
            )

    return WhisperModel(config.whisper_model, device="cpu", compute_type="int8"), "cpu"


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
    """Transcribes isolated vocals stem with word timestamps & `condition_on_previous_text=False`.

    Returns (flat_words, segment_lines). Safe on GTX 1060 6GB (frees VRAM after running).
    """
    try:
        audio_16k = _load_mono_16k_float32(vocals_wav_path)
    except Exception as exc:
        print(f"[WARN] Concert Whisper audio decode failed: {exc}", file=sys.stderr, flush=True)
        return [], []

    prompt = (initial_prompt or "").strip()[:240] or None

    for force_cpu in (False, True):
        model = None
        used_device = "cpu"
        try:
            model, used_device = _create_whisper_model(config, force_cpu=force_cpu)
            transcribe_kwargs: dict[str, Any] = {
                "word_timestamps": True,
                "vad_filter": True,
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
                if getattr(seg, "words", None):
                    for w in seg.words:
                        w_text = (w.word or "").strip()
                        if not w_text:
                            continue
                        ws = max(0.0, float(w.start))
                        we = max(ws + 0.05, float(w.end))
                        w_entry = {"start": round(ws, 3), "end": round(we, 3), "text": w_text}
                        words_in_seg.append(w_entry)
                        flat_words.append(w_entry)
                else:
                    flat_words.append(
                        {"start": round(seg_start, 3), "end": round(seg_end, 3), "text": text}
                    )

                seg_lines.append(
                    {
                        "start": round(seg_start, 3),
                        "end": round(seg_end, 3),
                        "text": text,
                        "words": words_in_seg,
                    }
                )
            return flat_words, seg_lines
        except Exception as exc:
            print(
                f"[WARN] Concert Whisper transcription failed on {used_device}: {exc}",
                file=sys.stderr,
                flush=True,
            )
            if used_device == "cpu" or force_cpu:
                return [], []
        finally:
            if model is not None:
                del model
            _release_whisper_cuda()
    return [], []


def _align_lrclib_to_whisper_stream(
    lrclib_lines: list[dict[str, Any]],
    whisper_words: list[dict[str, Any]],
    max_dur: float = 0.0,
) -> tuple[list[dict[str, Any]], float]:
    """Monotonically aligns clean LRCLIB lyric lines onto a Whisper concert word stream.

    Handles arbitrary mid-song artist banter (jumping over 10-140s speech gaps cleanly) and
    live tempo differences while preserving clean LRCLIB spelling.
    """
    if not lrclib_lines or not whisper_words:
        return [], 0.0

    stream_chars_parts: list[str] = []
    char_times: list[tuple[float, float]] = []
    for w in whisper_words:
        norm_w = _norm_lyric_text(str(w.get("text") or ""))
        if not norm_w:
            continue
        ws = max(0.0, float(w.get("start") or 0.0))
        we = max(ws + 0.05, float(w.get("end") or ws + 0.2))
        stream_chars_parts.append(norm_w)
        n_ch = len(norm_w)
        dur_w = we - ws
        for c_i in range(n_ch):
            c_st = ws + (c_i / float(n_ch)) * dur_w
            c_en = ws + ((c_i + 1) / float(n_ch)) * dur_w
            char_times.append((c_st, c_en))

    stream_chars = "".join(stream_chars_parts)
    total_chars = len(stream_chars)
    if total_chars < 6:
        return [], 0.0

    # Anchor matching pass (monotonic cursor)
    anchors: list[dict[str, Any] | None] = [None] * len(lrclib_lines)
    cursor = 0
    last_anchor_time = 0.0
    matched_count = 0

    for idx, ln in enumerate(lrclib_lines):
        norm_ln = _norm_lyric_text(str(ln.get("text") or ""))
        L = len(norm_ln)
        if L < 2 or cursor >= total_chars:
            continue

        ln_bigrams = _char_bigrams(norm_ln)
        step = max(1, L // 6)
        win_sizes = sorted({max(2, int(round(L * 0.78))), L, max(3, int(round(L * 1.28)))})

        # Determine search end index (unlimited for line 0; up to +140s ahead for subsequent lines
        # so long concert banter between verses is effortlessly bridged!)
        if idx == 0 or matched_count == 0:
            search_end = total_chars
        else:
            time_limit = last_anchor_time + 140.0
            search_end = cursor
            while search_end < total_chars and char_times[search_end][0] <= time_limit:
                search_end += 1

        if search_end <= cursor:
            continue

        best_sim = 0.0
        best_span: tuple[int, int] | None = None
        first_strong_time: float | None = None
        pos = cursor

        while pos < search_end:
            pos_time = char_times[pos][0]
            delta_t = pos_time - last_anchor_time if matched_count > 0 else 0.0
            # Once we found a strong match (>= 0.56), only inspect +12s further to refine its
            # local peak without accidentally jumping ahead to a repeated Chorus #2!
            if first_strong_time is not None and pos_time > first_strong_time + 12.0:
                break

            local_best = 0.0
            local_end = pos + L
            for wlen in win_sizes:
                end_pos = min(total_chars, pos + wlen)
                if end_pos <= pos + 1:
                    continue
                cand = stream_chars[pos:end_pos]
                # Fast bigram overlap pre-filter before SequenceMatcher
                cand_bg = _char_bigrams(cand)
                if ln_bigrams and cand_bg:
                    overlap = len(ln_bigrams & cand_bg) / float(max(len(ln_bigrams), len(cand_bg)))
                    if overlap < 0.14 and best_sim >= 0.38:
                        continue
                sim = difflib.SequenceMatcher(None, norm_ln, cand).ratio()
                if sim > local_best:
                    local_best = sim
                    local_end = end_pos

            # Short lines (< 16 chars) can falsely match random Thai substrings far ahead;
            # require a stricter score for short lines and a high-confidence match (>= 0.62, L >= 16)
            # before jumping across a long solo or concert banter (> 28s).
            if matched_count > 0 and delta_t > 28.0:
                min_required = 0.62 if L >= 16 else 0.80
            else:
                min_required = 0.42 if L >= 16 else 0.56
            if local_best >= min_required and local_best > best_sim:
                best_sim = local_best
                best_span = (pos, local_end)
                if best_sim >= 0.56 and first_strong_time is None:
                    first_strong_time = pos_time

            pos += step

        # Local 1-char refinement around the winning span
        if best_span is not None:
            p0, p1 = best_span
            ref_lo = max(cursor, p0 - step)
            ref_hi = min(search_end - 1, p0 + step)
            for rp in range(ref_lo, ref_hi + 1):
                for wlen in win_sizes:
                    re_pos = min(total_chars, rp + wlen)
                    if re_pos <= rp + 1:
                        continue
                    sim = difflib.SequenceMatcher(None, norm_ln, stream_chars[rp:re_pos]).ratio()
                    if sim > best_sim:
                        best_sim = sim
                        best_span = (rp, re_pos)

        if best_span is not None and best_sim >= 0.35:
            s_idx, e_idx = best_span
            # Trim leading/trailing non-matching chars via matching blocks so preceding banter never pulls start backward
            cand = stream_chars[s_idx:e_idx]
            blocks = [
                b for b in difflib.SequenceMatcher(None, norm_ln, cand).get_matching_blocks() if b.size > 0
            ]
            if blocks:
                trim_s = s_idx + blocks[0].b
                trim_e = s_idx + blocks[-1].b + blocks[-1].size
                if trim_e > trim_s:
                    s_idx, e_idx = trim_s, trim_e
            a_start = char_times[s_idx][0]
            a_end = max(a_start + 0.4, char_times[e_idx - 1][1])
            anchors[idx] = {
                "start": a_start,
                "end": a_end,
                "sim": best_sim,
            }
            cursor = e_idx
            last_anchor_time = a_end
            matched_count += 1

    match_ratio = matched_count / float(max(1, len(lrclib_lines)))
    if matched_count < 3 or (match_ratio < 0.18 and matched_count < 6):
        return [], match_ratio

    # Interpolate unmatched lines safely between neighboring anchors (without stretching across banter!)
    anchor_indices = [i for i, a in enumerate(anchors) if a is not None]
    resolved: list[tuple[float, float]] = [(0.0, 0.0)] * len(lrclib_lines)

    for i in anchor_indices:
        a = anchors[i]
        assert a is not None
        resolved[i] = (float(a["start"]), float(a["end"]))

    # Before first anchor
    first_a = anchor_indices[0]
    if first_a > 0:
        a_start = resolved[first_a][0]
        studio_a = float(lrclib_lines[first_a]["start"])
        for i in range(first_a):
            delta = float(lrclib_lines[i]["start"]) - studio_a
            st = max(0.0, a_start + delta)
            studio_dur = max(1.0, min(6.0, float(lrclib_lines[i]["end"]) - float(lrclib_lines[i]["start"])))
            resolved[i] = (st, st + studio_dur)

    # Between consecutive anchors
    for k in range(len(anchor_indices) - 1):
        ia = anchor_indices[k]
        ib = anchor_indices[k + 1]
        if ib - ia <= 1:
            continue
        t_a_end = resolved[ia][1]
        t_b_start = max(t_a_end + 0.2, resolved[ib][0])
        actual_gap = t_b_start - t_a_end
        studio_a_end = float(lrclib_lines[ia]["end"])
        studio_b_start = max(studio_a_end + 0.2, float(lrclib_lines[ib]["start"]))
        studio_gap = studio_b_start - studio_a_end
        count_unmatched = ib - ia - 1

        if actual_gap > studio_gap + 12.0:
            # Mid-song banter happened inside this gap — keep unmatched lines at realistic studio
            # pacing right after Anchor A so subtitles don't crawl across the artist's speech!
            cur_t = t_a_end + 0.15
            for i in range(ia + 1, ib):
                studio_step = max(1.5, min(6.0, float(lrclib_lines[i]["end"]) - float(lrclib_lines[i]["start"])))
                st = min(cur_t, max(t_a_end, t_b_start - 0.5))
                en = min(t_b_start - 0.05, st + studio_step)
                en = max(st + 0.4, en)
                resolved[i] = (st, en)
                cur_t = en + 0.15
        else:
            # Normal tempo variation: linearly scale studio timestamps into [t_a_end, t_b_start]
            scale = actual_gap / float(max(0.2, studio_gap))
            for idx_offset, i in enumerate(range(ia + 1, ib)):
                rel_st = max(0.0, float(lrclib_lines[i]["start"]) - studio_a_end)
                rel_en = max(rel_st + 0.4, float(lrclib_lines[i]["end"]) - studio_a_end)
                st = t_a_end + rel_st * scale
                en = min(t_b_start - 0.05, t_a_end + rel_en * scale)
                if en <= st + 0.35:
                    slot = actual_gap / float(max(1, count_unmatched))
                    st = t_a_end + idx_offset * slot
                    en = min(t_b_start - 0.05, st + max(0.4, slot * 0.9))
                resolved[i] = (st, max(st + 0.4, en))

    # After last anchor
    last_a = anchor_indices[-1]
    if last_a < len(lrclib_lines) - 1:
        a_end = resolved[last_a][1]
        studio_last = float(lrclib_lines[last_a]["end"])
        for i in range(last_a + 1, len(lrclib_lines)):
            delta = max(0.15, float(lrclib_lines[i]["start"]) - studio_last)
            st = a_end + delta
            studio_dur = max(1.2, min(6.0, float(lrclib_lines[i]["end"]) - float(lrclib_lines[i]["start"])))
            en = st + studio_dur
            if max_dur > 0:
                st = min(st, max(0.0, max_dur - 0.6))
                en = min(en, max_dur)
            resolved[i] = (st, max(st + 0.4, en))

    # Enforce strict monotonic non-overlapping timestamps
    aligned: list[dict[str, Any]] = []
    for i, ln in enumerate(lrclib_lines):
        st, en = resolved[i]
        if aligned:
            prev_st = aligned[-1]["start"]
            if st < prev_st + 0.2:
                st = prev_st + 0.2
            if aligned[-1]["end"] > st:
                aligned[-1]["end"] = round(max(aligned[-1]["start"] + 0.25, st - 0.03), 3)
        en = max(st + 0.4, en)
        if max_dur > 0 and st >= max_dur - 0.3:
            continue
        if max_dur > 0:
            en = min(en, max_dur)
        aligned.append(
            {
                "start": round(max(0.0, st), 3),
                "end": round(max(st + 0.35, en), 3),
                "text": str(ln.get("text") or "").strip(),
                "words": [],
            }
        )

    return aligned, match_ratio


def align_concert_lyrics_with_whisper(
    lrclib_lines: list[dict[str, Any]],
    plain_lyrics: str | None,
    vocals_wav_path: str,
    config: WorkerConfig,
    inst_paths: list[str] | None = None,
    actual_duration_sec: float = 0.0,
) -> tuple[list[dict[str, Any]], str, str]:
    """Piecewise AI aligner for live concerts & unofficial clips with fan banter or tempo drift.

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
            candidate_lines, whisper_words, max_dur=max_dur
        )
        if aligned and (match_ratio >= 0.18 or len(aligned) >= 6):
            if len(sing) > 0:
                aligned = _snap_line_boundaries_to_sing_mask(
                    aligned, sing, fps, max_dur, snap_starts=True
                )
            return aligned, "lrclib", "concert"

    # Fallback: Whisper's own word-level karaoke segments (filtered against dry non-music speech)
    if whisper_segs:
        chosen = whisper_segs
        if len(sing) > 0 and sing.any():
            sung_only = []
            for seg in whisper_segs:
                i0 = max(0, int(round(float(seg["start"]) * fps)))
                i1 = min(len(sing), int(round(float(seg["end"]) * fps)))
                if i1 > i0 and float(sing[i0:i1].mean()) >= 0.10:
                    sung_only.append(seg)
            if len(sung_only) >= 4:
                chosen = sung_only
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
    mode: Literal["auto", "studio", "concert"] = "auto",
) -> tuple[list[dict[str, Any]], str, str]:
    """Runs the 3-stage lyrics waterfall + Studio/Concert vocal alignment.

    Returns `(lyrics_synced, lyrics_source, alignment_mode)` where:
    - `lyrics_source` is strictly one of `'lrclib' | 'web_whisper' | 'none'` (DB constraint safe)
    - `alignment_mode` is `'studio' | 'concert' | 'whisper'`
    """
    synced_lines, plain_lyrics, studio_dur = fetch_lrclib(title, artist)

    # Explicit Concert Mode OR auto-detected live/concert/unofficial clip
    if vocals_wav_path and (
        mode == "concert"
        or (
            mode == "auto"
            and is_likely_live_or_unofficial(title, artist, actual_duration_sec, studio_dur)
        )
    ):
        try:
            concert_lines, concert_src, concert_mode = align_concert_lyrics_with_whisper(
                synced_lines,
                plain_lyrics,
                vocals_wav_path,
                config,
                inst_paths=inst_paths,
                actual_duration_sec=actual_duration_sec,
            )
            if concert_lines:
                return concert_lines, concert_src, concert_mode
        except Exception as exc:
            print(
                f"[WARN] Concert Whisper alignment failed, falling back to studio waveform: {exc}",
                file=sys.stderr,
                flush=True,
            )

    if synced_lines:
        # 1. Primary Studio Aligner: Cross-correlate against separated 4-stem vocal waveform
        if vocals_wav_path:
            try:
                aligned, confidence = _align_lyrics_to_vocal_waveform_scored(
                    synced_lines,
                    vocals_wav_path,
                    inst_paths=inst_paths,
                    actual_duration_sec=actual_duration_sec,
                )
                # Auto-escalate to Concert Piecewise Mode when studio constant-shift fit is weak!
                if mode == "auto" and confidence < 0.52:
                    print(
                        f"[INFO] Studio sync confidence low ({confidence:.2f}), escalating to Concert Whisper alignment...",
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
                        )
                        if c_lines:
                            return c_lines, c_src, c_mode
                    except Exception as c_exc:
                        print(
                            f"[WARN] Auto-escalated concert alignment failed: {c_exc}",
                            file=sys.stderr,
                            flush=True,
                        )
                if aligned:
                    return aligned, "lrclib", "studio"
            except Exception as exc:
                print(
                    f"[WARN] Vocal waveform alignment failed, falling back to SponsorBlock: {exc}",
                    file=sys.stderr,
                    flush=True,
                )

        # 2. Fallback when no vocal stem is available: SponsorBlock MV prologue shift
        intro_sec = fetch_sponsorblock_intro_sec(youtube_id)
        if intro_sec > 3.0:
            return shift_lyrics(synced_lines, intro_sec), "lrclib", "studio"

        # 3. Secondary fallback: Whisper vocal onset detection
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

    if vocals_wav_path:
        start_offset = 0.0
        sing_mask = None
        wav_dur = actual_duration_sec
        fps = 20
        try:
            sing_mask, _v_rms, i_rms, wav_dur, fps = _compute_stem_envelopes(
                vocals_wav_path, inst_paths=inst_paths, fps=20
            )
            music_start = _detect_music_start_sec(i_rms, fps)
            if music_start > 3.0:
                start_offset = max(0.0, music_start - 0.5)
        except Exception:
            pass

        aligned = align_with_whisper_vocals(
            vocals_wav_path,
            config,
            plain_lyrics_hint=plain_lyrics,
            start_offset_sec=start_offset,
        )
        if aligned:
            if sing_mask is not None and len(sing_mask) > 0:
                aligned = _snap_line_boundaries_to_sing_mask(
                    aligned, sing_mask, fps, actual_duration_sec or wav_dur, snap_starts=False
                )
            return aligned, "web_whisper", "whisper"

    if plain_lyrics:
        raw_lines = [ln.strip() for ln in plain_lyrics.splitlines() if ln.strip()]
        if raw_lines:
            fallback = [
                {"start": idx * 4.0, "end": (idx + 1) * 4.0, "text": ln, "words": []}
                for idx, ln in enumerate(raw_lines)
            ]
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
    mode: Literal["auto", "studio", "concert"] = "auto",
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
    )
    return lines, source
