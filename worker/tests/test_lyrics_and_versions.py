"""Unit tests for Concert AI lyrics alignment, LRC formatting, and RVC cover versioning."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from lyrics_engine import (  # noqa: E402
    _align_lrclib_to_whisper_stream,
    format_synced_lyrics_to_lrc,
    is_likely_live_or_unofficial,
)
from main import _compute_next_voice_cover_version  # noqa: E402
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


if __name__ == "__main__":
    unittest.main()
