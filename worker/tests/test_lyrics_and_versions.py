"""Unit tests for Concert AI lyrics alignment, LRC formatting, and RVC cover versioning."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from lyrics_engine import (  # noqa: E402
    _align_lrclib_to_whisper_stream,
    format_synced_lyrics_to_lrc,
    is_likely_live_or_unofficial,
)
from main import _compute_next_voice_cover_version  # noqa: E402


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


if __name__ == "__main__":
    unittest.main()
