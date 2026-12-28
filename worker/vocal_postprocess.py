"""Studio-grade vocal loudness & dynamic contour matching + backing-vocal remixing.

Fixes two classic RVC v2 audio issues cleanly in pure NumPy + SoundFile (~0.5s CPU, 0 VRAM):
1. Uneven loudness between original singer and RVC cloned voice (locks global active-vocal RMS
   and tracks soft-verse / loud-chorus dynamic contour without boosting breath/silence noise).
2. Clean phase-safe stereo remixing of RVC-converted Lead Vocals with original UVR Backing Vocals
   / harmonies + soft-knee true-peak limiting.
"""

from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

from config import resolve_binary


def _read_audio_at_sr(path: Path, target_sr: int = 44100) -> tuple[np.ndarray, int]:
    """Reads an audio file as float32 `(N, C)` at `target_sr` (FFmpeg resample if needed)."""
    try:
        info = sf.info(str(path))
        if int(info.samplerate) == target_sr:
            data, sr = sf.read(str(path), dtype="float32", always_2d=True)
            return data, int(sr)
    except Exception:
        pass

    ffmpeg = resolve_binary("ffmpeg")
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
        tmp_path = Path(tf.name)
    try:
        res = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(path),
                "-ar",
                str(target_sr),
                "-c:a",
                "pcm_f32le",
                str(tmp_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode != 0 or not tmp_path.exists():
            raise RuntimeError(f"FFmpeg resample failed for {path.name}: {res.stderr.strip()[:200]}")
        data, sr = sf.read(str(tmp_path), dtype="float32", always_2d=True)
        return data, int(sr)
    finally:
        tmp_path.unlink(missing_ok=True)


def _to_mono(arr: np.ndarray) -> np.ndarray:
    if arr.ndim == 1:
        return arr.astype(np.float32, copy=False)
    return arr.mean(axis=1).astype(np.float32, copy=False)


def _to_stereo(arr: np.ndarray) -> np.ndarray:
    if arr.ndim == 1:
        return np.stack([arr, arr], axis=1).astype(np.float32, copy=False)
    if arr.shape[1] == 1:
        return np.repeat(arr, 2, axis=1).astype(np.float32, copy=False)
    return arr[:, :2].astype(np.float32, copy=False)


def _fit_length(arr: np.ndarray, target_len: int) -> np.ndarray:
    n = arr.shape[0]
    if n == target_len:
        return arr
    if n > target_len:
        return arr[:target_len]
    pad_shape = ((0, target_len - n),) + ((0, 0),) * (arr.ndim - 1)
    return np.pad(arr, pad_shape, mode="constant", constant_values=0.0)


def _frame_rms(mono: np.ndarray, hop: int) -> np.ndarray:
    n_frames = max(1, len(mono) // hop)
    trimmed = mono[: n_frames * hop]
    if len(trimmed) < hop:
        return np.array([float(np.sqrt(np.mean(mono**2) + 1e-12))], dtype=np.float32)
    frames = trimmed.reshape(n_frames, hop)
    return np.sqrt(np.mean(frames**2, axis=1) + 1e-12).astype(np.float32)


def _smooth_1d(arr: np.ndarray, width: int) -> np.ndarray:
    if width <= 1 or len(arr) <= 2:
        return arr.copy()
    # Triangular kernel for smooth zero-ringing envelope transitions
    half = max(1, width // 2)
    ramp = np.arange(1, half + 2, dtype=np.float32)
    kernel = np.concatenate([ramp, ramp[-2::-1]])
    kernel = kernel / float(kernel.sum())
    pad = len(kernel) // 2
    padded = np.pad(arr, (pad, pad), mode="edge")
    return np.convolve(padded, kernel, mode="valid")[: len(arr)].astype(np.float32)


def _active_vocal_rms(ref_rms: np.ndarray, target_rms: np.ndarray) -> tuple[float, float, np.ndarray]:
    nz = ref_rms[ref_rms > 0.002]
    thr = max(0.008, float(np.percentile(nz, 20)) * 0.6) if len(nz) > 0 else 0.008
    active = (ref_rms > thr) & (target_rms > 0.004)
    if not np.any(active):
        active = ref_rms > thr
    if not np.any(active):
        return float(np.mean(ref_rms)), float(np.mean(target_rms)), active
    return (
        float(np.sqrt(np.mean(ref_rms[active] ** 2) + 1e-12)),
        float(np.sqrt(np.mean(target_rms[active] ** 2) + 1e-12)),
        active,
    )


def _soft_limit_stereo(stereo: np.ndarray, knee: float = 0.90, ceiling: float = 0.97) -> np.ndarray:
    """Smooth true-peak soft-knee limiter preventing harsh digital clipping."""
    mag = np.abs(stereo)
    over = mag > knee
    if not np.any(over):
        return stereo
    out = stereo.copy()
    headroom = max(0.01, ceiling - knee)
    excess = (mag[over] - knee) / headroom
    limited = knee + headroom * np.tanh(excess)
    out[over] = np.sign(stereo[over]) * limited
    return np.clip(out, -ceiling, ceiling).astype(np.float32, copy=False)


def match_vocal_loudness_and_mix(
    ref_lead_wav: Path,
    rvc_lead_wav: Path,
    out_wav: Path,
    backing_wav: Path | None = None,
    full_orig_wav: Path | None = None,
    match_loudness: bool = True,
    backing_gain: float = 0.92,
    contour_strength: float = 0.60,
    target_sr: int = 44100,
    target_gain_boost: float = 1.0,
) -> dict[str, float]:
    """Matches RVC cloned vocal loudness & phrase dynamics to the original singer and remixes backing vocals."""
    ref_data, sr = _read_audio_at_sr(ref_lead_wav, target_sr=target_sr)
    rvc_data, _ = _read_audio_at_sr(rvc_lead_wav, target_sr=target_sr)

    target_len = ref_data.shape[0]
    rvc_data = _fit_length(rvc_data, target_len)

    ref_mono = _to_mono(ref_data)
    rvc_mono = _to_mono(rvc_data)
    hop = max(256, int(round(sr * 0.05)))  # 50ms analysis frames

    ref_rms = _frame_rms(ref_mono, hop)
    rvc_rms_before = _frame_rms(rvc_mono, hop)
    ref_act_before, rvc_act_before, active_mask = _active_vocal_rms(ref_rms, rvc_rms_before)
    before_delta_db = float(20.0 * np.log10(max(rvc_act_before, 1e-6) / max(ref_act_before, 1e-6)))

    rvc_stereo = _to_stereo(rvc_data).copy()
    global_gain = 1.0
    boost = float(np.clip(target_gain_boost, 0.5, 2.0))

    if match_loudness and ref_act_before > 0.002 and rvc_act_before > 0.0005:
        # Stage 1: Global active-vocal RMS lock (with optional perceptual presence boost)
        global_gain = float(np.clip((ref_act_before * boost) / max(rvc_act_before, 1e-6), 0.30, 4.50))
        rvc_stereo *= global_gain

        # Stage 2: Smooth phrase-level dynamic contour tracking (soft verses vs loud choruses)
        if contour_strength > 0.0 and len(ref_rms) >= 4:
            rvc_rms_scaled = rvc_rms_before * global_gain
            ref_smooth = _smooth_1d(ref_rms * boost, 4)
            rvc_smooth = _smooth_1d(rvc_rms_scaled, 4)

            nz = ref_rms[ref_rms > 0.002]
            thr = max(0.008, float(np.percentile(nz, 20)) * 0.6) if len(nz) > 0 else 0.008

            frame_gains = np.ones(len(ref_rms), dtype=np.float32)
            active_contour = (ref_smooth > thr * boost) & (rvc_smooth > 0.004)
            if np.any(active_contour):
                raw_ratio = ref_smooth[active_contour] / np.maximum(rvc_smooth[active_contour], 1e-6)
                shaped = np.power(raw_ratio, float(np.clip(contour_strength, 0.0, 1.0)))
                frame_gains[active_contour] = np.clip(shaped, 0.55, 1.85)

            # Smooth transitions across ~150ms so there are zero clicks or breathing artifacts
            smooth_gains = _smooth_1d(frame_gains, 3)
            frame_centers = (np.arange(len(smooth_gains), dtype=np.float32) + 0.5) * float(hop)
            sample_idx = np.arange(target_len, dtype=np.float32)
            sample_gains = np.interp(sample_idx, frame_centers, smooth_gains).astype(np.float32)
            rvc_stereo *= sample_gains[:, np.newaxis]

            # Re-verify lead global RMS after contour shaping so mean energy stays exact
            rvc_rms_post = _frame_rms(_to_mono(rvc_stereo), hop)
            ref_act2, rvc_act2, _ = _active_vocal_rms(ref_rms, rvc_rms_post)
            if ref_act2 > 0.002 and rvc_act2 > 0.0005:
                trim_gain = float(np.clip((ref_act2 * boost) / rvc_act2, 0.65, 1.60))
                rvc_stereo *= trim_gain

    combined = rvc_stereo

    # Stage 3: Remix original stereo backing vocals / harmonies if Lead/Backing split was used
    if backing_wav is not None and backing_wav.exists() and backing_gain > 0.0:
        back_data, _ = _read_audio_at_sr(backing_wav, target_sr=target_sr)
        back_stereo = _to_stereo(_fit_length(back_data, target_len))
        combined = combined + back_stereo * float(backing_gain)

    # Stage 4: Final gentle RMS lock against full original Demucs vocals (preserving target_gain_boost)
    if match_loudness and full_orig_wav is not None and full_orig_wav.exists():
        orig_data, _ = _read_audio_at_sr(full_orig_wav, target_sr=target_sr)
        orig_mono = _to_mono(_fit_length(orig_data, target_len))
        orig_rms = _frame_rms(orig_mono, hop)
        comb_rms = _frame_rms(_to_mono(combined), hop)
        orig_act, comb_act, _ = _active_vocal_rms(orig_rms, comb_rms)
        if orig_act > 0.002 and comb_act > 0.0005:
            final_gain = float(np.clip((orig_act * boost) / comb_act, 0.72, 1.80))
            combined = combined * final_gain

    combined = _soft_limit_stereo(combined, knee=0.88, ceiling=0.97)

    # Measure final accuracy relative to reference (full_orig if available, else ref_lead)
    check_ref_rms = ref_rms
    if full_orig_wav is not None and full_orig_wav.exists():
        orig_data2, _ = _read_audio_at_sr(full_orig_wav, target_sr=target_sr)
        check_ref_rms = _frame_rms(_to_mono(_fit_length(orig_data2, target_len)), hop)
    final_rms = _frame_rms(_to_mono(combined), hop)
    check_act_ref, check_act_out, _ = _active_vocal_rms(check_ref_rms, final_rms)
    after_delta_db = float(20.0 * np.log10(max(check_act_out, 1e-6) / max(check_act_ref, 1e-6)))
    peak = float(np.max(np.abs(combined))) if combined.size > 0 else 0.0

    out_wav.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out_wav), combined, sr, subtype="PCM_16")

    return {
        "before_delta_db": round(before_delta_db, 2),
        "after_delta_db": round(after_delta_db, 2),
        "global_gain": round(global_gain, 3),
        "target_gain_boost": round(boost, 3),
        "peak": round(peak, 4),
        "active_frames": int(np.sum(active_mask)),
    }
