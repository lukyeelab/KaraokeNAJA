"""Unit tests for Concert AI lyrics alignment, LRC formatting, and RVC cover versioning."""

from __future__ import annotations

import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest import mock

import numpy as np
import soundfile as sf

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from config import load_config  # noqa: E402
from lyrics_engine import (  # noqa: E402
    _align_lrclib_to_whisper_stream,
    _create_whisper_model,
    _snap_line_boundaries_to_sing_mask,
    format_synced_lyrics_to_lrc,
    is_likely_live_or_unofficial,
    parse_custom_lyrics,
)
from lyrics_forced_align import (  # noqa: E402
    _expand_numbers_for_alignment,
    _extend_word_ends_with_envelope,
    _tighten_melisma_outliers,
)
from main import _compute_next_voice_cover_version  # noqa: E402
from stem_separator import _has_local_demucs_model  # noqa: E402
from vocal_postprocess import match_vocal_loudness_and_mix  # noqa: E402


class TestConcertLyricsAndVersions(unittest.TestCase):
    def test_detects_live_and_concert_titles_and_duration_gap(self) -> None:
        self.assertTrue(is_likely_live_or_unofficial("ข้างกัน (Piano & i Live)", "Three Man Down"))
        self.assertTrue(is_likely_live_or_unofficial("ถ้าเธอรักฉันจริง แสดงสด คอนเสิร์ตใหญ่", ""))
        self.assertTrue(is_likely_live_or_unofficial("Last Christmas (Unofficial Acoustic Cover)", ""))
        # Normal studio title, same duration -> False
        self.assertFalse(is_likely_live_or_unofficial("ถ้าเธอรักฉันจริง", "Three Man Down", 245.0, 240.0))
        # Normal studio title, >20s longer (fan banter / live outro) -> True
        self.assertTrue(is_likely_live_or_unofficial("ถ้าเธอรักฉันจริง", "Three Man Down", 310.0, 240.0))

    def test_format_synced_lyrics_to_lrc(self) -> None:
        lrc = format_synced_lyrics_to_lrc(
            [
                {"start": 0.0, "end": 3.5, "text": "ท่อนแรกของเพลง"},
                {"start": 65.25, "end": 70.0, "text": "ท่อนฮุคกลางเพลง"},
                {"start": 71.0, "end": 72.0, "text": "   "},
            ]
        )
        self.assertEqual(lrc, "[00:00.00]ท่อนแรกของเพลง\n[01:05.25]ท่อนฮุคกลางเพลง\n")

    def test_concert_aligner_survives_45s_mid_song_fan_banter(self) -> None:
        # Studio LRCLIB has Verse 1 at 10-22s and Chorus 1 immediately at 24-36s
        lrclib_lines = [
            {"start": 10.0, "end": 15.0, "text": "ฉันรู้ดีว่าทุกทีที่เธอมองมาที่ฉัน", "words": []},
            {"start": 16.0, "end": 21.0, "text": "เธอพร้อมจะทำทุกทางก็เพื่อให้", "words": []},
            {"start": 24.0, "end": 29.0, "text": "ถ้าเธอรักฉันจริงได้โปรดอย่าปล่อยมือฉันไป", "words": []},
            {"start": 30.0, "end": 35.0, "text": "อยู่ตรงนี้ด้วยกันได้ไหมตลอดไป", "words": []},
        ]

        # Concert Whisper stream:
        # - Intro talk at 2-8s
        # - Verse 1 sung at 14-26s
        # - 45 seconds of artist chatting with fans at 28-72s!!
        # - Chorus 1 sung at 75-88s
        whisper_words = [
            {"start": 2.0, "end": 7.5, "text": "สวัสดีทุกคนที่มาดูคอนเสิร์ตคืนนี้นะครับ"},
            {"start": 14.0, "end": 16.5, "text": "ฉันรู้ดีว่าทุกที"},
            {"start": 16.6, "end": 19.2, "text": "ที่เธอมองมาที่ฉัน"},
            {"start": 20.0, "end": 22.8, "text": "เธอพร้อมจะทำทุกทาง"},
            {"start": 22.9, "end": 25.5, "text": "ก็เพื่อให้"},
            # 45s mid-song artist banter
            {"start": 30.0, "end": 42.0, "text": "ขอเสียงคนอกหักหน่อยครับทุกคนข้างหลังได้ยินไหม"},
            {"start": 45.0, "end": 62.0, "text": "เพลงนี้ร้องพร้อมกันดังๆเลยนะครับสามสี่"},
            {"start": 64.0, "end": 71.0, "text": "โอเคไปกันต่อเลยครับ"},
            # Chorus 1 starts way later at 75s!
            {"start": 75.0, "end": 77.5, "text": "ถ้าเธอรักฉันจริง"},
            {"start": 77.6, "end": 80.5, "text": "ได้โปรดอย่าปล่อยมือฉันไป"},
            {"start": 81.5, "end": 84.5, "text": "อยู่ตรงนี้ด้วยกันได้ไหม"},
            {"start": 84.6, "end": 87.5, "text": "ตลอดไป"},
        ]

        aligned, ratio = _align_lrclib_to_whisper_stream(lrclib_lines, whisper_words, max_dur=120.0)
        self.assertGreaterEqual(ratio, 0.9)
        self.assertEqual(len(aligned), 4)
        # Verse 1 locked at ~14s
        self.assertAlmostEqual(aligned[0]["start"], 14.0, delta=0.5)
        self.assertAlmostEqual(aligned[1]["start"], 20.0, delta=0.5)
        # Chorus 1 jumped cleanly past the 45s fan banter to ~75s!
        self.assertAlmostEqual(aligned[2]["start"], 75.0, delta=0.5)
        self.assertAlmostEqual(aligned[3]["start"], 81.5, delta=0.5)

    def test_rearranged_live_version_handles_repeated_chorus_without_skipping(self) -> None:
        # Simulates acoustic/live rearrangement (e.g. ข้างกัน Piano & i Live) where Chorus repeats
        # and Bridge appears cleanly between Chorus 2 and Chorus 3.
        lrclib_lines = [
            {"start": 10.0, "end": 16.0, "text": "เธออยู่ตรงนั้น ยืนอยู่ข้างฉัน", "words": []},
            {"start": 16.5, "end": 23.0, "text": "ฉันไม่เคยแม้แต่ฝัน ว่าจะได้พบเธอท่ามกลาง", "words": []},
            {"start": 23.5, "end": 30.0, "text": "คนทั้งเมืองอีกเป็นล้าน โดยไม่ต้องตามหาใคร", "words": []},
            {"start": 50.0, "end": 56.0, "text": "หากว่ามีสิ่งใด มาทำให้เราไม่เข้าใจ", "words": []},
        ]
        whisper_words = [
            # Chorus #1 (14s - 31s)
            {"start": 14.0, "end": 19.0, "text": "เธออยู่ตรงนั้นยืนอยู่ข้างฉัน"},
            {"start": 20.0, "end": 25.0, "text": "ฉันไม่เคยแม้แต่ฝันว่าจะได้พบเธอท่ามกลาง"},
            {"start": 26.0, "end": 31.0, "text": "คนทั้งเมืองอีกเป็นล้านโดยไม่ต้องตามหาใคร"},
            # Chorus #2 (104s - 122s, slightly imperfect Thai ASR on line 2!)
            {"start": 104.0, "end": 109.0, "text": "เธออยู่ตรงนั้นยืนอยู่ข้างฉัน"},
            {"start": 110.0, "end": 115.0, "text": "ฉันไม่เคยแม้แต่ฝันว่าจะได้พบเธอ"},
            {"start": 116.0, "end": 122.0, "text": "คนทั้งเมืองอีกเป็นล้านโดยไม่ต้องตามหาใคร"},
            # Bridge (145s - 152s)
            {"start": 145.0, "end": 152.0, "text": "หากว่ามีสิ่งใดมาทำให้เราไม่เข้าใจ"},
            # Chorus #3 (192s - 208s)
            {"start": 192.0, "end": 197.0, "text": "เธออยู่ตรงนั้นยืนอยู่ข้างฉัน"},
            {"start": 198.0, "end": 203.0, "text": "ฉันไม่เคยแม้แต่ฝันว่าจะได้พบเธอท่ามกลาง"},
            {"start": 204.0, "end": 209.0, "text": "คนทั้งเมืองอีกเป็นล้านโดยไม่ต้องตามหาใคร"},
        ]

        aligned, ratio = _align_lrclib_to_whisper_stream(lrclib_lines, whisper_words, max_dur=240.0)
        self.assertGreaterEqual(ratio, 0.95)
        # All 10 sung lines across Chorus 1 + Chorus 2 + Bridge + Chorus 3 must be preserved!
        self.assertEqual(len(aligned), 10)
        # Chorus #2 line 2 MUST stay at ~110s (NEVER jump 88s ahead to 198s!)
        self.assertAlmostEqual(aligned[4]["start"], 110.0, delta=0.5)
        # Bridge MUST lock at ~145s (NEVER crushed into outro!)
        self.assertAlmostEqual(aligned[6]["start"], 145.0, delta=0.5)
        # No stuck 33-second lines!
        for ln in aligned:
            self.assertLessEqual(ln["end"] - ln["start"], 10.5)

    def test_multi_version_cover_numbering(self) -> None:
        # Empty -> v1
        v1, cid1 = _compute_next_voice_cover_version({}, "voice_4d3bd5")
        self.assertEqual((v1, cid1), (1, "voice_4d3bd5__v1"))

        # Legacy v1 entry keyed directly by voiceId -> next is v2
        legacy = {
            "voice_4d3bd5": {
                "voiceId": "voice_4d3bd5",
                "voiceName": "เสียงของฉัน",
                "pitchShift": 0,
            }
        }
        v2, cid2 = _compute_next_voice_cover_version(legacy, "voice_4d3bd5")
        self.assertEqual((v2, cid2), (2, "voice_4d3bd5__v2"))

        # After v2 exists -> converting again (even same settings!) creates v3
        with_v2 = {
            **legacy,
            "voice_4d3bd5__v2": {
                "coverId": "voice_4d3bd5__v2",
                "version": 2,
                "voiceId": "voice_4d3bd5",
                "pitchShift": -2,
            },
        }
        v3, cid3 = _compute_next_voice_cover_version(with_v2, "voice_4d3bd5")
        self.assertEqual((v3, cid3), (3, "voice_4d3bd5__v3"))

        # Different voice model starts cleanly at v1
        other_v1, other_cid = _compute_next_voice_cover_version(with_v2, "friend_abc123")
        self.assertEqual((other_v1, other_cid), (1, "friend_abc123__v1"))

    def test_vocal_loudness_and_dynamic_contour_matcher(self) -> None:
        sr = 44100
        t = np.arange(sr * 6, dtype=np.float32) / float(sr)
        tone = np.sin(2.0 * np.pi * 440.0 * t).astype(np.float32)

        # Reference original singer: 0-2s soft verse (0.06), 2-4s silence, 4-6s loud chorus (0.28)
        ref = np.zeros_like(t)
        ref[: sr * 2] = tone[: sr * 2] * 0.06
        ref[sr * 4 :] = tone[sr * 4 :] * 0.28

        # Uneven RVC output: -8 dB too quiet in verse (~0.024), +5 dB too loud in chorus (~0.50)
        rvc = np.zeros_like(t)
        rvc[: sr * 2] = tone[: sr * 2] * 0.024
        rvc[sr * 4 :] = tone[sr * 4 :] * 0.50

        with tempfile.TemporaryDirectory() as tmp:
            td = Path(tmp)
            ref_p = td / "ref.wav"
            rvc_p = td / "rvc.wav"
            out_p = td / "out.wav"
            sf.write(str(ref_p), ref, sr, subtype="PCM_16")
            sf.write(str(rvc_p), rvc, sr, subtype="PCM_16")

            metrics = match_vocal_loudness_and_mix(ref_p, rvc_p, out_p, match_loudness=True)
            self.assertLess(abs(metrics["after_delta_db"]), 0.6)
            self.assertLessEqual(metrics["peak"], 0.97)

            out_data, _ = sf.read(str(out_p), dtype="float32")
            out_mono = out_data.mean(axis=1)
            # Silent middle gap must stay silent (zero pumping!)
            mid_rms = float(np.sqrt(np.mean(out_mono[int(sr * 2.3) : int(sr * 3.7)] ** 2)))
            self.assertLess(mid_rms, 0.002)
            # Chorus must remain clearly louder than soft verse
            verse_rms = float(np.sqrt(np.mean(out_mono[int(sr * 0.3) : int(sr * 1.7)] ** 2)))
            chorus_rms = float(np.sqrt(np.mean(out_mono[int(sr * 4.3) : int(sr * 5.7)] ** 2)))
            self.assertGreater(chorus_rms, verse_rms * 2.5)

    def test_worker_config_has_cache_dir_and_rvc_has_no_missing_attrs(self) -> None:
        cfg = load_config()
        self.assertEqual(cfg.cache_dir, cfg.voices_dir.parent)
        rvc_src = (WORKER_DIR / "rvc_engine.py").read_text(encoding="utf-8")
        self.assertNotIn("config.cache_dir", rvc_src)

    def test_expand_numbers_for_alignment_handles_ordinals_ints_and_thai_digits(self) -> None:
        self.assertIn("twenty fifth", _expand_numbers_for_alignment("Long before the 25th"))
        self.assertIn("eighteen", _expand_numbers_for_alignment("ตอนฉัน 18 ไม่คิดจะบวก"))
        self.assertIn("สอง", _expand_numbers_for_alignment("๒๕"))
        self.assertEqual(len(parse_custom_lyrics("บรรทัดหนึ่ง\n\nบรรทัดสอง\n")), 2)

    def test_melisma_outlier_tightening_fixes_opening_melisma_pull(self) -> None:
        # Regression for Move On แบบใด line 0: leading 'เธ','อ' latched onto 6s opening melisma at 19.6s
        words = [
            {"start": 19.60, "end": 19.70, "raw_start": 19.60, "raw_end": 19.70, "text": "เธ", "thai": True},
            {"start": 19.70, "end": 19.85, "raw_start": 19.70, "raw_end": 19.85, "text": "อ", "thai": True},
            {"start": 26.15, "end": 26.27, "raw_start": 26.15, "raw_end": 26.27, "text": "จา", "thai": True},
            {"start": 26.27, "end": 26.41, "raw_start": 26.27, "raw_end": 26.41, "text": "ก", "thai": True},
            {"start": 26.41, "end": 26.51, "raw_start": 26.41, "raw_end": 26.51, "text": "ฉั", "thai": True},
            {"start": 26.51, "end": 26.71, "raw_start": 26.51, "raw_end": 26.71, "text": "น", "thai": True},
            {"start": 26.71, "end": 26.99, "raw_start": 26.71, "raw_end": 26.99, "text": "ไป", "thai": True},
            {"start": 26.99, "end": 27.57, "raw_start": 26.99, "raw_end": 27.57, "text": "ไก", "thai": True},
            {"start": 27.57, "end": 28.19, "raw_start": 27.57, "raw_end": 28.19, "text": "ล", "thai": True},
        ]
        fixed = _tighten_melisma_outliers(words, prev_line_end=0.0)
        self.assertGreater(fixed[0]["raw_start"], 25.5)
        self.assertLess(fixed[0]["raw_start"], 26.15)
        self.assertLessEqual(fixed[-1]["raw_end"] - fixed[0]["raw_start"], 3.0)

        # Intra-token stretch regression: cluster 'อ' itself spans 19.70 -> 25.93 across opening melisma
        intra_words = [
            {"start": 19.60, "end": 19.70, "raw_start": 19.60, "raw_end": 19.70, "text": "เธ", "thai": True},
            {"start": 19.70, "end": 25.93, "raw_start": 19.70, "raw_end": 25.93, "text": "อ", "thai": True},
            {"start": 26.15, "end": 26.27, "raw_start": 26.15, "raw_end": 26.27, "text": "จา", "thai": True},
            {"start": 26.27, "end": 26.41, "raw_start": 26.27, "raw_end": 26.41, "text": "ก", "thai": True},
            {"start": 26.41, "end": 26.51, "raw_start": 26.41, "raw_end": 26.51, "text": "ฉั", "thai": True},
            {"start": 26.51, "end": 26.71, "raw_start": 26.51, "raw_end": 26.71, "text": "น", "thai": True},
            {"start": 26.71, "end": 26.99, "raw_start": 26.71, "raw_end": 26.99, "text": "ไป", "thai": True},
            {"start": 26.99, "end": 27.57, "raw_start": 26.99, "raw_end": 27.57, "text": "ไก", "thai": True},
            {"start": 27.57, "end": 28.19, "raw_start": 27.57, "raw_end": 28.19, "text": "ล", "thai": True},
        ]
        fixed_intra = _tighten_melisma_outliers(intra_words, prev_line_end=0.0)
        self.assertGreater(fixed_intra[0]["raw_start"], 25.4)
        self.assertLess(fixed_intra[0]["raw_start"], 26.0)
        self.assertLessEqual(fixed_intra[-1]["raw_end"] - fixed_intra[0]["raw_start"], 3.0)

    def test_vocal_envelope_word_end_holds_melisma_pauses_at_silence_and_caps_tail(self) -> None:
        fps = 50
        v_rms = np.zeros(fps * 40, dtype=np.float32)
        # Word 0: active singing 1.0..2.2s (melisma tail), then silence 2.2..3.5s
        v_rms[int(1.0 * fps) : int(2.2 * fps)] = 0.2
        # Word 1: active singing 3.5..4.5s, then faint bleed much later at 15..25s
        v_rms[int(3.5 * fps) : int(4.5 * fps)] = 0.2
        v_rms[int(15.0 * fps) : int(25.0 * fps)] = 0.2

        raw_lines = [
            {
                "start": 1.0,
                "end": 4.5,
                "text": "hello world",
                "words": [
                    {"start": 1.0, "end": 1.2, "raw_start": 1.0, "raw_end": 1.2, "text": "hello"},
                    {"start": 3.5, "end": 3.8, "raw_start": 3.5, "raw_end": 3.8, "text": "world"},
                ],
            },
            {
                "start": 30.0,
                "end": 33.0,
                "text": "next line",
                "words": [
                    {"start": 30.0, "end": 31.0, "raw_start": 30.0, "raw_end": 31.0, "text": "next"},
                    {"start": 31.0, "end": 32.0, "raw_start": 31.0, "raw_end": 32.0, "text": "line"},
                ],
            },
        ]
        res = _extend_word_ends_with_envelope(raw_lines, v_rms, v_thr=0.05, env_fps=fps, audio_dur=40.0)
        w0, w1 = res[0]["words"]
        # Word 0 must hold across melisma to ~2.2s, NOT stretch across silence to 3.5s
        self.assertGreaterEqual(w0["end"], 2.15)
        self.assertLess(w0["end"], 2.55)
        # Line 0 must finish near ~4.6s, NEVER stretching to 25s bleed
        self.assertLess(res[0]["end"], 5.5)
        self.assertGreaterEqual(w1["end"], 4.4)

    def test_snap_line_boundaries_never_stretches_across_25s_solo_bleed(self) -> None:
        fps = 20
        sing = np.ones(fps * 40, dtype=bool)  # Continuous bleed/ad-libs across entire gap
        lines = [
            {"start": 5.0, "end": 8.0, "text": "I'll give it to someone special", "words": []},
            {"start": 32.0, "end": 35.0, "text": "Once bitten and twice shy", "words": []},
        ]
        snapped = _snap_line_boundaries_to_sing_mask(lines, sing, fps, max_dur=40.0, snap_starts=False)
        self.assertLessEqual(snapped[0]["end"] - snapped[0]["start"], 11.5)

    def test_trycloudflare_regex_matches_single_and_multilabel_subdomains(self) -> None:
        from studio_app import TRYCLOUDFLARE_RE

        m1 = TRYCLOUDFLARE_RE.search("|  https://foo-bar.trycloudflare.com  |")
        self.assertIsNotNone(m1)
        self.assertEqual(m1.group(0), "https://foo-bar.trycloudflare.com")

        m2 = TRYCLOUDFLARE_RE.search("|  https://however-stuart-rogers-highs.z1.trycloudflare.com  |")
        self.assertIsNotNone(m2)
        self.assertEqual(m2.group(0), "https://however-stuart-rogers-highs.z1.trycloudflare.com")

    def test_has_local_demucs_model_detects_empty_vs_cached_checkpoints(self) -> None:
        base_cfg = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            cache_root = Path(tmp)
            cfg = replace(base_cfg, voices_dir=cache_root / "voices", demucs_model="htdemucs_6s")

            # Empty cache dir -> False
            self.assertFalse(_has_local_demucs_model(cfg))

            # Torchaudio MMS_FA `model.pt` alone must NOT falsely count as Demucs weights
            ckpts = cache_root / "torch" / "hub" / "checkpoints"
            ckpts.mkdir(parents=True, exist_ok=True)
            (ckpts / "model.pt").write_bytes(b"mms-fa-weights")
            self.assertFalse(_has_local_demucs_model(cfg))

            # Demucs `.th` checkpoint in torch/hub/checkpoints -> True
            th_ckpt = ckpts / "5c90dfd2-34c22ccb.th"
            th_ckpt.write_bytes(b"demucs-th-weights")
            self.assertTrue(_has_local_demucs_model(cfg))
            th_ckpt.unlink()
            self.assertFalse(_has_local_demucs_model(cfg))

            # Demucs `.pt` checkpoint in torch/hub/checkpoints -> True
            pt_ckpt = ckpts / "htdemucs_6s.pt"
            pt_ckpt.write_bytes(b"demucs-pt-weights")
            self.assertTrue(_has_local_demucs_model(cfg))
            pt_ckpt.unlink()
            self.assertFalse(_has_local_demucs_model(cfg))

            # HuggingFace hub snapshot (exact demucs 4.x PC layout) -> True
            snap = (
                cache_root
                / "huggingface"
                / "hub"
                / "models--adefossez--HTDemucs-6s"
                / "snapshots"
                / "abc123"
            )
            snap.mkdir(parents=True, exist_ok=True)
            (snap / "htdemucs_6s.yaml").write_text("models: ['5c90dfd2']\n", encoding="utf-8")
            (snap / "5c90dfd2.safetensors").write_bytes(b"safetensors-weights")
            self.assertTrue(_has_local_demucs_model(cfg))
            # Different model variant not cached -> False
            self.assertFalse(_has_local_demucs_model(cfg, model_name="htdemucs_ft"))

    def test_create_whisper_model_loads_offline_first_and_only_downloads_when_missing(self) -> None:
        base_cfg = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            cache_root = Path(tmp)
            cfg = replace(base_cfg, voices_dir=cache_root / "voices", whisper_model="small")
            expected_root = str(cache_root / "huggingface" / "hub")

            # Case 1: Model already cached locally -> ONLY calls local_files_only=True
            sentinel_offline = object()
            with mock.patch("faster_whisper.WhisperModel", return_value=sentinel_offline) as mock_cls:
                model, device = _create_whisper_model(cfg, force_cpu=True)
                self.assertIs(model, sentinel_offline)
                self.assertEqual(device, "cpu")
                mock_cls.assert_called_once_with(
                    "small",
                    device="cpu",
                    compute_type="int8",
                    download_root=expected_root,
                    local_files_only=True,
                )

            # Case 2: Local cache missing -> retries once with local_files_only=False
            sentinel_downloaded = object()
            with mock.patch(
                "faster_whisper.WhisperModel",
                side_effect=[FileNotFoundError("Cannot find model in local cache"), sentinel_downloaded],
            ) as mock_cls:
                model, device = _create_whisper_model(cfg, force_cpu=True)
                self.assertIs(model, sentinel_downloaded)
                self.assertEqual(device, "cpu")
                self.assertEqual(mock_cls.call_count, 2)
                self.assertEqual(mock_cls.call_args_list[0].kwargs["local_files_only"], True)
                self.assertEqual(mock_cls.call_args_list[0].kwargs["download_root"], expected_root)
                self.assertEqual(mock_cls.call_args_list[1].kwargs["local_files_only"], False)
                self.assertEqual(mock_cls.call_args_list[1].kwargs["download_root"], expected_root)

            # Case 3: CUDA init error falls back to CPU offline without triggering download on CUDA
            sentinel_cpu = object()
            with mock.patch("torch.cuda.is_available", return_value=True), mock.patch(
                "faster_whisper.WhisperModel",
                side_effect=[RuntimeError("CUDA out of memory"), sentinel_cpu],
            ) as mock_cls:
                model, device = _create_whisper_model(cfg, force_cpu=False)
                self.assertIs(model, sentinel_cpu)
                self.assertEqual(device, "cpu")
                self.assertEqual(mock_cls.call_count, 2)
                self.assertEqual(mock_cls.call_args_list[0].kwargs["device"], "cuda")
                self.assertEqual(mock_cls.call_args_list[0].kwargs["local_files_only"], True)
                self.assertEqual(mock_cls.call_args_list[1].kwargs["device"], "cpu")
                self.assertEqual(mock_cls.call_args_list[1].kwargs["local_files_only"], True)

    def test_flac_format_spec_enforces_16bit_sample_fmt(self) -> None:
        from stem_separator import FORMAT_SPEC

        args = FORMAT_SPEC["flac"]["ffmpeg_args"]
        self.assertIn("-sample_fmt", args)
        idx = args.index("-sample_fmt")
        self.assertEqual(args[idx + 1], "s16")


if __name__ == "__main__":
    unittest.main()
