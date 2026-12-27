"""CTC forced alignment of KNOWN lyrics onto the isolated vocal stem (MMS_FA, torchaudio).

Why: free transcription (Whisper) + fuzzy matching drifts on sung Thai, melisma (เอื้อน),
held notes and instrument bleed. Forced alignment never invents or drops text: it only
decides WHEN each known syllable is sung.

Key safeguards for real karaoke singing:
  1. Clean lead-vocal extraction: uses UVR5 `lead_vocals.flac` when cached, else applies
     stereo mid-channel center-coherence emphasis + [100 Hz, 6500 Hz] bandpass to suppress
     wide-panned backing harmonies, reverb tails, kick/bass and cymbal bleed.
  2. Spoken number/ordinal expansion (`25th -> twenty fifth`, `18 -> eighteen`, Thai digits)
     ONLY for alignment targets so displayed text stays untouched.
  3. Leading/trailing melisma outlier tightening: pulls isolated first/last syllables that
     latched onto an adjacent vocal run/ad-lib back onto the main sung phrase.
  4. 50 Hz vocal-envelope word-end extension: holds the orange wipe through real melisma
     while stopping right at mid-line breaths/silence and capping trailing line ends so
     lines never stretch across instrumental solos.
  5. Local windowed glitch repair (on already-computed emissions) + crushed-line quality
     detection so rearranged/shortened live clips escalate to Whisper structure discovery.
"""

from __future__ import annotations

import math
import os
import re
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

import numpy as np

from config import resolve_binary

SAMPLE_RATE = 16000
ENV_FPS = 50
CHUNK_SEC = 20.0
CONTEXT_SEC = 1.0

_THAI_RE = re.compile(r"[\u0E00-\u0E7F]")
_LATIN_WORD_RE = re.compile(r"[A-Za-z0-9']+")
_NORM_KEEP_RE = re.compile(r"[^\u0E00-\u0E7Fa-z0-9]+")
_THAI_LEADING = "\u0E40\u0E41\u0E42\u0E43\u0E44"
_THAI_TRAILING = set(
    "\u0E30\u0E31\u0E32\u0E33\u0E34\u0E35\u0E36\u0E37\u0E38\u0E39\u0E3A"
    "\u0E45\u0E47\u0E48\u0E49\u0E4A\u0E4B\u0E4C\u0E4D\u0E4E"
)

_ORDINAL_RE = re.compile(r"\b(\d{1,2})(st|nd|rd|th)\b", re.IGNORECASE)
_INT_RE = re.compile(r"\b(\d{1,3})\b")
_THAI_DIGIT_MAP = {
    "๐": "ศูนย์",
    "๑": "หนึ่ง",
    "๒": "สอง",
    "๓": "สาม",
    "๔": "สี่",
    "๕": "ห้า",
    "๖": "หก",
    "๗": "เจ็ด",
    "๘": "แปด",
    "๙": "เก้า",
}
_ONES = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
]
_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
_ORDINAL_ONES = {
    1: "first",
    2: "second",
    3: "third",
    4: "fourth",
    5: "fifth",
    6: "sixth",
    7: "seventh",
    8: "eighth",
    9: "ninth",
    10: "tenth",
    11: "eleventh",
    12: "twelfth",
    13: "thirteenth",
    14: "fourteenth",
    15: "fifteenth",
    16: "sixteenth",
    17: "seventeenth",
    18: "eighteenth",
    19: "nineteenth",
    20: "twentieth",
    30: "thirtieth",
}

_model_lock = threading.Lock()
_cached: dict[str, Any] = {}
_uroman = None


def _get_uroman():
    global _uroman
    if _uroman is None:
        import uroman as ur

        _uroman = ur.Uroman()
    return _uroman


def _int_to_en_words(n: int) -> str:
    if n < 0 or n > 999:
        return str(n)
    if n < 20:
        return _ONES[n]
    if n < 100:
        t, r = divmod(n, 10)
        return _TENS[t] if r == 0 else f"{_TENS[t]} {_ONES[r]}"
    h, rem = divmod(n, 100)
    if rem == 0:
        return f"{_ONES[h]} hundred"
    return f"{_ONES[h]} hundred {_int_to_en_words(rem)}"


def _ordinal_to_en_words(n: int) -> str:
    if n in _ORDINAL_ONES:
        return _ORDINAL_ONES[n]
    if 21 <= n <= 39:
        t, r = divmod(n, 10)
        return f"{_TENS[t]} {_ORDINAL_ONES.get(r, _ONES[r])}"
    return _int_to_en_words(n)


def _expand_numbers_for_alignment(text: str) -> str:
    """Expands English ordinals/integers and Thai digits to spoken words for MMS_FA alignment."""
    if not text:
        return ""
    out = text
    for td, word in _THAI_DIGIT_MAP.items():
        if td in out:
            out = out.replace(td, f" {word} ")

    def _repl_ord(m: re.Match[str]) -> str:
        val = int(m.group(1))
        if 1 <= val <= 39:
            return _ordinal_to_en_words(val)
        return m.group(0)

    out = _ORDINAL_RE.sub(_repl_ord, out)
    out = _INT_RE.sub(lambda m: _int_to_en_words(int(m.group(1))), out)
    return out


def _romanize(text: str) -> str:
    if not text:
        return ""
    expanded = _expand_numbers_for_alignment(text)
    if _THAI_RE.search(expanded) or any(ord(c) > 127 for c in expanded):
        try:
            expanded = _get_uroman().romanize_string(expanded)
        except Exception:
            pass
    return expanded.lower()


def split_thai_clusters(chunk: str) -> list[str]:
    """Splits Thai text into display-safe character clusters (never splits a mark from its base)."""
    clusters: list[str] = []
    cur = ""
    for ch in chunk:
        if ch in _THAI_TRAILING and cur:
            cur += ch
            continue
        if cur and not (cur[-1] in _THAI_LEADING):
            clusters.append(cur)
            cur = ""
        cur += ch
    if cur:
        clusters.append(cur)
    return clusters


def _line_units(text: str) -> list[dict[str, Any]]:
    """Splits a lyric line into alignment units: Latin words, or space-separated Thai chunks."""
    units: list[dict[str, Any]] = []
    for raw in text.split():
        if _THAI_RE.search(raw):
            units.append({"text": raw, "thai": True})
        else:
            if _LATIN_WORD_RE.search(raw):
                units.append({"text": raw, "thai": False})
            elif units:
                units[-1]["text"] += " " + raw
    return units


def _load_model(device: str, cache_dir: Path | None = None):
    with _model_lock:
        key = f"mms_fa:{device}"
        if key in _cached:
            return _cached[key]

        default_torch_home = (
            (Path(cache_dir) / "torch")
            if cache_dir is not None
            else (Path(__file__).resolve().parent / ".cache" / "torch")
        )
        default_torch_home.mkdir(parents=True, exist_ok=True)
        torch_home = Path(os.environ.setdefault("TORCH_HOME", str(default_torch_home)))
        checkpoints_dir = torch_home / "hub" / "checkpoints"

        has_local_ckpt = False
        if checkpoints_dir.is_dir():
            for candidate in (
                checkpoints_dir / "model.pt",
                checkpoints_dir / "ctc_alignment_base_960h.pt",
            ):
                if candidate.is_file() and candidate.stat().st_size > 0:
                    has_local_ckpt = True
                    break
            if not has_local_ckpt:
                has_local_ckpt = any(
                    p.is_file() and p.stat().st_size > 0
                    for p in checkpoints_dir.glob("*.pt")
                )

        if has_local_ckpt:
            print(
                f"[forced-align] Using local cached MMS_FA checkpoint in {checkpoints_dir} (no download needed)",
                file=sys.stderr,
                flush=True,
            )
        else:
            print(
                f"[forced-align] MMS_FA checkpoint not found locally; performing one-time download to {checkpoints_dir}...",
                file=sys.stderr,
                flush=True,
            )

        import torch  # noqa: F401
        from torchaudio.pipelines import MMS_FA as bundle

        model = bundle.get_model(with_star=True).to(device).eval()
        labels = bundle.get_dict(star="*")
        _cached.clear()
        _cached[key] = (model, labels)
        return model, labels


def release_model() -> None:
    with _model_lock:
        _cached.clear()
    try:
        import gc

        import torch

        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _decode_mono_16k_ffmpeg(audio_path: str) -> np.ndarray:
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
        str(SAMPLE_RATE),
        "pipe:1",
    ]
    res = subprocess.run(cmd, capture_output=True, check=False)
    if res.returncode != 0 or not res.stdout:
        err = res.stderr.decode("utf-8", errors="ignore").strip()[:300]
        raise RuntimeError(f"FFmpeg 16k decode failed ({res.returncode}): {err}")
    return np.frombuffer(res.stdout, dtype=np.float32).copy()


def _prepare_audio(audio: np.ndarray) -> np.ndarray:
    """Band-limits the 16kHz vocal stem to [100 Hz, 6500 Hz] and peak-normalizes to 0.9."""
    if len(audio) == 0:
        return audio.astype(np.float32, copy=False)
    try:
        from scipy.signal import butter, sosfiltfilt

        if len(audio) > 64:
            sos = butter(4, [100.0, 6500.0], btype="bandpass", fs=SAMPLE_RATE, output="sos")
            audio = sosfiltfilt(sos, audio).astype(np.float32)
    except Exception:
        pass
    peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
    if peak > 1e-6:
        audio = (audio / peak * 0.9).astype(np.float32)
    return audio.astype(np.float32, copy=False)


def compute_vocal_envelope(
    audio_16k: np.ndarray,
    fps: int = ENV_FPS,
) -> tuple[np.ndarray, float, int]:
    """Computes a 50 Hz vocal RMS envelope and adaptive active-singing floor."""
    hop = max(1, SAMPLE_RATE // fps)
    n = len(audio_16k) // hop
    if n <= 0:
        return np.zeros(0, dtype=np.float32), 0.015, fps
    v_rms = np.sqrt(np.mean(audio_16k[: n * hop].reshape(n, hop) ** 2, axis=1)).astype(np.float32)
    v_nz = v_rms[v_rms > 0.004]
    v_thr = max(0.015, float(np.percentile(v_nz, 85)) * 0.14) if len(v_nz) > 0 else 0.015
    return v_rms, v_thr, fps


def load_clean_vocal_for_alignment(
    vocals_path: str,
    lead_vocals_path: str | None = None,
) -> tuple[np.ndarray, np.ndarray, float, int]:
    """Loads clean lead vocals (preferring UVR5 lead stem, else stereo center-coherence emphasis).

    Returns `(audio_16k, v_rms, v_thr, env_fps)`.
    """
    src_path = vocals_path
    used_lead = False
    if lead_vocals_path and Path(lead_vocals_path).exists():
        src_path = lead_vocals_path
        used_lead = True

    audio_16k: np.ndarray | None = None
    try:
        import soundfile as sf
        from scipy.signal import resample_poly

        data, sr = sf.read(src_path, dtype="float32")
        if data.ndim == 2 and data.shape[1] >= 2:
            mid = 0.5 * (data[:, 0] + data[:, 1])
            side = 0.5 * (data[:, 0] - data[:, 1])
            m_rms_all = float(np.sqrt(np.mean(mid**2) + 1e-12))
            s_rms_all = float(np.sqrt(np.mean(side**2) + 1e-12))
            if not used_lead and m_rms_all > 1e-5 and s_rms_all > 0.15 * m_rms_all:
                win = max(1, int(sr * 0.05))  # 50 ms frame RMS
                n_frames = len(mid) // win
                if n_frames >= 2:
                    m_env = np.sqrt(np.mean(mid[: n_frames * win].reshape(n_frames, win) ** 2, axis=1))
                    s_env = np.sqrt(np.mean(side[: n_frames * win].reshape(n_frames, win) ** 2, axis=1))
                    gain_frames = np.clip(m_env / (m_env + 0.65 * s_env + 1e-6), 0.25, 1.0).astype(
                        np.float32
                    )
                    frame_x = (np.arange(n_frames, dtype=np.float32) + 0.5) * win
                    sample_x = np.arange(len(mid), dtype=np.float32)
                    gain = np.interp(sample_x, frame_x, gain_frames).astype(np.float32)
                    mono = (mid * gain).astype(np.float32)
                else:
                    mono = mid.astype(np.float32)
            else:
                mono = mid.astype(np.float32)
        else:
            mono = data.astype(np.float32, copy=False)

        if int(sr) != SAMPLE_RATE and int(sr) > 0:
            g = math.gcd(int(sr), SAMPLE_RATE)
            up = SAMPLE_RATE // g
            down = int(sr) // g
            audio_16k = resample_poly(mono, up, down).astype(np.float32)
        else:
            audio_16k = mono
    except Exception:
        audio_16k = _decode_mono_16k_ffmpeg(src_path)

    audio_16k = _prepare_audio(audio_16k)
    v_rms, v_thr, fps = compute_vocal_envelope(audio_16k, fps=ENV_FPS)
    return audio_16k, v_rms, v_thr, fps


def _compute_emission(audio: np.ndarray, model, device: str):
    import torch

    chunk = int(CHUNK_SEC * SAMPLE_RATE)
    ctx = int(CONTEXT_SEC * SAMPLE_RATE)
    frames: list[torch.Tensor] = []
    total_frames = 0
    pos = 0
    with torch.inference_mode():
        while pos < len(audio):
            a0 = max(0, pos - ctx)
            a1 = min(len(audio), pos + chunk + ctx)
            wav = torch.from_numpy(audio[a0:a1]).to(device)[None]
            em, _ = model(wav)
            em = torch.log_softmax(em, dim=-1)[0].float().cpu()
            n_em = em.shape[0]
            spf = (a1 - a0) / float(n_em)
            k0 = int(round((pos - a0) / spf))
            k1 = int(round((min(len(audio), pos + chunk) - a0) / spf))
            frames.append(em[k0:k1])
            total_frames += k1 - k0
            pos += chunk
    emission = torch.cat(frames, dim=0)
    sec_per_frame = len(audio) / float(SAMPLE_RATE) / float(max(1, total_frames))
    return emission, sec_per_frame


def _tighten_melisma_outliers(
    words: list[dict[str, Any]],
    prev_line_end: float = 0.0,
) -> list[dict[str, Any]]:
    """Pulls isolated leading/trailing syllables that latched onto an adjacent melisma/ad-lib
    back onto the main sung phrase.

    Expects each word to carry `raw_start`, `raw_end`, `text` (and optional `thai` bool).
    """
    if len(words) < 3:
        return words

    out = [dict(w) for w in words]
    total_chars = max(1, sum(len(str(w.get("text") or "")) for w in out))

    # Iteratively fix up to 3 passes (intra-token melisma stretches & inter-word gaps)
    for _ in range(3):
        changed = False

        # Pass A: single cluster/word whose raw_end - raw_start spans > 1.8s across a melisma/pause
        for i in range(len(out)):
            span_dur = float(out[i]["raw_end"]) - float(out[i]["raw_start"])
            if span_dur <= 1.8:
                continue

            left_cnt = i + 1
            right_cnt = len(out) - i
            left_chars = sum(len(str(w.get("text") or "")) for w in out[:left_cnt])
            right_chars = sum(len(str(w.get("text") or "")) for w in out[i:])

            if left_cnt <= 3 or (left_chars / float(total_chars)) <= 0.28:
                anchor = float(out[i]["raw_end"])
                step = 0.16 if out[0].get("thai") else 0.26
                new_start = max(prev_line_end + 0.02, anchor - step * left_cnt)
                actual_step = max(0.05, (anchor - new_start) / float(left_cnt))
                for k in range(left_cnt):
                    ws = new_start + k * actual_step
                    we = min(anchor, ws + actual_step)
                    out[k]["raw_start"] = ws
                    out[k]["raw_end"] = max(ws + 0.04, we)
                    out[k]["start"] = ws
                    out[k]["end"] = max(ws + 0.04, we)
                changed = True
                break

            if right_cnt <= 3 or (right_chars / float(total_chars)) <= 0.28:
                anchor = float(out[i]["raw_start"])
                step = 0.16 if out[-1].get("thai") else 0.26
                for idx_r, k in enumerate(range(i, len(out))):
                    ws = anchor + idx_r * step
                    we = ws + step
                    out[k]["raw_start"] = ws
                    out[k]["raw_end"] = we
                    out[k]["start"] = ws
                    out[k]["end"] = we
                changed = True
                break

        if changed:
            continue

        # Pass B: gap > 1.8s between consecutive words/clusters
        for i in range(len(out) - 1):
            gap = float(out[i + 1]["raw_start"]) - float(out[i]["raw_end"])
            if gap <= 1.8:
                continue

            left_cnt = i + 1
            right_cnt = len(out) - left_cnt
            left_chars = sum(len(str(w.get("text") or "")) for w in out[:left_cnt])
            right_chars = sum(len(str(w.get("text") or "")) for w in out[left_cnt:])

            if left_cnt <= 3 or (left_chars / float(total_chars)) <= 0.28:
                # Leading fragment pulled early onto a preceding melisma (e.g. Move On แบบใด line 0)
                anchor = float(out[i + 1]["raw_start"])
                step = 0.16 if out[0].get("thai") else 0.26
                total_pull = step * left_cnt
                new_start = max(prev_line_end + 0.02, anchor - total_pull)
                actual_step = max(0.05, (anchor - new_start) / float(left_cnt))
                for k in range(left_cnt):
                    ws = new_start + k * actual_step
                    we = min(anchor, ws + actual_step)
                    out[k]["raw_start"] = ws
                    out[k]["raw_end"] = max(ws + 0.04, we)
                    out[k]["start"] = ws
                    out[k]["end"] = max(ws + 0.04, we)
                changed = True
                break

            if right_cnt <= 3 or (right_chars / float(total_chars)) <= 0.28:
                # Trailing fragment pulled late onto a subsequent ad-lib/echo
                anchor = float(out[i]["raw_end"])
                step = 0.16 if out[-1].get("thai") else 0.26
                for idx_r, k in enumerate(range(left_cnt, len(out))):
                    ws = anchor + idx_r * step
                    we = ws + step
                    out[k]["raw_start"] = ws
                    out[k]["raw_end"] = we
                    out[k]["start"] = ws
                    out[k]["end"] = we
                changed = True
                break

        if not changed:
            break

    return out


def _walk_active_vocal_end(
    v_rms: np.ndarray | None,
    v_thr: float,
    env_fps: int,
    start_sec: float,
    max_end_sec: float,
    min_dip_sec: float = 0.16,
) -> float:
    """Walks forward in the vocal RMS envelope until singing drops below `v_thr` for `min_dip_sec`."""
    if v_rms is None or len(v_rms) == 0 or max_end_sec <= start_sec:
        return start_sec
    n = len(v_rms)
    f0 = max(0, min(n - 1, int(round(start_sec * env_fps))))
    f1 = max(f0, min(n, int(round(max_end_sec * env_fps))))
    dip_frames_needed = max(1, int(round(min_dip_sec * env_fps)))

    last_active = f0
    dip_run = 0
    for f in range(f0, f1):
        if float(v_rms[f]) > v_thr:
            last_active = f
            dip_run = 0
        else:
            dip_run += 1
            if dip_run >= dip_frames_needed:
                break
    return max(start_sec, min(max_end_sec, (last_active + 1) / float(env_fps)))


def _extend_word_ends_with_envelope(
    raw_lines: list[dict[str, Any]],
    v_rms: np.ndarray | None,
    v_thr: float,
    env_fps: int,
    audio_dur: float,
) -> list[dict[str, Any]]:
    """Extends raw CTC word ends using the vocal envelope: holds melisma, pauses at silence, caps tails."""
    out: list[dict[str, Any]] = []
    n_lines = len(raw_lines)

    for idx, ln in enumerate(raw_lines):
        raw_words = ln.get("words") or []
        text = str(ln.get("text") or "")
        if not raw_words:
            out.append(
                {
                    "start": round(max(0.0, float(ln.get("start") or 0.0)), 3),
                    "end": round(max(0.35, float(ln.get("end") or 0.35)), 3),
                    "text": text,
                    "words": [],
                }
            )
            continue

        # Determine upper bound from next line's start
        next_line_st = audio_dur if audio_dur > 0 else float(raw_words[-1]["raw_end"]) + 4.0
        for nxt in raw_lines[idx + 1 :]:
            nxt_words = nxt.get("words") or []
            if nxt_words:
                next_line_st = max(float(raw_words[0]["raw_start"]) + 0.35, float(nxt_words[0]["raw_start"]) - 0.05)
                break
            if float(nxt.get("start") or 0.0) > float(raw_words[0]["raw_start"]):
                next_line_st = max(float(raw_words[0]["raw_start"]) + 0.35, float(nxt["start"]) - 0.05)
                break

        words: list[dict[str, Any]] = []
        for wi, w in enumerate(raw_words):
            rs = max(0.0, float(w.get("raw_start", w["start"])))
            re_t = max(rs + 0.04, float(w.get("raw_end", w["end"])))
            if wi < len(raw_words) - 1:
                nxt_st = max(rs + 0.04, float(raw_words[wi + 1].get("raw_start", raw_words[wi + 1]["start"])))
                if nxt_st - re_t <= 0.35:
                    w_end = max(re_t, nxt_st)
                else:
                    cap_end = min(nxt_st, rs + 3.5)
                    env_end = _walk_active_vocal_end(v_rms, v_thr, env_fps, re_t, cap_end, min_dip_sec=0.16)
                    w_end = max(re_t, min(nxt_st, env_end + 0.04))
            else:
                cap_end = min(next_line_st, rs + 2.4)
                env_end = _walk_active_vocal_end(v_rms, v_thr, env_fps, re_t, cap_end, min_dip_sec=0.18)
                w_end = max(re_t + 0.06, min(next_line_st, env_end + 0.08))
            words.append({"start": rs, "end": max(rs + 0.04, w_end), "text": str(w["text"])})

        line_start = words[0]["start"]
        max_line_span = min(10.0, max(4.5, len(text.strip()) * 0.34))
        line_end = min(next_line_st, words[-1]["end"], line_start + max_line_span)
        line_end = max(line_start + 0.35, line_end)

        clean_words = []
        for w in words:
            ws = min(max(w["start"], line_start), max(line_start, line_end - 0.02))
            we = min(max(w["end"], ws + 0.02), line_end)
            clean_words.append({"start": round(ws, 3), "end": round(we, 3), "text": w["text"]})

        out.append(
            {
                "start": round(line_start, 3),
                "end": round(line_end, 3),
                "text": text,
                "words": clean_words,
            }
        )

    return out


def _build_line_targets(
    text: str,
    labels: dict[str, int],
) -> tuple[list[int], list[dict[str, Any]]]:
    targets: list[int] = []
    units_plan: list[dict[str, Any]] = []
    for unit in _line_units(text):
        rom = "".join(ch for ch in _romanize(unit["text"]) if ch in labels and ch not in ("*", "-"))
        t0 = len(targets)
        targets.extend(labels[ch] for ch in rom)
        units_plan.append({**unit, "t0": t0, "t1": len(targets)})
    return targets, units_plan


def _spans_to_raw_words(
    spans: list[Any],
    units_plan: list[dict[str, Any]],
    spf: float,
    frame_offset: int = 0,
) -> tuple[list[dict[str, Any]], float]:
    words: list[dict[str, Any]] = []
    tok_scores: list[float] = []
    for unit in units_plan:
        t0, t1 = unit["t0"], unit["t1"]
        if t1 <= t0:
            continue
        uspans = spans[t0:t1]
        tok_scores.extend(float(s.score) for s in uspans)
        u_st = (uspans[0].start + frame_offset) * spf
        u_en = (uspans[-1].end + frame_offset) * spf
        if unit["thai"]:
            clusters = split_thai_clusters(unit["text"])
            k = max(1, len(clusters))
            for ci, cl in enumerate(clusters):
                si = min(len(uspans) - 1, int(ci * len(uspans) / k))
                ei = min(len(uspans), int((ci + 1) * len(uspans) / k))
                c_st = (uspans[si].start + frame_offset) * spf
                c_en = (uspans[max(si, ei - 1)].end + frame_offset) * spf if ci < k - 1 else u_en
                c_en = max(c_st + 0.04, c_en)
                words.append(
                    {
                        "start": c_st,
                        "end": c_en,
                        "raw_start": c_st,
                        "raw_end": c_en,
                        "text": cl,
                        "thai": True,
                    }
                )
        else:
            u_en = max(u_st + 0.05, u_en)
            words.append(
                {
                    "start": u_st,
                    "end": u_en,
                    "raw_start": u_st,
                    "raw_end": u_en,
                    "text": unit["text"],
                    "thai": False,
                }
            )
    score = float(np.mean(tok_scores)) if tok_scores else 0.0
    return words, score


def _repair_isolated_studio_glitches(
    raw_lines: list[dict[str, Any]],
    line_scores: list[float],
    prior_lines: list[dict[str, Any]],
    emission,
    spf: float,
    labels: dict[str, int],
) -> None:
    """Repairs single isolated low-confidence lines on studio tracks using a fast sliced emission pass."""
    import torch
    import torchaudio.functional as F

    n = len(raw_lines)
    if n < 3 or len(prior_lines) != n:
        return

    deltas = [
        float(raw_lines[i]["start"]) - float(prior_lines[i].get("start") or 0.0) for i in range(n)
    ]
    star = labels["*"]
    n_frames = emission.shape[0]

    for i in range(1, n - 1):
        if line_scores[i] >= 0.05:
            continue
        d_prev, d_next = deltas[i - 1], deltas[i + 1]
        if abs(d_prev - d_next) > 1.0:
            continue
        nbr_delta = 0.5 * (d_prev + d_next)
        if abs(deltas[i] - nbr_delta) <= 1.5:
            continue

        prev_end = float(raw_lines[i - 1]["end"])
        next_start = float(raw_lines[i + 1]["start"])
        p_st = float(prior_lines[i].get("start") or 0.0) + nbr_delta
        p_en = float(prior_lines[i].get("end") or (p_st + 3.0)) + nbr_delta

        win_st = max(prev_end, p_st - 1.5)
        win_en = min(next_start, p_en + 1.5)
        f0 = max(0, int(round(win_st / spf)))
        f1 = min(n_frames, int(round(win_en / spf)))

        text = str(raw_lines[i].get("text") or "")
        line_tgts, units_plan = _build_line_targets(text, labels)
        if line_tgts and (f1 - f0) > len(line_tgts) + 4 and (win_en - win_st) >= 0.8:
            try:
                sub_tgt = torch.tensor([[star, *line_tgts, star]], dtype=torch.int32)
                sub_al, sub_sc = F.forced_align(emission[None, f0:f1], sub_tgt, blank=0)
                sub_spans = F.merge_tokens(sub_al[0], sub_sc[0].exp(), blank=0)
                if len(sub_spans) == len(line_tgts) + 2:
                    repaired_words, repaired_score = _spans_to_raw_words(
                        sub_spans[1:-1], units_plan, spf, frame_offset=f0
                    )
                    if repaired_words:
                        repaired_words = _tighten_melisma_outliers(repaired_words, prev_line_end=prev_end)
                        raw_lines[i]["words"] = repaired_words
                        raw_lines[i]["start"] = repaired_words[0]["raw_start"]
                        raw_lines[i]["end"] = repaired_words[-1]["raw_end"]
                        line_scores[i] = max(line_scores[i], repaired_score)
                        deltas[i] = raw_lines[i]["start"] - float(prior_lines[i].get("start") or 0.0)
                        continue
            except Exception:
                pass

        # Fallback: interpolate cleanly from studio prior bounded between neighbors
        clamped_st = max(prev_end + 0.03, min(next_start - 0.35, p_st))
        clamped_en = max(clamped_st + 0.3, min(next_start - 0.03, p_en))
        raw_lines[i]["start"] = clamped_st
        raw_lines[i]["end"] = clamped_en
        raw_lines[i]["words"] = []


def force_align_lines(
    lines: list[dict[str, Any]],
    audio_16k: np.ndarray,
    device: str | None = None,
    v_rms: np.ndarray | None = None,
    v_thr: float = 0.015,
    env_fps: int = ENV_FPS,
    prior_lines: list[dict[str, Any]] | None = None,
    allow_local_repair: bool = False,
) -> tuple[list[dict[str, Any]], list[float], dict[str, Any]] | None:
    """Aligns lyric lines (in sung order) to vocals.

    Returns `(aligned_lines, per_line_scores, quality_meta)` or `None`.
    """
    import torch
    import torchaudio.functional as F

    if not lines or len(audio_16k) < SAMPLE_RATE * 5:
        return None
    if device is None:
        device = "cuda" if torch.cuda.is_available() else "cpu"

    try:
        model, labels = _load_model(device)
    except Exception as exc:
        if device != "cpu":
            print(f"[WARN] MMS_FA on {device} failed ({exc}), retrying on CPU", file=sys.stderr, flush=True)
            release_model()
            return force_align_lines(
                lines,
                audio_16k,
                device="cpu",
                v_rms=v_rms,
                v_thr=v_thr,
                env_fps=env_fps,
                prior_lines=prior_lines,
                allow_local_repair=allow_local_repair,
            )
        raise

    star = labels["*"]
    audio = _prepare_audio(audio_16k)
    if v_rms is None:
        v_rms, v_thr, env_fps = compute_vocal_envelope(audio, fps=env_fps)
    audio_dur = len(audio) / float(SAMPLE_RATE)

    try:
        emission, spf = _compute_emission(audio, model, device)
    except RuntimeError as exc:
        if device != "cpu" and "out of memory" in str(exc).lower():
            release_model()
            return force_align_lines(
                lines,
                audio_16k,
                device="cpu",
                v_rms=v_rms,
                v_thr=v_thr,
                env_fps=env_fps,
                prior_lines=prior_lines,
                allow_local_repair=allow_local_repair,
            )
        raise

    # Build target sequence: * line1 * line2 * ... *  (star absorbs intros, solos, ad-libs, banter)
    targets: list[int] = [star]
    plan: list[list[dict[str, Any]]] = []
    for ln in lines:
        line_tgts, units_plan = _build_line_targets(str(ln.get("text") or ""), labels)
        offset = len(targets)
        targets.extend(line_tgts)
        for u in units_plan:
            u["t0"] += offset
            u["t1"] += offset
        plan.append(units_plan)
        targets.append(star)

    n_frames = emission.shape[0]
    if len(targets) * 1.05 >= n_frames or len(targets) < 4:
        return None

    tgt = torch.tensor([targets], dtype=torch.int32)
    aligned, scores = F.forced_align(emission[None], tgt, blank=0)
    spans = F.merge_tokens(aligned[0], scores[0].exp(), blank=0)
    if len(spans) != len(targets):
        print(
            f"[WARN] Forced-align span mismatch ({len(spans)} vs {len(targets)})",
            file=sys.stderr,
            flush=True,
        )
        return None

    raw_lines: list[dict[str, Any]] = []
    line_scores: list[float] = []
    prev_end = 0.0
    for ln, units_plan in zip(lines, plan):
        words, score = _spans_to_raw_words(spans, units_plan, spf, frame_offset=0)
        if not words:
            st = max(prev_end, float(ln.get("start") or prev_end))
            en = max(st + 0.4, float(ln.get("end") or (st + 2.0)))
            raw_lines.append({"start": st, "end": en, "text": str(ln.get("text") or ""), "words": []})
            line_scores.append(0.0)
            prev_end = en
            continue

        words = _tighten_melisma_outliers(words, prev_line_end=prev_end)
        st = float(words[0]["raw_start"])
        en = max(st + 0.1, float(words[-1]["raw_end"]))
        raw_lines.append({"start": st, "end": en, "text": str(ln.get("text") or ""), "words": words})
        line_scores.append(score)
        prev_end = en

    if allow_local_repair and prior_lines and len(prior_lines) == len(raw_lines):
        _repair_isolated_studio_glitches(raw_lines, line_scores, prior_lines, emission, spf, labels)

    final_lines = _extend_word_ends_with_envelope(raw_lines, v_rms, v_thr, env_fps, audio_dur)

    # Enforce strict monotonic non-overlapping timestamps
    for idx in range(1, len(final_lines)):
        prev = final_lines[idx - 1]
        cur = final_lines[idx]
        if float(cur["start"]) < float(prev["start"]) + 0.15:
            cur["start"] = round(float(prev["start"]) + 0.15, 3)
        if float(prev["end"]) > float(cur["start"]):
            prev["end"] = round(max(float(prev["start"]) + 0.2, float(cur["start"]) - 0.02), 3)
        cur["end"] = round(max(float(cur["end"]), float(cur["start"]) + 0.3), 3)
        for item in (prev, cur):
            for w in item.get("words") or []:
                w["start"] = round(min(max(float(w["start"]), float(item["start"])), float(item["end"]) - 0.02), 3)
                w["end"] = round(min(max(float(w["end"]), float(w["start"]) + 0.02), float(item["end"])), 3)

    # Compute crushed/unmatched line diagnostics (detects shortened/rearranged live clips)
    checked = 0
    crushed = 0
    for ln, sc in zip(final_lines, line_scores):
        norm = _NORM_KEEP_RE.sub("", str(ln.get("text") or "").lower())
        if len(norm) < 8:
            continue
        checked += 1
        dur = float(ln["end"]) - float(ln["start"])
        if sc < 0.035 and dur < max(0.55, 0.045 * len(norm)):
            crushed += 1

    meta = {
        "median_score": float(np.median(line_scores)) if line_scores else 0.0,
        "crushed_count": crushed,
        "crushed_ratio": (crushed / float(checked)) if checked > 0 else 0.0,
        "line_count": len(final_lines),
        "audio_dur": audio_dur,
    }
    return final_lines, line_scores, meta


def align_lines_to_vocals(
    lines: list[dict[str, Any]],
    vocals_wav_path: str,
    lead_vocals_path: str | None = None,
    prior_lines: list[dict[str, Any]] | None = None,
    allow_local_repair: bool = False,
    unload_after: bool = True,
) -> tuple[list[dict[str, Any]], dict[str, Any]] | None:
    """High-level entry point: loads clean lead vocals, runs CTC forced alignment, releases VRAM."""
    if os.getenv("DISABLE_FORCED_ALIGN", "").strip().lower() in ("1", "true", "yes"):
        return None
    if not lines:
        return None
    try:
        audio_16k, v_rms, v_thr, fps = load_clean_vocal_for_alignment(
            vocals_wav_path, lead_vocals_path=lead_vocals_path
        )
        res = force_align_lines(
            lines,
            audio_16k,
            v_rms=v_rms,
            v_thr=v_thr,
            env_fps=fps,
            prior_lines=prior_lines,
            allow_local_repair=allow_local_repair,
        )
        if res is None:
            return None
        aligned, _scores, meta = res
        print(
            f"[INFO] Forced alignment aligned {len(aligned)} lines "
            f"(median_score={meta['median_score']:.3f}, crushed={meta['crushed_count']}/{len(aligned)}, "
            f"lead_stem={bool(lead_vocals_path and Path(lead_vocals_path).exists())}).",
            file=sys.stderr,
            flush=True,
        )
        return aligned, meta
    except Exception as exc:
        print(f"[WARN] Forced alignment skipped due to error: {exc}", file=sys.stderr, flush=True)
        return None
    finally:
        if unload_after:
            release_model()
