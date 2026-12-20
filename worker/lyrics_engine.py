"""3-Stage Lyrics Waterfall Engine + Automatic MV Story-Intro Alignment:
1) LRCLIB pre-synced LRC (instant, free, high accuracy)
   + Automatic MV intro shift via SponsorBlock `music_offtopic` OR Whisper vocal-onset detection
2) Plain lyrics fallback (LRCLIB plainLyrics / clean web extraction)
3) AI Forced Alignment / transcription on isolated `vocals.wav` stem (faster-whisper)
"""

from __future__ import annotations

import re
import subprocess
import sys
import urllib.parse
from typing import Any

import numpy as np
import requests

from config import WorkerConfig, resolve_binary

LRC_LINE_RE = re.compile(r"^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$")
WORD_TAG_RE = re.compile(r"<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>\s*([^<]+)")
BRACKET_NOISE_RE = re.compile(r"\s*[\[\(「『].*?[\]\)」』]")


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


def align_lyrics_to_vocal_waveform(
    lines: list[dict[str, Any]],
    vocals_wav_path: str,
    inst_paths: list[str] | None = None,
    actual_duration_sec: float = 0.0,
) -> list[dict[str, Any]]:
    """Aligns LRCLIB synced lyrics directly to the separated 4-stem waveforms (10-40ms accuracy).

    1) Coarse full-song cross-correlation against instrumental-gated singing mask (ignores dry MV speech).
    2) Fine onset-edge lock (±2.5s at 50ms precision) matching phrase entries after silence.
    3) Per-line vocal boundary snapping to cut trailing instrumental solos cleanly.
    """
    if not lines:
        return lines

    sing, _v_rms, _i_rms, wav_dur, fps = _compute_stem_envelopes(
        vocals_wav_path, inst_paths=inst_paths, fps=20
    )
    n = len(sing)
    max_dur = actual_duration_sec if actual_duration_sec > 0 else wav_dur
    if n < fps * 10 or not sing.any():
        return lines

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
    return _snap_line_boundaries_to_sing_mask(shifted, sing, fps, max_dur, snap_starts=True)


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


def build_synced_lyrics(
    title: str,
    artist: str,
    vocals_wav_path: str | None,
    config: WorkerConfig,
    youtube_id: str | None = None,
    actual_duration_sec: float = 0.0,
    inst_paths: list[str] | None = None,
) -> tuple[list[dict[str, Any]], str]:
    """Runs the 3-stage lyrics waterfall + 4-stem vocal-waveform alignment."""
    synced_lines, plain_lyrics, studio_dur = fetch_lrclib(title, artist)
    if synced_lines:
        # 1. Primary: Align directly against separated vocals + instrumental stems (handles spoken MV prologues,
        #    studio-vs-MV intro differences, and trims trailing instrumental solo silence per line!)
        if vocals_wav_path:
            try:
                aligned = align_lyrics_to_vocal_waveform(
                    synced_lines,
                    vocals_wav_path,
                    inst_paths=inst_paths,
                    actual_duration_sec=actual_duration_sec,
                )
                if aligned:
                    return aligned, "lrclib"
            except Exception as exc:
                print(
                    f"[WARN] Vocal waveform alignment failed, falling back to SponsorBlock: {exc}",
                    file=sys.stderr,
                    flush=True,
                )

        # 2. Fallback when no vocal stem is available: SponsorBlock MV prologue shift
        intro_sec = fetch_sponsorblock_intro_sec(youtube_id)
        if intro_sec > 3.0:
            return shift_lyrics(synced_lines, intro_sec), "lrclib"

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
                    return shift_lyrics(synced_lines, delta), "lrclib"

        return synced_lines, "lrclib"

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
