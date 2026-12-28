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

    def test_multi_pc_config_role_and_per_node_registry_isolation(self) -> None:
        import json
        import os
        import tempfile
        from unittest import mock

        from config import _read_node_override, load_config
        import studio_app

        # 1. Node override file controls workerId & role cleanly
        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp)
            (cache_dir / "worker_node.json").write_text(
                json.dumps({"workerId": "pc-helper-3", "role": "helper"}), encoding="utf-8"
            )
            ov = _read_node_override(cache_dir)
            self.assertEqual(ov["workerId"], "pc-helper-3")
            self.assertEqual(ov["role"], "helper")

        with mock.patch.dict(
            os.environ, {"WORKER_ROLE": "helper", "WORKER_ID": "PC Helper #4!"}, clear=False
        ), mock.patch("config._read_node_override", return_value={}):
            cfg = load_config()
            self.assertEqual(cfg.worker_role, "helper")
            self.assertEqual(cfg.worker_id, "pc-helper-4")

        # 2. Helper presence ONLY writes __WORKER_NODE__<id>, NEVER overwrites __WORKER_REGISTRY__
        posted_codes: list[str] = []

        class _DummyResp:
            status_code = 201

        def _fake_post(_url, headers=None, json=None, timeout=8):
            posted_codes.append(json["code"])
            return _DummyResp()

        sup = studio_app.StudioSupervisor.__new__(studio_app.StudioSupervisor)
        sup.env_cfg = {
            "SUPABASE_URL": "https://example.supabase.co",
            "SUPABASE_SERVICE_ROLE_KEY": "sb_secret_test",
            "VRAM_PROFILE": "6gb",
        }
        sup.node_cfg = {"workerId": "pc-helper-3", "role": "helper"}
        sup.lock = studio_app.threading.RLock()
        sup.health_cache = {"gpu": "RTX 3060", "vram_gb": 12.0, "vram_profile": "12gb"}
        sup.voices_cache = {}
        sup.gpu_stats = {"name": "RTX 3060", "vramTotalMb": 12288}
        sup.tunnel_url = "https://helper3.trycloudflare.com"
        sup.supabase_synced = False
        sup.last_presence_at = None
        sup.logs = studio_app.collections.deque(maxlen=10)

        with mock.patch("studio_app.requests.post", side_effect=_fake_post):
            ok_helper = sup._publish_supabase_presence(online=True)
            self.assertTrue(ok_helper)
            self.assertEqual(posted_codes, ["__WORKER_NODE__pc-helper-3"])

            posted_codes.clear()
            sup.node_cfg = {"workerId": "pc-primary-1", "role": "primary"}
            ok_primary = sup._publish_supabase_presence(online=True)
            self.assertTrue(ok_primary)
            self.assertEqual(
                posted_codes,
                ["__WORKER_NODE__pc-primary-1", "__WORKER_REGISTRY__"],
            )

    def test_detect_machine_specs_profiles_and_worker_id_generation(self) -> None:
        from unittest import mock

        from config import build_auto_worker_id, detect_machine_specs

        # (a) 12GB RTX 4070 -> 12gb / medium / float16
        with mock.patch(
            "config.query_nvidia_gpu_live",
            return_value={
                "hasGpu": True,
                "name": "NVIDIA GeForce RTX 4070",
                "utilPct": 5,
                "vramUsedMb": 512,
                "vramTotalMb": 12282,
                "tempC": 42,
            },
        ), mock.patch("config.socket.gethostname", return_value="GAMING-PC2"), mock.patch(
            "config._read_system_ram_gb", return_value=32.0
        ):
            sp = detect_machine_specs(allow_torch_fallback=False)
            self.assertTrue(sp["hasNvidiaGpu"])
            self.assertEqual(sp["recommendedVramProfile"], "12gb")
            self.assertEqual(sp["recommendedWhisperModel"], "medium")
            self.assertEqual(sp["recommendedWhisperCompute"], "float16")
            self.assertFalse(sp["unloadBetweenStages"])
            self.assertEqual(sp["suggestedWorkerId"], "pc-gaming-pc2-rtx4070")

        # (b) 11GB GTX 1080 Ti (Pascal sm_61) -> 12gb / medium / int8 (Pascal-safe!)
        with mock.patch(
            "config.query_nvidia_gpu_live",
            return_value={
                "hasGpu": True,
                "name": "NVIDIA GeForce GTX 1080 Ti",
                "utilPct": 0,
                "vramUsedMb": 100,
                "vramTotalMb": 11264,
                "tempC": 38,
            },
        ), mock.patch("config.socket.gethostname", return_value="STUDIO-OLD"):
            sp = detect_machine_specs(allow_torch_fallback=False)
            self.assertEqual(sp["recommendedVramProfile"], "12gb")
            self.assertEqual(sp["recommendedWhisperModel"], "medium")
            self.assertEqual(sp["recommendedWhisperCompute"], "int8")
            self.assertEqual(
                build_auto_worker_id("STUDIO-OLD", "NVIDIA GeForce GTX 1080 Ti", True),
                "pc-studio-old-gtx1080ti",
            )

        # (c) 6GB GTX 1060 -> 6gb / small / int8
        with mock.patch(
            "config.query_nvidia_gpu_live",
            return_value={
                "hasGpu": True,
                "name": "NVIDIA GeForce GTX 1060 6GB",
                "utilPct": 0,
                "vramUsedMb": 200,
                "vramTotalMb": 6144,
                "tempC": 40,
            },
        ), mock.patch("config.socket.gethostname", return_value="HOME-PC1"):
            sp = detect_machine_specs(allow_torch_fallback=False)
            self.assertEqual(sp["recommendedVramProfile"], "6gb")
            self.assertEqual(sp["recommendedWhisperModel"], "small")
            self.assertEqual(sp["recommendedWhisperCompute"], "int8")
            self.assertTrue(sp["unloadBetweenStages"])

        # (d) CPU-only (no NVIDIA GPU) -> hasNvidiaGpu=False, vramTotalMb=0, 6gb / small / int8
        with mock.patch(
            "config.query_nvidia_gpu_live",
            return_value={
                "hasGpu": False,
                "name": "CPU Only (ไม่พบการ์ดจอ NVIDIA)",
                "utilPct": 0,
                "vramUsedMb": 0,
                "vramTotalMb": 0,
                "tempC": 0,
            },
        ), mock.patch("config.socket.gethostname", return_value="LAPTOP-NO-GPU"):
            sp = detect_machine_specs(allow_torch_fallback=False)
            self.assertFalse(sp["hasNvidiaGpu"])
            self.assertEqual(sp["vramTotalMb"], 0)
            self.assertEqual(sp["vramGb"], 0.0)
            self.assertEqual(sp["recommendedVramProfile"], "6gb")
            self.assertEqual(sp["recommendedWhisperModel"], "small")
            self.assertEqual(sp["recommendedWhisperCompute"], "int8")
            self.assertEqual(sp["suggestedWorkerId"], "pc-laptop-no-gpu-cpu")

    def test_load_config_respects_same_host_node_override_and_ignores_stale_other_host(self) -> None:
        import json
        import os
        import tempfile
        from unittest import mock

        from config import _read_node_override, load_config

        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp)
            # Same hostname -> overrides stale .env VRAM_PROFILE=6gb
            (cache_dir / "worker_node.json").write_text(
                json.dumps(
                    {
                        "workerId": "pc-pc-2-rtx4070",
                        "role": "helper",
                        "vramProfile": "12gb",
                        "whisperModel": "medium",
                        "whisperCompute": "float16",
                        "detectedHostname": "PC-2",
                    }
                ),
                encoding="utf-8",
            )
            with mock.patch("config.socket.gethostname", return_value="PC-2"):
                ov = _read_node_override(cache_dir)
                self.assertEqual(ov["vramProfile"], "12gb")
                self.assertEqual(ov["whisperModel"], "medium")
                self.assertEqual(ov["whisperCompute"], "float16")
                with mock.patch.dict(
                    os.environ,
                    {
                        "VRAM_PROFILE": "6gb",
                        "WHISPER_MODEL": "small",
                        "WHISPER_COMPUTE_TYPE": "int8",
                    },
                    clear=False,
                ), mock.patch("config._read_node_override", return_value=ov):
                    cfg = load_config()
                    self.assertEqual(cfg.vram_profile, "12gb")
                    self.assertEqual(cfg.whisper_model, "medium")
                    self.assertEqual(cfg.whisper_compute_type, "float16")
                    self.assertFalse(cfg.unload_between_stages)
                    self.assertEqual(cfg.worker_role, "helper")
                    self.assertEqual(cfg.worker_id, "pc-pc-2-rtx4070")

            # Copied worker_node.json from PC-1 on PC-3 -> ignored cleanly!
            with mock.patch("config.socket.gethostname", return_value="PC-3"):
                ov_other = _read_node_override(cache_dir)
                self.assertEqual(ov_other, {})

    def test_studio_auto_configure_copied_folder_and_helper_tunnel_isolation(self) -> None:
        import json
        import tempfile
        from unittest import mock

        import studio_app

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            node_json = tmp_path / "worker_node.json"
            # Simulate copied worker_node.json from PC-1 (primary, locked, 6gb)
            node_json.write_text(
                json.dumps(
                    {
                        "workerId": "pc-1",
                        "role": "primary",
                        "roleLocked": True,
                        "vramProfile": "6gb",
                        "detectedHostname": "PC-1",
                        "detectedGpu": "NVIDIA GeForce GTX 1060 6GB",
                    }
                ),
                encoding="utf-8",
            )

            sup = studio_app.StudioSupervisor.__new__(studio_app.StudioSupervisor)
            sup.env_cfg = {
                "VRAM_PROFILE": "6gb",
                "WORKER_ID": "pc-1",
                "CLOUDFLARE_TUNNEL_TOKEN": "tok-pc1-named",
                "CLOUDFLARE_PUBLIC_URL": "https://pc1.example.com",
                "SUPABASE_URL": "https://example.supabase.co",
                "SUPABASE_SERVICE_ROLE_KEY": "sb_secret_test",
            }
            sup.node_cfg = {"workerId": "pc-1", "role": "primary"}
            sup.machine_specs = {}
            sup.child_env = {}
            sup.lock = studio_app.threading.RLock()
            sup.desired_running = False
            sup.status = "offline"
            sup.tunnel_status = "offline"
            sup.tunnel_url = None
            sup.tunnel_mode = "quick"
            sup.last_error = None
            sup.health_cache = {}
            sup.voices_cache = {}
            sup.gpu_stats = {}
            sup.queue_counts = {"pending": 0, "ready": 0}
            sup.cluster_workers = [
                {
                    "workerId": "pc-1",
                    "role": "primary",
                    "gpu": "NVIDIA GeForce GTX 1060 6GB",
                    "busy": False,
                }
            ]
            sup.last_presence_at = None
            sup.supabase_synced = False
            sup.drive_configured = True
            sup.vercel_url = "https://karaokeforlukyee.vercel.app"
            sup.logs = studio_app.collections.deque(maxlen=20)
            sup.activity = studio_app.collections.deque(maxlen=20)

            rtx_specs = {
                "hostname": "PC-2",
                "cpuCores": 16,
                "ramGb": 32.0,
                "hasNvidiaGpu": True,
                "gpuName": "NVIDIA GeForce RTX 4070",
                "vramTotalMb": 12282,
                "vramGb": 12.0,
                "recommendedVramProfile": "12gb",
                "recommendedWhisperModel": "medium",
                "recommendedWhisperCompute": "float16",
                "recommendedRvcBatch": 8,
                "unloadBetweenStages": False,
                "suggestedWorkerId": "pc-pc-2-rtx4070",
            }
            rtx_gpu_live = {
                "hasGpu": True,
                "name": "NVIDIA GeForce RTX 4070",
                "utilPct": 0,
                "vramUsedMb": 400,
                "vramTotalMb": 12282,
                "tempC": 39,
            }

            with mock.patch.object(studio_app, "NODE_CONFIG_PATH", node_json), mock.patch.object(
                studio_app, "CACHE_DIR", tmp_path
            ), mock.patch.object(
                studio_app, "detect_machine_specs", return_value=rtx_specs
            ), mock.patch.object(
                studio_app, "_query_nvidia_smi", return_value=rtx_gpu_live
            ), mock.patch.object(
                sup, "_refresh_cluster_workers", return_value=None
            ):
                state = sup.auto_configure_machine(force=False, restart_if_running=False)

            self.assertEqual(state["node"]["workerId"], "pc-pc-2-rtx4070")
            self.assertEqual(state["node"]["role"], "helper")
            self.assertEqual(state["node"]["vramProfile"], "12gb")
            self.assertEqual(state["node"]["whisperModel"], "medium")
            self.assertEqual(state["node"]["whisperCompute"], "float16")
            self.assertEqual(sup.env_cfg["VRAM_PROFILE"], "12gb")
            self.assertEqual(sup.child_env["VRAM_PROFILE"], "12gb")
            self.assertEqual(sup.child_env["WHISPER_MODEL"], "medium")
            self.assertEqual(sup.child_env["WHISPER_COMPUTE_TYPE"], "float16")

            persisted = json.loads(node_json.read_text(encoding="utf-8"))
            self.assertEqual(persisted["workerId"], "pc-pc-2-rtx4070")
            self.assertEqual(persisted["role"], "helper")
            self.assertEqual(persisted["detectedHostname"], "PC-2")
            self.assertEqual(persisted["vramProfile"], "12gb")

            # Helper MUST ignore copied CLOUDFLARE_TUNNEL_TOKEN and use Quick Tunnel
            cf_bin = Path("cloudflared.exe")
            cmd_helper, mode_helper, url_helper = sup._build_cloudflared_cmd(cf_bin)
            self.assertEqual(mode_helper, "quick")
            self.assertIsNone(url_helper)
            self.assertIn("--url", cmd_helper)
            self.assertNotIn("--token", cmd_helper)

            # Primary uses Named Tunnel token when configured
            sup.node_cfg["role"] = "primary"
            cmd_primary, mode_primary, url_primary = sup._build_cloudflared_cmd(cf_bin)
            self.assertEqual(mode_primary, "named")
            self.assertEqual(url_primary, "https://pc1.example.com")
            self.assertIn("--token", cmd_primary)
            self.assertIn("tok-pc1-named", cmd_primary)

    def test_sync_voice_models_from_drive_downloads_and_skips_existing(self) -> None:
        import json
        import tempfile
        from dataclasses import replace
        from unittest import mock

        from config import load_config
        import drive_uploader

        base_cfg = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            voices_dir = Path(tmp) / "voices"
            cfg = replace(
                base_cfg,
                voices_dir=voices_dir,
                gas_webapp_url="https://script.google.com/macros/s/test/exec",
                gas_shared_secret="secret123",
            )

            class _FakeResp:
                def __init__(self, json_data=None, raw_bytes=b"", status_code=200):
                    self._json = json_data
                    self._raw = raw_bytes
                    self.status_code = status_code

                def raise_for_status(self):
                    if self.status_code >= 400:
                        raise RuntimeError(f"HTTP {self.status_code}")

                def json(self):
                    return self._json

                def iter_content(self, chunk_size=1024):
                    if self._raw:
                        yield self._raw

                def __enter__(self):
                    return self

                def __exit__(self, exc_type, exc, tb):
                    return False

            download_calls: list[str] = []

            def _fake_get(url, params=None, headers=None, stream=False, timeout=20):
                if "alt=media" in url:
                    download_calls.append(url)
                    if "/pth_1?" in url:
                        return _FakeResp(raw_bytes=b"FAKE_PTH_WEIGHTS")
                    if "/idx_1?" in url:
                        return _FakeResp(raw_bytes=b"FAKE_INDEX")
                    if "/meta_1?" in url:
                        return _FakeResp(
                            raw_bytes=json.dumps(
                                {"id": "voice_663fd0", "name": "เสียงของฉัน 2", "epochs": 250}
                            ).encode("utf-8")
                        )
                q = (params or {}).get("q", "")
                if "name='_VoiceModels'" in q:
                    return _FakeResp(json_data={"files": [{"id": "vm_root", "name": "_VoiceModels"}]})
                if "'vm_root' in parents" in q:
                    return _FakeResp(
                        json_data={"files": [{"id": "vf_1", "name": "เสียงของฉัน 2 [voice_663fd0]"}]}
                    )
                if "'vf_1' in parents" in q:
                    return _FakeResp(
                        json_data={
                            "files": [
                                {"id": "pth_1", "name": "model.pth", "size": "16"},
                                {"id": "idx_1", "name": "model.index", "size": "10"},
                                {"id": "meta_1", "name": "meta.json", "size": "64"},
                            ]
                        }
                    )
                return _FakeResp(json_data={"files": []})

            with mock.patch.object(
                drive_uploader, "_get_drive_context", return_value=("root_id", "fake_token")
            ), mock.patch.object(drive_uploader.requests, "get", side_effect=_fake_get):
                res1 = drive_uploader.sync_voice_models_from_drive(cfg, force=False)
                self.assertTrue(res1["ok"])
                self.assertEqual(res1["downloaded"], ["voice_663fd0"])
                self.assertEqual(res1["alreadyLocal"], [])
                self.assertEqual(len(download_calls), 3)
                self.assertEqual((voices_dir / "voice_663fd0" / "model.pth").read_bytes(), b"FAKE_PTH_WEIGHTS")
                self.assertTrue((voices_dir / "voice_663fd0" / "model.index").exists())
                saved_meta = json.loads((voices_dir / "voice_663fd0" / "meta.json").read_text(encoding="utf-8"))
                self.assertEqual(saved_meta["status"], "ready")
                self.assertEqual(saved_meta["name"], "เสียงของฉัน 2")
                self.assertEqual(saved_meta["driveBackup"]["pthFileId"], "pth_1")

                # Second call skips already-local model (0 extra downloads!)
                download_calls.clear()
                res2 = drive_uploader.sync_voice_models_from_drive(cfg, force=False)
                self.assertEqual(res2["downloaded"], [])
                self.assertEqual(res2["alreadyLocal"], ["voice_663fd0"])
                self.assertEqual(len(download_calls), 0)

    def test_studio_check_for_update_detects_new_commit_and_up_to_date(self) -> None:
        from unittest import mock

        import studio_app

        sup = studio_app.StudioSupervisor.__new__(studio_app.StudioSupervisor)
        sup.lock = studio_app.threading.RLock()
        sup.update_info = {
            "checked": False,
            "hasUpdate": False,
            "localSha": "5dd41a8",
            "remoteSha": None,
            "remoteMessage": None,
            "repo": "lukyeelab/KaraokeNAJA",
            "branch": "main",
        }

        class _FakeGhResp:
            status_code = 200

            def json(self):
                return {
                    "sha": "abcdef1234567890",
                    "commit": {"message": "feat: add 1-click OTA self-updater\n\ndetails"},
                }

        with mock.patch("studio_app.requests.get", return_value=_FakeGhResp()):
            with mock.patch("studio_app._read_local_installed_version", return_value={"sha": "5dd41a8"}):
                info = sup.check_for_update()
                self.assertTrue(info["checked"])
                self.assertTrue(info["hasUpdate"])
                self.assertEqual(info["remoteSha"], "abcdef1")
                self.assertEqual(info["remoteMessage"], "feat: add 1-click OTA self-updater")

            with mock.patch("studio_app._read_local_installed_version", return_value={"sha": "abcdef1"}):
                info2 = sup.check_for_update()
                self.assertTrue(info2["checked"])
                self.assertFalse(info2["hasUpdate"])

    def test_try_claim_specific_job_prevents_two_workers_duplicating_same_song(self) -> None:
        from dataclasses import replace
        from unittest import mock

        import main as worker_main

        fake_db = {
            "song-123": {"song_id": "song-123", "status": "pending", "worker_id": None}
        }

        class _FakeResp:
            def __init__(self, data, status_code=200):
                self._data = data
                self.status_code = status_code

            def json(self):
                return self._data

        def _fake_patch(url, headers=None, json=None, timeout=12):
            row = fake_db.get("song-123")
            if row and row["status"] in ("pending", "failed"):
                row["status"] = json["status"]
                row["worker_id"] = json["worker_id"]
                return _FakeResp([dict(row)], 200)
            return _FakeResp([], 200)

        def _fake_get(url, headers=None, timeout=10):
            row = fake_db.get("song-123")
            return _FakeResp([dict(row)] if row else [], 200)

        cfg_pc1 = replace(
            worker_main.config,
            worker_id="pc-rtx3060",
            supabase_url="https://example.supabase.co",
            supabase_service_key="sb_secret_test",
        )
        cfg_pc2 = replace(cfg_pc1, worker_id="pc-gtx1060")

        with mock.patch.object(worker_main.requests, "patch", side_effect=_fake_patch), mock.patch.object(
            worker_main.requests, "get", side_effect=_fake_get
        ):
            # Worker 1 (RTX 3060) wins atomic exclusive claim on `pending`
            with mock.patch.object(worker_main, "config", cfg_pc1):
                ok1, owner1 = worker_main._try_claim_specific_job("song-123", 1, "flac", False)
                self.assertTrue(ok1)
                self.assertIsNone(owner1)

            # Worker 2 (GTX 1060) tries to claim the exact same song -> MUST be rejected with owner="pc-rtx3060"!
            with mock.patch.object(worker_main, "config", cfg_pc2):
                ok2, owner2 = worker_main._try_claim_specific_job("song-123", 1, "flac", False)
                self.assertFalse(ok2)
                self.assertEqual(owner2, "pc-rtx3060")

    def test_has_all_drive_stem_ids_and_base_stem_cleanup_preserves_voice_covers(self) -> None:
        from dataclasses import replace

        import main as worker_main

        complete = {
            "vocals": {"fileId": "fid_v"},
            "guitar": {"fileId": "fid_g"},
            "drums": {"fileId": "fid_d"},
            "others": {"fileId": "fid_o"},
        }
        self.assertTrue(worker_main._has_all_drive_stem_ids(complete))
        self.assertFalse(
            worker_main._has_all_drive_stem_ids({**complete, "others": {"fileId": ""}})
        )
        self.assertFalse(
            worker_main._has_all_drive_stem_ids(
                {**complete, "vocals": {"fileId": "fid_v", "localOnly": True}}
            )
        )
        self.assertFalse(worker_main._has_all_drive_stem_ids({"vocals": {"fileId": "fid_v"}}))

        with tempfile.TemporaryDirectory() as tmp:
            stems_root = Path(tmp) / "stems"
            fmt_dir = stems_root / "yt_abc12345678" / "flac"
            fmt_dir.mkdir(parents=True, exist_ok=True)
            for s in ("vocals", "guitar", "drums", "others"):
                (fmt_dir / f"{s}.flac").write_bytes(b"x" * 1024)
            # Unsynced voice cover in the SAME folder MUST survive base stem cleanup!
            voice_cover = fmt_dir / "vocals_voice_me__v1.flac"
            voice_cover.write_bytes(b"v" * 2048)

            cfg = replace(worker_main.config, stems_cache_dir=stems_root)
            deleted, freed = worker_main._cleanup_local_base_stems(
                "yt_abc12345678", "flac", remove_subtitles=False, cfg=cfg
            )
            self.assertEqual(deleted, 4)
            self.assertEqual(freed, 4096)
            for s in ("vocals", "guitar", "drums", "others"):
                self.assertFalse((fmt_dir / f"{s}.flac").exists())
            self.assertTrue(voice_cover.exists())

    def test_purge_drive_backed_local_stems_only_deletes_confirmed_drive_songs(self) -> None:
        from dataclasses import replace
        from unittest import mock

        import main as worker_main

        with tempfile.TemporaryDirectory() as tmp:
            stems_root = Path(tmp) / "stems"

            # 1. Fully synced song on Drive + synced voice cover + unsynced voice cover
            synced_dir = stems_root / "yt_synced11111" / "flac"
            synced_dir.mkdir(parents=True, exist_ok=True)
            for s in ("vocals", "guitar", "drums", "others"):
                (synced_dir / f"{s}.flac").write_bytes(b"a" * 2048)
            (synced_dir / "vocals_voice_v1__v1.flac").write_bytes(b"b" * 1024)
            (synced_dir / "vocals_voice_local__v1.flac").write_bytes(b"c" * 1024)
            (stems_root / "yt_synced11111" / "exports").mkdir(parents=True, exist_ok=True)
            (stems_root / "yt_synced11111" / "exports" / "cover.mp3").write_bytes(b"m" * 512)
            (stems_root / "yt_synced11111" / "lyrics_synced.json").write_text("[]", encoding="utf-8")

            # 2. Local-only song (Drive upload failed -> fileId="") MUST BE KEPT!
            local_only_dir = stems_root / "yt_localonly22" / "flac"
            local_only_dir.mkdir(parents=True, exist_ok=True)
            for s in ("vocals", "guitar", "drums", "others"):
                (local_only_dir / f"{s}.flac").write_bytes(b"z" * 2048)

            # 3. Active song currently processing MUST BE KEPT!
            active_dir = stems_root / "yt_active33333" / "flac"
            active_dir.mkdir(parents=True, exist_ok=True)
            for s in ("vocals", "guitar", "drums", "others"):
                (active_dir / f"{s}.flac").write_bytes(b"w" * 2048)

            fake_rows = [
                {
                    "id": "song-synced",
                    "canonical_key": "yt_synced11111",
                    "status": "ready",
                    "audio_format": "flac",
                    "drive_files": {
                        "localCached": True,
                        "formats": {
                            "flac": {
                                "vocals": {"fileId": "fv"},
                                "guitar": {"fileId": "fg"},
                                "drums": {"fileId": "fd"},
                                "others": {"fileId": "fo"},
                            }
                        },
                        "subtitles": {"jsonFileId": "fsub"},
                        "voiceCovers": {
                            "v1__v1": {"fileId": "fcov1", "localCached": True, "localOnly": False},
                            "local__v1": {"fileId": "", "localCached": True, "localOnly": True},
                        },
                    },
                },
                {
                    "id": "song-local",
                    "canonical_key": "yt_localonly22",
                    "status": "ready",
                    "audio_format": "flac",
                    "drive_files": {
                        "localCached": True,
                        "formats": {
                            "flac": {
                                "vocals": {"fileId": "", "localOnly": True},
                                "guitar": {"fileId": "", "localOnly": True},
                                "drums": {"fileId": "", "localOnly": True},
                                "others": {"fileId": "", "localOnly": True},
                            }
                        },
                    },
                },
                {
                    "id": "song-active",
                    "canonical_key": "yt_active33333",
                    "status": "ready",
                    "audio_format": "flac",
                    "drive_files": {
                        "localCached": True,
                        "formats": {
                            "flac": {
                                "vocals": {"fileId": "av"},
                                "guitar": {"fileId": "ag"},
                                "drums": {"fileId": "ad"},
                                "others": {"fileId": "ao"},
                            }
                        },
                    },
                },
            ]

            patched_payloads: list[tuple[str, dict]] = []

            class _FakeGetResp:
                status_code = 200

                def raise_for_status(self):
                    return None

                def json(self):
                    return fake_rows

            def _fake_patch(url, headers=None, json=None, timeout=15):
                patched_payloads.append((url, json))
                return _FakeGetResp()

            cfg = replace(
                worker_main.config,
                stems_cache_dir=stems_root,
                supabase_url="https://example.supabase.co",
                supabase_service_key="sb_secret_test",
            )
            with mock.patch.object(worker_main.requests, "get", return_value=_FakeGetResp()), mock.patch.object(
                worker_main.requests, "patch", side_effect=_fake_patch
            ):
                res = worker_main.purge_drive_backed_local_stems(
                    cfg=cfg, active_canonical_keys={"yt_active33333"}
                )

            self.assertTrue(res["ok"])
            self.assertEqual(res["scannedFolders"], 3)
            self.assertEqual(res["purgedSongs"], 1)
            self.assertEqual(res["keptUnsynced"], 2)
            # Base stems + synced cover + export + subtitles removed
            self.assertFalse((synced_dir / "vocals.flac").exists())
            self.assertFalse((synced_dir / "vocals_voice_v1__v1.flac").exists())
            self.assertFalse((stems_root / "yt_synced11111" / "exports").exists())
            self.assertFalse((stems_root / "yt_synced11111" / "lyrics_synced.json").exists())
            # Local-only voice cover, local-only song, and active song MUST remain intact!
            self.assertTrue((synced_dir / "vocals_voice_local__v1.flac").exists())
            self.assertTrue((local_only_dir / "vocals.flac").exists())
            self.assertTrue((active_dir / "vocals.flac").exists())
            # Supabase drive_files patched to localCached=False for song & synced cover
            self.assertEqual(len(patched_payloads), 1)
            patched_df = patched_payloads[0][1]["drive_files"]
            self.assertFalse(patched_df["localCached"])
            self.assertFalse(patched_df["voiceCovers"]["v1__v1"]["localCached"])
            self.assertTrue(patched_df["voiceCovers"]["local__v1"]["localCached"])

    def test_check_and_restore_already_separated_song_checks_supabase_then_drive(self) -> None:
        from dataclasses import replace
        from unittest import mock

        import main as worker_main

        cfg = replace(
            worker_main.config,
            gas_webapp_url="https://script.google.com/macros/s/fake/exec",
            gas_shared_secret="secret",
            keep_local_stem_cache=False,
        )

        # Case 1: Supabase already has all 4 fileIds -> hits Supabase with ZERO Drive API calls
        supa_row = {
            "id": "song-1",
            "canonical_key": "yt_11111111111",
            "status": "ready",
            "audio_format": "flac",
            "drive_files": {
                "formats": {
                    "flac": {
                        "vocals": {"fileId": "v1"},
                        "guitar": {"fileId": "g1"},
                        "drums": {"fileId": "d1"},
                        "others": {"fileId": "o1"},
                    }
                }
            },
        }
        with mock.patch.object(worker_main, "config", cfg), mock.patch.object(
            worker_main, "_get_song_row", return_value=supa_row
        ), mock.patch.object(
            worker_main, "find_existing_stems_on_drive"
        ) as mock_drive_find, mock.patch.object(
            worker_main, "_update_supabase_job"
        ) as mock_job_upd, mock.patch.object(
            worker_main, "_cleanup_local_base_stems"
        ):
            hit = worker_main._check_and_restore_already_separated_song(
                "song-1", "yt_11111111111", "flac", False
            )
            self.assertIsNotNone(hit)
            self.assertEqual(hit["source"], "supabase")
            mock_drive_find.assert_not_called()
            mock_job_upd.assert_called_once_with("song-1", "done", None)

        # Case 2: Supabase lacks fileIds, but Google Drive has all 4 stems -> backfills Supabase cleanly!
        empty_row = {
            "id": "song-2",
            "canonical_key": "yt_22222222222",
            "status": "pending",
            "audio_format": "flac",
            "drive_files": {},
        }
        drive_hit = {
            "folderId": "folder-2",
            "stems": {
                "vocals": {"fileId": "dv", "name": "vocals.flac", "bytes": 100, "mimeType": "audio/flac"},
                "guitar": {"fileId": "dg", "name": "guitar.flac", "bytes": 100, "mimeType": "audio/flac"},
                "drums": {"fileId": "dd", "name": "drums.flac", "bytes": 100, "mimeType": "audio/flac"},
                "others": {"fileId": "do", "name": "others.flac", "bytes": 100, "mimeType": "audio/flac"},
            },
            "subtitles": {"jsonFileId": "djson", "lrcFileId": "dlrc"},
        }
        with mock.patch.object(worker_main, "config", cfg), mock.patch.object(
            worker_main, "_get_song_row", return_value=empty_row
        ), mock.patch.object(
            worker_main, "find_existing_stems_on_drive", return_value=drive_hit
        ), mock.patch.object(
            worker_main, "_update_supabase_song"
        ) as mock_song_upd, mock.patch.object(
            worker_main, "_update_supabase_job"
        ) as mock_job_upd, mock.patch.object(
            worker_main, "_cleanup_local_base_stems"
        ):
            hit2 = worker_main._check_and_restore_already_separated_song(
                "song-2", "yt_22222222222", "flac", False
            )
            self.assertIsNotNone(hit2)
            self.assertEqual(hit2["source"], "google_drive")
            mock_song_upd.assert_called_once()
            saved_payload = mock_song_upd.call_args[0][1]
            self.assertEqual(saved_payload["status"], "ready")
            self.assertFalse(saved_payload["drive_files"]["localCached"])
            self.assertEqual(saved_payload["drive_files"]["subtitles"]["jsonFileId"], "djson")
            mock_job_upd.assert_called_once_with("song-2", "done", None)

    def test_cloudflared_http2_fallback_cmd_and_error_classifier(self) -> None:
        import studio_app

        sup = studio_app.StudioSupervisor.__new__(studio_app.StudioSupervisor)
        sup.node_cfg = {"workerId": "pc-rtx3060", "role": "helper"}
        sup.env_cfg = {"CLOUDFLARE_TUNNEL_TOKEN": "should-never-use-for-helper"}

        cmd_auto, mode_auto, _ = sup._build_cloudflared_cmd(Path("cloudflared.exe"))
        self.assertEqual(mode_auto, "quick")
        self.assertNotIn("--protocol", cmd_auto)

        cmd_h2, mode_h2, _ = sup._build_cloudflared_cmd(
            Path("cloudflared.exe"), protocol="http2", edge_ip="4"
        )
        self.assertEqual(mode_h2, "quick")
        self.assertIn("--protocol", cmd_h2)
        self.assertIn("http2", cmd_h2)
        self.assertIn("--edge-ip-version", cmd_h2)
        self.assertIn("4", cmd_h2)

        msg_429, is_rl = studio_app._classify_tunnel_error(
            "ERR failed to request quick Tunnel: status 429 Too Many Requests"
        )
        self.assertTrue(is_rl)
        self.assertIsNotNone(msg_429)

        msg_quic, is_rl_q = studio_app._classify_tunnel_error(
            "ERR Failed to dial a quic connection error=\"timeout: no recent network activity\""
        )
        self.assertFalse(is_rl_q)
        self.assertIsNotNone(msg_quic)

        msg_ok, is_rl_ok = studio_app._classify_tunnel_error(
            "INF Registered tunnel connection location=sin14"
        )
        self.assertFalse(is_rl_ok)
        self.assertIsNone(msg_ok)

    def test_uninstall_rvc_engine_removes_readonly_applio_and_local_voices_safely(self) -> None:
        import collections
        import os
        import stat
        import threading
        from unittest import mock

        import studio_app

        with tempfile.TemporaryDirectory() as tmp:
            fake_worker = Path(tmp) / "worker"
            fake_cache = fake_worker / ".cache"
            applio_pack = fake_worker / "applio" / ".git" / "objects" / "pack"
            applio_pack.mkdir(parents=True, exist_ok=True)
            pack_file = applio_pack / "pack-test.pack"
            pack_file.write_bytes(b"p" * 4096)
            os.chmod(pack_file, stat.S_IREAD)  # Simulate Windows read-only git pack file!

            voice_file = fake_cache / "voices" / "lukyee" / "model.pth"
            voice_file.parent.mkdir(parents=True, exist_ok=True)
            voice_file.write_bytes(b"v" * 8192)

            # Untouched sibling files that MUST survive uninstall
            torch_ckpt = fake_cache / "torch" / "demucs.th"
            torch_ckpt.parent.mkdir(parents=True, exist_ok=True)
            torch_ckpt.write_bytes(b"t" * 2048)
            env_file = fake_worker / ".env"
            env_file.write_text("WORKER_ID=test\n", encoding="utf-8")

            sup = studio_app.StudioSupervisor.__new__(studio_app.StudioSupervisor)
            sup.lock = threading.RLock()
            sup.desired_running = False
            sup.status = "offline"
            sup.last_error = None
            sup.node_cfg = {"workerId": "test-pc", "role": "helper"}
            sup.env_cfg = {}
            sup.health_cache = {}
            sup.voices_cache = {}
            sup.gpu_stats = {}
            sup.queue_counts = {"pending": 0, "ready": 0}
            sup.cluster_workers = []
            sup.tunnel_status = "offline"
            sup.tunnel_mode = "quick"
            sup.tunnel_url = None
            sup.supabase_synced = False
            sup.last_presence_at = None
            sup.drive_configured = True
            sup.vercel_url = "https://example.com"
            sup.activity = collections.deque(maxlen=20)
            sup.logs = collections.deque(maxlen=50)

            with mock.patch.object(studio_app, "WORKER_DIR", fake_worker), mock.patch.object(
                studio_app, "CACHE_DIR", fake_cache
            ):
                res = sup.uninstall_rvc_engine()

            self.assertTrue(res["ok"])
            self.assertFalse(res["stillExists"])
            self.assertGreaterEqual(res["freedBytes"], 12288)
            self.assertFalse((fake_worker / "applio").exists())
            self.assertTrue((fake_cache / "voices").exists())
            self.assertEqual(list((fake_cache / "voices").iterdir()), [])
            # Base Demucs cache & .env MUST remain untouched!
            self.assertTrue(torch_ckpt.exists())
            self.assertTrue(env_file.exists())

    def test_applio_2026_and_legacy_layout_detection_and_prerequisites(self) -> None:
        from dataclasses import replace
        from unittest import mock

        import rvc_engine
        import rvc_infer_fast

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 1. Applio 2026 layout (`backend/` + `models/`)
            a26 = root / "applio2026"
            (a26 / "backend" / "infer").mkdir(parents=True, exist_ok=True)
            (a26 / "backend" / "infer" / "infer.py").write_text("# 2026", encoding="utf-8")
            (a26 / "core.py").write_text("# core", encoding="utf-8")
            self.assertTrue(rvc_engine._is_applio_2026_layout(a26))
            self.assertIsNone(rvc_engine._find_rmvpe_path(a26))

            cfg26 = replace(load_config(), applio_dir=a26, voices_dir=root / "voices")
            # Missing rmvpe/contentvec -> calls new click CLI flags `--pretraineds-hifigan --models --no-exe`
            with mock.patch.object(rvc_engine.subprocess, "run") as mock_run:
                mock_run.return_value = mock.Mock(returncode=0, stdout="", stderr="")
                rvc_engine._ensure_applio_prerequisites(cfg26)
                mock_run.assert_called_once()
                cmd = mock_run.call_args[0][0]
                self.assertIn("prerequisites", cmd)
                self.assertIn("--models", cmd)
                self.assertIn("--no-exe", cmd)
                self.assertNotIn("False", cmd)

            # Once rmvpe.pt & contentvec exist under `models/`, skips prerequisites cleanly
            (a26 / "models" / "predictors").mkdir(parents=True, exist_ok=True)
            (a26 / "models" / "predictors" / "rmvpe.pt").write_bytes(b"r" * 16)
            (a26 / "models" / "embedders" / "contentvec").mkdir(parents=True, exist_ok=True)
            (a26 / "models" / "embedders" / "contentvec" / "model.safetensors").write_bytes(b"c" * 16)
            self.assertIsNotNone(rvc_engine._find_rmvpe_path(a26))
            with mock.patch.object(rvc_engine.subprocess, "run") as mock_run2:
                rvc_engine._ensure_applio_prerequisites(cfg26)
                mock_run2.assert_not_called()

            # 2. Legacy Applio layout (`rvc/` + `rvc/models/`)
            aleg = root / "applio_legacy"
            (aleg / "rvc" / "infer").mkdir(parents=True, exist_ok=True)
            (aleg / "core.py").write_text("# core", encoding="utf-8")
            self.assertFalse(rvc_engine._is_applio_2026_layout(aleg))

            # 3. rvc_infer_fast routes imports to `backend.*` on 2026 and `rvc.*` on legacy
            fake_b_cfg = mock.MagicMock(inference_config="B_CFG")
            fake_b_inf = mock.MagicMock(VoiceConverter="B_VC")
            fake_r_cfg = mock.MagicMock(inference_config="R_CFG")
            fake_r_inf = mock.MagicMock(VoiceConverter="R_VC")
            fake_modules = {
                "backend": mock.MagicMock(),
                "backend.configs": mock.MagicMock(),
                "backend.configs.config": fake_b_cfg,
                "backend.infer": mock.MagicMock(),
                "backend.infer.infer": fake_b_inf,
                "rvc": mock.MagicMock(),
                "rvc.configs": mock.MagicMock(),
                "rvc.configs.config": fake_r_cfg,
                "rvc.infer": mock.MagicMock(),
                "rvc.infer.infer": fake_r_inf,
            }
            with mock.patch.dict(sys.modules, fake_modules):
                self.assertEqual(rvc_infer_fast._import_applio_converter(a26), ("B_CFG", "B_VC"))
                self.assertEqual(rvc_infer_fast._import_applio_converter(aleg), ("R_CFG", "R_VC"))

    def test_adlib_vocalization_filter_rejects_hype_and_keeps_lyrics(self) -> None:
        from lyrics_engine import _is_vocalization_or_adlib

        # Pure Thai & English vocalizations / hype cries must be rejected
        for adlib in (
            "โว้วววววววว",
            "เฮฮฮฮ้",
            "อูววว อาาา",
            "Woah oh oh",
            "Yeah yeah hey!",
            "โอ้ว โอ้ว เย้",
            "โว้ววววเฮ้",
            "ลา ลา ลา",
        ):
            self.assertTrue(_is_vocalization_or_adlib(adlib), f"Expected ad-lib: {adlib}")

        # Real Thai & English lyrics must NEVER be rejected
        for real_line in (
            "จำได้ไหมในวันที่รักของเรานั้นหอมหวาน",
            "เธอคือเหตุผลที่ยังอยู่ตรงนี้",
            "ขอบคุณที่ยังรักกันเสมอมา",
            "ลาก่อนนะคนดี",
            "I will always love you",
            "Oh baby please stay with me",
        ):
            self.assertFalse(_is_vocalization_or_adlib(real_line), f"False ad-lib: {real_line}")

    def test_stage_banter_detector_cuts_mc_talk_without_harming_lyrics(self) -> None:
        from lyrics_engine import _is_stage_banter

        self.assertTrue(
            _is_stage_banter(
                "สวัสดีครับพวกเราวงดนตรีน้องใหม่ชื่อวงว่า THREE MAN DOWN ครับ",
                sing_ratio=0.1,
                strong_only=True,
            )
        )
        self.assertTrue(
            _is_stage_banter("ขอบคุณครับ ขอเสียงหน่อยครับ", sing_ratio=0.15, strong_only=True)
        )
        self.assertTrue(
            _is_stage_banter("Make some noise everybody! Put your hands up!", sing_ratio=0.2, strong_only=True)
        )

        # Real singing lyrics must NOT be flagged as strong MC banter
        self.assertFalse(
            _is_stage_banter("ขอบคุณที่ยังรักกันจนถึงวันนี้", sing_ratio=0.65, strong_only=True)
        )
        self.assertFalse(
            _is_stage_banter("ขอบคุณที่ยังรักกันจนถึงวันนี้", sing_ratio=0.65, strong_only=False)
        )
        self.assertFalse(
            _is_stage_banter("ฝนตกไหมทางนั้นหนาวไหม", sing_ratio=0.70, strong_only=False)
        )

    def test_hybrid_concert_aligner_fills_extra_verse_drops_adlibs_and_records_banter_spans(self) -> None:
        import numpy as np
        from lyrics_engine import _align_lrclib_to_whisper_stream

        lrclib_lines = [
            {"start": 10.0, "end": 14.0, "text": "ฝนตกไหมทางนั้นหนาวไหม", "words": []},
            {"start": 15.0, "end": 19.0, "text": "เธอยังคิดถึงฉันอยู่หรือเปล่า", "words": []},
            {"start": 20.0, "end": 24.0, "text": "ถ้าเหงาก็โทรมาหาได้เสมอ", "words": []},
        ]

        # Build a 40s sing_mask at 20 fps:
        # 1..5s: MC stage banter (spoken, low sing_ratio)
        # 6..7.5s: Hype ad-lib "โว้วววววววว"
        # 10..24s: 3 canonical LRCLIB lines (high sing_ratio)
        # 26..29s: Extra live concert sung line missing from LRCLIB (high sing_ratio)
        fps = 20
        sing_mask = np.zeros(40 * fps, dtype=bool)
        sing_mask[10 * fps : 24 * fps] = True
        sing_mask[26 * fps : 29 * fps] = True

        whisper_words = [
            # Spoken MC banter (1.0s - 4.8s)
            {"start": 1.0, "end": 2.0, "text": "สวัสดีครับพวกเราวงดนตรีน้องใหม่"},
            {"start": 2.1, "end": 3.5, "text": "ชื่อวงว่า"},
            {"start": 3.6, "end": 4.8, "text": "THREE MAN DOWN ครับ"},
            # Ad-lib shout (6.2s - 7.3s)
            {"start": 6.2, "end": 7.3, "text": "โว้วววววววว"},
            # Line 1 (10.0s - 13.5s)
            {"start": 10.0, "end": 13.5, "text": "ฝนตกไหมทางนั้นหนาวไหม"},
            # Line 2 (15.0s - 18.5s)
            {"start": 15.0, "end": 18.5, "text": "เธอยังคิดถึงฉันอยู่หรือเปล่า"},
            # Line 3 (20.0s - 23.5s)
            {"start": 20.0, "end": 23.5, "text": "ถ้าเหงาก็โทรมาหาได้เสมอ"},
            # Extra genuinely sung live verse NOT in LRCLIB (26.0s - 28.8s)
            {"start": 26.0, "end": 27.3, "text": "คืนนี้ดาวเต็มฟ้า"},
            {"start": 27.4, "end": 28.8, "text": "อยากกอดเธอไว้ให้นาน"},
        ]

        banter_spans: list[tuple[float, float]] = []
        aligned, match_ratio = _align_lrclib_to_whisper_stream(
            lrclib_lines,
            whisper_words,
            max_dur=40.0,
            sing_mask=sing_mask,
            sing_fps=fps,
            banter_spans_out=banter_spans,
        )

        texts = [ln["text"] for ln in aligned]
        self.assertGreaterEqual(match_ratio, 0.99)
        self.assertEqual(len(texts), 4)
        self.assertEqual(texts[0], "ฝนตกไหมทางนั้นหนาวไหม")
        self.assertEqual(texts[1], "เธอยังคิดถึงฉันอยู่หรือเปล่า")
        self.assertEqual(texts[2], "ถ้าเหงาก็โทรมาหาได้เสมอ")
        self.assertIn("คืนนี้ดาวเต็มฟ้า", texts[3])
        # Banter and ad-libs must NOT appear in karaoke lyrics
        for t in texts:
            self.assertNotIn("สวัสดี", t)
            self.assertNotIn("THREE MAN DOWN", t)
            self.assertNotIn("โว้ว", t)
        # Strong MC banter span must be captured for vocal audio muting!
        self.assertEqual(len(banter_spans), 1)
        self.assertAlmostEqual(banter_spans[0][0], 1.0, places=1)
        self.assertAlmostEqual(banter_spans[0][1], 4.8, places=1)

    def test_mute_audio_spans_zeroes_banter_window_smoothly(self) -> None:
        import tempfile
        import numpy as np
        import soundfile as sf
        from lyrics_engine import mute_audio_spans

        sr = 16000
        dur = 6.0
        t = np.linspace(0.0, dur, int(sr * dur), endpoint=False, dtype=np.float32)
        wave = 0.5 * np.sin(2.0 * np.pi * 440.0 * t)
        stereo = np.stack([wave, wave], axis=1)

        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "vocals.wav"
            sf.write(str(wav_path), stereo, sr, subtype="PCM_16")

            muted_count = mute_audio_spans(wav_path, wav_path, [(1.5, 3.5)], fade_sec=0.06)
            self.assertEqual(muted_count, 1)

            out, out_sr = sf.read(str(wav_path), dtype="float32")
            self.assertEqual(out_sr, sr)
            self.assertEqual(out.shape, stereo.shape)

            # Outside banter span (0.2s..1.2s and 4.0s..5.5s): audio preserved intact
            pre_rms = float(np.sqrt(np.mean(out[int(0.2 * sr) : int(1.2 * sr)] ** 2)))
            post_rms = float(np.sqrt(np.mean(out[int(4.0 * sr) : int(5.5 * sr)] ** 2)))
            # Inside center of muted banter span (1.8s..3.2s): strictly silenced
            mid_rms = float(np.sqrt(np.mean(out[int(1.8 * sr) : int(3.2 * sr)] ** 2)))

            self.assertGreater(pre_rms, 0.30)
            self.assertGreater(post_rms, 0.30)
            self.assertLess(mid_rms, 1e-4)

    def test_banter_spans_serialize_and_parse_for_rvc_only_muting(self) -> None:
        import main as worker_main

        raw_spans = [(12.3456, 18.9012), (1.0, 1.1), (2.5, 5.25)]
        serialized = worker_main._serialize_banter_spans(raw_spans)
        # Tiny <0.25s span dropped, sorted chronologically and rounded to 3 decimals
        self.assertEqual(serialized, [[2.5, 5.25], [12.346, 18.901]])

        parsed = worker_main._parse_banter_spans(
            serialized + [["bad", "row"], [30.0, 30.1], "invalid"]
        )
        self.assertEqual(parsed, [(2.5, 5.25), (12.346, 18.901)])
        self.assertEqual(worker_main._parse_banter_spans(None), [])

    def test_convert_song_vocals_keeps_ai_vocals_pure_lead_and_emits_backing_track(self) -> None:
        import json
        import tempfile
        from dataclasses import replace
        from unittest import mock

        from config import load_config
        import rvc_engine

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            applio_dir = root / "applio"
            applio_dir.mkdir(parents=True, exist_ok=True)
            (applio_dir / "core.py").write_text("# core", encoding="utf-8")

            voices_dir = root / "voices"
            vdir = voices_dir / "voice_test"
            vdir.mkdir(parents=True, exist_ok=True)
            (vdir / "model.pth").write_bytes(b"PTH")

            cfg = replace(load_config(), applio_dir=applio_dir, voices_dir=voices_dir, temp_dir=root / "tmp")
            vocals_in = root / "vocals.flac"
            vocals_in.write_bytes(b"FAKE_IN")
            out_path = root / "vocals_voice_v1.flac"
            emit_lead = root / "upgrade" / "vocals.flac"
            emit_backing = root / "upgrade" / "backing_vocals.flac"

            def _fake_subproc_run(cmd, *args, **kwargs):
                # vocal_splitter.py invocation -> create lead/backing files + print SPLIT_RESULT
                if any("vocal_splitter.py" in str(c) for c in cmd):
                    lo = Path(cmd[cmd.index("--lead-out") + 1])
                    bo = Path(cmd[cmd.index("--backing-out") + 1])
                    lo.parent.mkdir(parents=True, exist_ok=True)
                    lo.write_bytes(b"LEAD_WAV")
                    bo.write_bytes(b"BACKING_WAV")
                    res_json = json.dumps({"ok": True, "backing_rms": 0.045, "fallback_used": False})
                    return mock.Mock(returncode=0, stdout=f"SPLIT_RESULT: {res_json}\n", stderr="")
                # FFmpeg commands -> touch output path (last arg)
                dst = Path(cmd[-1])
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(b"AUDIO_OUT")
                return mock.Mock(returncode=0, stdout="", stderr="")

            class _FakePopen:
                def __init__(self, cmd, *args, **kwargs):
                    out_wav = Path(cmd[cmd.index("--output-path") + 1])
                    out_wav.parent.mkdir(parents=True, exist_ok=True)
                    out_wav.write_bytes(b"RVC_RAW")
                    self.stdout = iter(["INFER_DONE: sec=1.0\n"])

                def wait(self):
                    return 0

            captured_mix_kwargs: dict = {}

            def _fake_match_loudness(**kwargs):
                captured_mix_kwargs.update(kwargs)
                Path(kwargs["out_wav"]).write_bytes(b"FINAL_MIX")
                return {"ok": True}

            with mock.patch.object(rvc_engine, "_ensure_applio_prerequisites"), mock.patch.object(
                rvc_engine, "_ensure_contentvec_safetensors"
            ), mock.patch.object(
                rvc_engine, "probe_duration_sec", return_value=10.0
            ), mock.patch.object(
                rvc_engine.subprocess, "run", side_effect=_fake_subproc_run
            ), mock.patch.object(
                rvc_engine.subprocess, "Popen", side_effect=_FakePopen
            ), mock.patch.object(
                rvc_engine, "match_vocal_loudness_and_mix", side_effect=_fake_match_loudness
            ):
                rvc_engine.convert_song_vocals_sync(
                    config=cfg,
                    vocals_input_path=vocals_in,
                    output_path=out_path,
                    voice_id="voice_test",
                    audio_format="flac",
                    separate_backing_vocals=True,
                    mix_backing_into_output=False,
                    emit_lead_out=emit_lead,
                    emit_backing_out=emit_backing,
                )

            # AI VOCALS must NOT have original backing vocals mixed inside it!
            self.assertIsNone(captured_mix_kwargs.get("backing_wav"))
            # Split Lead & Backing tracks must both be emitted for 5-stem promotion!
            self.assertTrue(emit_lead.exists())
            self.assertTrue(emit_backing.exists())
            self.assertTrue(out_path.exists())

    def test_vocal_loudness_matcher_applies_28pct_boost_without_clipping(self) -> None:
        import tempfile
        import numpy as np
        import soundfile as sf
        from vocal_postprocess import match_vocal_loudness_and_mix

        sr = 44100
        dur = 2.0
        t = np.linspace(0.0, dur, int(sr * dur), endpoint=False, dtype=np.float32)
        ref_wave = 0.25 * np.sin(2.0 * np.pi * 440.0 * t)
        rvc_wave = 0.15 * np.sin(2.0 * np.pi * 440.0 * t)
        ref_stereo = np.stack([ref_wave, ref_wave], axis=1)
        rvc_stereo = np.stack([rvc_wave, rvc_wave], axis=1)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ref_wav = root / "ref.wav"
            rvc_wav = root / "rvc.wav"
            out_wav = root / "out.wav"
            sf.write(str(ref_wav), ref_stereo, sr, subtype="PCM_16")
            sf.write(str(rvc_wav), rvc_stereo, sr, subtype="PCM_16")

            metrics = match_vocal_loudness_and_mix(
                ref_lead_wav=ref_wav,
                rvc_lead_wav=rvc_wav,
                out_wav=out_wav,
                full_orig_wav=ref_wav,
                match_loudness=True,
                target_gain_boost=1.28,
            )
            # 1.28x linear gain = +2.14 dB relative to original reference, zero clipping
            self.assertGreaterEqual(metrics["after_delta_db"], 1.8)
            self.assertLessEqual(metrics["after_delta_db"], 2.5)
            self.assertLessEqual(metrics["peak"], 0.97)
            self.assertAlmostEqual(metrics["target_gain_boost"], 1.28, places=2)


if __name__ == "__main__":
    unittest.main()
