import { beforeEach, describe, expect, it } from 'vitest';
import {
  canonicalizeSource,
  detectKaraokeDirect,
  parseArtistTitle,
  parseDurationTextToSec,
  parseYouTubeId,
} from '../karaoke-detect';
import { findActiveLyric, parseLrc } from '../lrc-parser';
import { CHUNK_ALIGNMENT_BYTES, computeChunkRanges } from '../storage/drive-client';
import {
  addSongToQueue,
  createRoom,
  getDevJobsForTests,
  getRoomQueue,
  mutateQueueItem,
  resetDevStateForTests,
} from '../data/room-store';

describe('karaoke-detect', () => {
  it('extracts YouTube video IDs from watch, short, embed, and music URLs', () => {
    expect(parseYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeId('https://youtu.be/dQw4w9WgXcQ?t=42')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeId('https://youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeId('https://music.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeId('not a url')).toBeNull();
  });

  it('detects Thai and English karaoke / instrumental titles', () => {
    expect(detectKaraokeDirect('ทรงอย่างแบด - Paper Planes (คาราโอเกะ)')).toBe(true);
    expect(detectKaraokeDirect('Bohemian Rhapsody Karaoke Instrumental')).toBe(true);
    expect(detectKaraokeDirect('Song Name [Off Vocal]')).toBe(true);
    expect(detectKaraokeDirect('ทรงอย่างแบด - Paper Planes [Official MV]')).toBe(false);
  });

  it('parses Thai Title - Artist and English Artist - Title and strips MV/event noise cleanly', () => {
    expect(parseArtistTitle('Paper Planes - ทรงอย่างแบด (Official MV)')).toEqual({
      artist: 'Paper Planes',
      title: 'ทรงอย่างแบด',
    });
    expect(parseArtistTitle('ถ้าเธอรักฉันจริง - Three Man Down |Official MV|', 'GeneLab')).toEqual({
      title: 'ถ้าเธอรักฉันจริง',
      artist: 'Three Man Down',
    });
    expect(
      parseArtistTitle('ROCK MOUNTAIN 2024 : ถ้าเธอรักฉันจริง - Three Man Down', 'GMM Show')
    ).toEqual({
      title: 'ถ้าเธอรักฉันจริง',
      artist: 'Three Man Down',
    });
    expect(parseDurationTextToSec('5:16')).toBe(316);
    expect(parseDurationTextToSec('1:02:05')).toBe(3725);
    expect(canonicalizeSource('https://youtu.be/dQw4w9WgXcQ').canonicalKey).toBe('yt_dQw4w9WgXcQ');
  });
});

describe('lrc-parser', () => {
  it('parses standard and enhanced word-level LRC and locates active line/word with sync offset', () => {
    const sample = [
      '[00:02.00] <00:02.00>สวัสดี <00:02.80>คาราโอเกะ',
      '[00:05.50] ท่อนต่อไปกำลังจะมา',
    ].join('\n');

    const lines = parseLrc(sample);
    expect(lines).toHaveLength(2);
    expect(lines[0].words).toHaveLength(2);
    expect(lines[0].text).toBe('สวัสดี คาราโอเกะ');

    const at3s = findActiveLyric(lines, 3.0, 0);
    expect(at3s.activeIndex).toBe(0);
    expect(at3s.activeWordIndex).toBe(1);
    expect(at3s.nextLine?.text).toBe('ท่อนต่อไปกำลังจะมา');

    // +3000ms offset pushes time 3.0 -> 6.0 (into line 2)
    const shifted = findActiveLyric(lines, 3.0, 3000);
    expect(shifted.activeIndex).toBe(1);
  });

  it('caps line end before long instrumental solos and reports isInstrumentalBreak with countdown', () => {
    const soloLrc = [
      '[02:47.21] รีบไปจากฉันเถอะเธอ',
      '[03:10.46] ถ้าเธอรักฉันจริง',
    ].join('\n');

    const parsed = parseLrc(soloLrc);
    expect(parsed).toHaveLength(2);
    // Must NOT stretch across the 23.25s guitar solo
    expect(parsed[0].end).toBeLessThan(parsed[1].start - 10);

    // Explicitly aligned waveform bounds (vocal ends at 172.45s, next line at 190.46s)
    const aligned = [
      { start: 167.21, end: 172.45, text: 'รีบไปจากฉันเถอะเธอ', words: [] },
      { start: 190.46, end: 193.1, text: 'ถ้าเธอรักฉันจริง', words: [] },
    ];

    // While singing at 170s: active line is shown
    const singing = findActiveLyric(aligned, 170.0, 0);
    expect(singing.isInstrumentalBreak).toBe(false);
    expect(singing.line?.text).toBe('รีบไปจากฉันเถอะเธอ');
    expect(singing.lineProgress).toBeGreaterThan(0.5);
    expect(singing.lineProgress).toBeLessThan(0.6);

    // At 2:55 (175s) during instrumental break: line clears and shows upcoming cue + countdown
    const duringSolo = findActiveLyric(aligned, 175.0, 0);
    expect(duringSolo.isInstrumentalBreak).toBe(true);
    expect(duringSolo.line).toBeNull();
    expect(duringSolo.nextLine?.text).toBe('ถ้าเธอรักฉันจริง');
    expect(duringSolo.nextLineStartsInSec).toBeCloseTo(15.46, 2);

    // Right when next chorus starts at 190.5s: active line resumes
    const resumed = findActiveLyric(aligned, 190.5, 0);
    expect(resumed.isInstrumentalBreak).toBe(false);
    expect(resumed.line?.text).toBe('ถ้าเธอรักฉันจริง');
  });
});

describe('Google Drive 256 KiB chunk boundary math', () => {
  it('ensures every non-final chunk is a strict multiple of 262,144 bytes across FLAC (80MB) and WAV (168MB)', () => {
    for (const totalBytes of [1024, CHUNK_ALIGNMENT_BYTES, 80 * 1024 * 1024 + 123, 168 * 1024 * 1024 + 7]) {
      const ranges = computeChunkRanges(totalBytes);
      expect(ranges.length).toBeGreaterThan(0);
      expect(ranges[0].start).toBe(0);
      expect(ranges[ranges.length - 1].end).toBe(totalBytes - 1);

      let covered = 0;
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i];
        expect(r.start).toBe(covered);
        expect(r.size).toBe(r.end - r.start + 1);
        if (i < ranges.length - 1) {
          expect(r.size % CHUNK_ALIGNMENT_BYTES).toBe(0);
        }
        covered += r.size;
      }
      expect(covered).toBe(totalBytes);
    }
  });
});

describe('room-store 2-lane queue, deduplication, play-next, and format replacement', () => {
  beforeEach(() => {
    resetDevStateForTests();
  });

  it('defaults room audio format to FLAC, supports Play Next, soft-deletes into Lane 2 wishlist, and supports replace_existing format upgrade', async () => {
    const { room } = await createRoom('Test Room', 'TEST01');
    expect(room.settings.audioFormat).toBe('flac');

    const first = await addSongToQueue('TEST01', {
      sourceInput: 'https://youtu.be/aaaaaaaaaaa',
      title: 'Artist A - Song One [Official MV]',
    });
    expect(first.song.audioFormat).toBe('flac');
    expect(first.enqueuedLane).toBe(1);

    // Karaoke Direct title skips AI processing completely
    const direct = await addSongToQueue('TEST01', {
      sourceInput: 'https://youtu.be/bbbbbbbbbbb',
      title: 'Artist B - Song Two (คาราโอเกะ)',
    });
    expect(direct.queueItem.mode).toBe('karaoke_direct');
    expect(direct.enqueuedLane).toBeNull();

    // Third song added normally, then jumped to top via Play Next
    const third = await addSongToQueue('TEST01', {
      sourceInput: 'https://youtu.be/ccccccccccc',
      title: 'Artist C - Song Three',
    });
    await mutateQueueItem('TEST01', 'play_next', third.queueItem.id);

    let q = await getRoomQueue('TEST01', 'host');
    expect(q.queued[0].id).toBe(third.queueItem.id);

    // Soft-delete first song -> moves to Lane 2 wishlist (for Home PC idle only!)
    await mutateQueueItem('TEST01', 'remove', first.queueItem.id);
    q = await getRoomQueue('TEST01', 'host');
    expect(q.wishlistCount).toBe(1);
    const jobs = getDevJobsForTests();
    const firstJob = jobs.find((j) => j.songId === first.song.id);
    expect(firstJob?.lane).toBe(2);

    // Reprocess with Opus and replaceExisting = true
    await mutateQueueItem('TEST01', 'reprocess_format', third.queueItem.id, {
      audioFormat: 'opus',
      replaceExisting: true,
    });
    const thirdJob = getDevJobsForTests().find((j) => j.songId === third.song.id);
    expect(thirdJob?.audioFormat).toBe('opus');
    expect(thirdJob?.replaceExisting).toBe(true);
    expect(thirdJob?.lane).toBe(1);
  });
});
