import { beforeEach, describe, expect, it } from 'vitest';
import {
  canonicalizeSource,
  detectKaraokeDirect,
  parseArtistTitle,
  parseDurationTextToSec,
  parseYouTubeId,
} from '../karaoke-detect';
import { computeRowWipePercents, findActiveLyric, parseLrc } from '../lrc-parser';
import {
  isThaiCombiningMark,
  shouldInsertSpaceBetween,
  splitBalancedLyricLines,
  splitBalancedWordRows,
} from '../lyric-line-wrap';
import { CHUNK_ALIGNMENT_BYTES, computeChunkRanges } from '../storage/drive-client';
import {
  addSongToQueue,
  checkGuestPriorityJumpQuota,
  createRoom,
  enqueueBackgroundJobSafe,
  getDevJobsForTests,
  getRoomQueue,
  hasCompleteDriveStems,
  listReadySongsLibrary,
  mutateQueueItem,
  patchSongDriveFiles,
  resetDevStateForTests,
} from '../data/room-store';
import {
  DEFAULT_ROOM_SETTINGS,
  MIXER_CHANNELS,
  STEM_NAMES,
  clampLyricsFontScale,
  getVoiceCoverKey,
  getVoiceCoverLabel,
  resolveLyricsFontFamily,
} from '../types';
import { createPlaybackClockStore } from '../audio/playback-clock-store';
import {
  createYoutubeDriftSyncState,
  evaluateYoutubeDriftSync,
} from '../audio/youtube-sync';
import type { StemMixerEngine } from '../audio/stem-mixer-engine';
import {
  rankIdleDispatchWorkers,
  selectBestWorkerNode,
  type ResolvedWorkerNode,
} from '../worker-registry';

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

  it('computes word-driven per-row orange wipe percents with pause-hold, melisma, Thai wrapping, and linear fallback', () => {
    const pauseLine = {
      start: 10.0,
      end: 15.0,
      text: 'Last Christmas I gave',
      words: [
        { start: 10.0, end: 11.0, text: 'Last' },
        { start: 11.0, end: 12.0, text: 'Christmas' },
        // 1.5s mid-line pause (12.0..13.5)
        { start: 13.5, end: 14.0, text: 'I' },
        { start: 14.0, end: 15.0, text: 'gave' },
      ],
    };
    const singleRow = splitBalancedLyricLines(pauseLine.text, 40);
    expect(singleRow).toHaveLength(1);

    // During mid-line pause (12.5s & 13.2s): wipe holds steady at end of "Christmas"
    const atPauseEarly = computeRowWipePercents(pauseLine, singleRow, 12.5)[0];
    const atPauseLate = computeRowWipePercents(pauseLine, singleRow, 13.2)[0];
    expect(atPauseEarly).toBeCloseTo(atPauseLate, 4);
    expect(atPauseEarly).toBeGreaterThan(50);
    expect(atPauseEarly).toBeLessThan(80);

    // During held word "gave" (14.5s = halfway through 14.0..15.0): progresses smoothly past pause
    const midLast = computeRowWipePercents(pauseLine, singleRow, 14.5)[0];
    expect(midLast).toBeGreaterThan(atPauseLate);
    expect(midLast).toBeLessThan(100);
    expect(computeRowWipePercents(pauseLine, singleRow, 15.0)[0]).toBe(100);

    // Multi-row Thai line with cluster-level words: Row 1 hits 100% right when Row 1 ends, Row 2 stays 0% until Row 2 begins
    const thaiText = 'ฉันไม่เคยแม้แต่ฝัน ว่าจะได้พบเธอท่ามกลาง';
    const thaiRows = splitBalancedLyricLines(thaiText, 24);
    expect(thaiRows).toHaveLength(2);
    const thaiLine = {
      start: 20.0,
      end: 26.0,
      text: thaiText,
      words: [
        { start: 20.0, end: 22.5, text: thaiRows[0].text },
        { start: 23.5, end: 26.0, text: thaiRows[1].text },
      ],
    };
    const betweenRows = computeRowWipePercents(thaiLine, thaiRows, 23.0);
    expect(betweenRows[0]).toBe(100);
    expect(betweenRows[1]).toBe(0);
    const midRow2 = computeRowWipePercents(thaiLine, thaiRows, 24.75);
    expect(midRow2[0]).toBe(100);
    expect(midRow2[1]).toBeCloseTo(50, 1);

    // Fallback to linear progress when words array is empty
    const noWordsLine = { start: 0, end: 4, text: 'hello world', words: [] };
    const noWordsRows = splitBalancedLyricLines(noWordsLine.text, 30);
    expect(computeRowWipePercents(noWordsLine, noWordsRows, 2.0)[0]).toBeCloseTo(50, 1);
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

  it('lists ready songs upfront, persists per-song sync offset, and supports multi-version cover deletion', async () => {
    await createRoom('Library Room', 'LIB001');
    const directReady = await addSongToQueue('LIB001', {
      sourceInput: 'https://youtu.be/ddddddddddd',
      title: 'Three Man Down - ข้างกัน (คาราโอเกะ)',
    });
    // Pending stem song should NOT appear in ready library
    await addSongToQueue('LIB001', {
      sourceInput: 'https://youtu.be/eeeeeeeeeee',
      title: 'Three Man Down - ถ้าเธอรักฉันจริง',
    });

    const patched = await patchSongDriveFiles(directReady.song.id, (cur) => ({
      ...cur,
      lyricsOffsetMs: -2400,
      subtitles: { mode: 'concert', lineCount: 38, updatedAt: '2026-12-26T00:00:00Z' },
      voiceCovers: {
        voice_me__v1: {
          coverId: 'voice_me__v1',
          version: 1,
          voiceId: 'voice_me',
          voiceName: 'เสียงฉัน',
          pitchShift: 0,
          fileId: 'f1',
          name: 'vocals_voice_voice_me__v1.flac',
          bytes: 1000,
          mimeType: 'audio/flac',
        },
        voice_me__v2: {
          coverId: 'voice_me__v2',
          version: 2,
          voiceId: 'voice_me',
          voiceName: 'เสียงฉัน',
          pitchShift: -2,
          fileId: 'f2',
          name: 'vocals_voice_voice_me__v2.flac',
          bytes: 1000,
          mimeType: 'audio/flac',
        },
      },
    }));
    expect(patched?.lyricsOffsetMs).toBe(-2400);
    expect(Object.keys(patched?.voiceCovers || {})).toHaveLength(2);

    const lib = await listReadySongsLibrary({ limit: 12, offset: 0 });
    expect(lib.total).toBe(1);
    expect(lib.songs[0].id).toBe(directReady.song.id);
    expect(lib.songs[0].voiceCoverCount).toBe(2);
    expect(lib.songs[0].lyricsMode).toBe('concert');

    const v2 = patched!.voiceCovers!.voice_me__v2;
    expect(getVoiceCoverKey(v2)).toBe('voice_me__v2');
    expect(getVoiceCoverLabel(v2)).toBe('เสียงฉัน v2 (-2st)');

    // Delete v1 while preserving v2
    const afterDelete = await patchSongDriveFiles(directReady.song.id, (cur) => {
      const next = { ...(cur.voiceCovers || {}) };
      delete next.voice_me__v1;
      return { ...cur, voiceCovers: next };
    });
    expect(Object.keys(afterDelete?.voiceCovers || {})).toEqual(['voice_me__v2']);
  });
});

describe('lyric-line-wrap (Thai & English balanced karaoke wrapping)', () => {
  it('prevents lonely English orphan words like "days" and keeps contractions intact', () => {
    const lines = splitBalancedLyricLines("And you won't catch me counting down the days", 30);
    expect(lines).toHaveLength(2);
    // Line 2 must NOT be a 1-word orphan like "days"
    expect(lines[1].text.split(/\s+/).length).toBeGreaterThanOrEqual(3);
    expect(lines[0].text.split(/\s+/).length).toBeGreaterThanOrEqual(3);
    // Contraction "won't" stays glued together
    expect(`${lines[0].text} ${lines[1].text}`).toBe(
      "And you won't catch me counting down the days"
    );
    expect(lines.some((l) => l.text.includes("won't"))).toBe(true);
    // Sequential wipe ratios cover [0..1] cleanly
    expect(lines[0].startRatio).toBe(0);
    expect(lines[0].endRatio).toBeGreaterThan(0.35);
    expect(lines[0].endRatio).toBeLessThan(0.65);
    expect(lines[1].startRatio).toBeCloseTo(lines[0].endRatio, 5);
    expect(lines[1].endRatio).toBe(1);
  });

  it('segments long Thai lyrics on valid word boundaries with zero split combining marks', () => {
    const thaiLine = 'ถ้าเธอรักฉันจริงก็อย่าปล่อยให้ฉันต้องรอเก้ออยู่คนเดียวตรงนี้';
    const lines = splitBalancedLyricLines(thaiLine, 30);
    expect(lines).toHaveLength(2);
    expect(lines[0].isThai).toBe(true);
    expect(lines[1].isThai).toBe(true);
    expect(lines[0].text + lines[1].text).toBe(thaiLine);
    expect(isThaiCombiningMark(lines[1].text)).toBe(false);
    // Balanced length — no tiny stray syllable on line 2
    expect(lines[1].text.length).toBeGreaterThan(10);
    expect(lines[0].text.length).toBeGreaterThan(10);
  });

  it('keeps short lines on a single line without unnecessary splitting', () => {
    const en = splitBalancedLyricLines('Christmas came early this year', 30);
    expect(en).toHaveLength(1);
    expect(en[0].text).toBe('Christmas came early this year');

    const th = splitBalancedLyricLines('เธอมีรอยยิ้มอันตราย', 30);
    expect(th).toHaveLength(1);
    expect(th[0].text).toBe('เธอมีรอยยิ้มอันตราย');
  });

  it('balances word-level karaoke rows and suppresses artificial spaces between Thai words', () => {
    const words = [
      { start: 0, end: 0.4, text: 'And' },
      { start: 0.4, end: 0.8, text: 'you' },
      { start: 0.8, end: 1.3, text: "won't" },
      { start: 1.3, end: 1.8, text: 'catch' },
      { start: 1.8, end: 2.2, text: 'me' },
      { start: 2.2, end: 2.8, text: 'counting' },
      { start: 2.8, end: 3.3, text: 'down' },
      { start: 3.3, end: 3.7, text: 'the' },
      { start: 3.7, end: 4.2, text: 'days' },
    ];
    const rows = splitBalancedWordRows(words, 30);
    expect(rows).toHaveLength(2);
    expect(rows[1].words.length).toBeGreaterThanOrEqual(3);
    const flattenedIndices = rows.flatMap((r) => r.words.map((w) => w.originalIndex));
    expect(flattenedIndices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    expect(shouldInsertSpaceBetween('รัก', 'เธอ')).toBe(false);
    expect(shouldInsertSpaceBetween('counting', 'down')).toBe(true);
    expect(shouldInsertSpaceBetween('รัก', 'you')).toBe(true);
  });
});

describe('1-person 1-active-jump (ลัดคิว) fairness rule', () => {
  beforeEach(() => {
    resetDevStateForTests();
  });

  it('limits each guest to 1 active priority jump until finished, while Host has unlimited jumps', async () => {
    await createRoom('Party Room', 'FAIR01');

    // Initial song playing
    const base = await addSongToQueue('FAIR01', {
      sourceInput: 'https://youtu.be/11111111111',
      title: 'Base Song',
      requestedBy: 'Host',
    });
    await mutateQueueItem('FAIR01', 'set_playing', base.queueItem.id);

    // Normal queued song
    await addSongToQueue('FAIR01', {
      sourceInput: 'https://youtu.be/22222222222',
      title: 'Normal Queue Song',
      requestedBy: 'Host',
    });

    // 1. Guest A jumps 1 song -> succeeds & tagged isPriorityJump
    const jumpA1 = await addSongToQueue('FAIR01', {
      sourceInput: 'https://youtu.be/33333333333',
      title: 'Guest A Jumped Song',
      requestedBy: 'ต้น',
      requestedDeviceId: 'dev_ton',
      playNext: true,
      isGuestPriorityJump: true,
    });
    expect(jumpA1.queueItem.isPriorityJump).toBe(true);
    expect(jumpA1.queueItem.requestedDeviceId).toBe('dev_ton');

    // 2. Guest A tries to jump a 2nd song while 1st is queued -> BLOCKED!
    const quotaWhileQueued = await checkGuestPriorityJumpQuota('FAIR01', {
      requestedDeviceId: 'dev_ton',
      requestedBy: 'ต้น',
    });
    expect(quotaWhileQueued.allowed).toBe(false);
    if (!quotaWhileQueued.allowed) {
      expect(quotaWhileQueued.blockingStatus).toBe('queued');
    }

    // 3. Guest B (different person/device) can still jump 1 song!
    const jumpB1 = await addSongToQueue('FAIR01', {
      sourceInput: 'https://youtu.be/44444444444',
      title: 'Guest B Jumped Song',
      requestedBy: 'มายด์',
      requestedDeviceId: 'dev_mind',
      playNext: true,
      isGuestPriorityJump: true,
    });
    expect(jumpB1.queueItem.isPriorityJump).toBe(true);

    // 4. Host jumps unlimited songs (even on behalf of ต้น!) without consuming guest quota
    const hostJumpForTon = await addSongToQueue('FAIR01', {
      sourceInput: 'https://youtu.be/55555555555',
      title: 'Host Jump For Friend',
      requestedBy: 'บอม',
      requestedDeviceId: 'dev_bom',
      playNext: true,
      isGuestPriorityJump: false,
    });
    expect(hostJumpForTon.queueItem.isPriorityJump).toBe(false);
    const bomQuota = await checkGuestPriorityJumpQuota('FAIR01', {
      requestedDeviceId: 'dev_bom',
      requestedBy: 'บอม',
    });
    expect(bomQuota.allowed).toBe(true);

    // 5. Guest A's jumped song starts playing -> STILL blocked until it finishes!
    await mutateQueueItem('FAIR01', 'set_playing', jumpA1.queueItem.id);
    const quotaWhilePlaying = await checkGuestPriorityJumpQuota('FAIR01', {
      requestedDeviceId: 'dev_ton',
      requestedBy: 'ต้น',
    });
    expect(quotaWhilePlaying.allowed).toBe(false);
    if (!quotaWhilePlaying.allowed) {
      expect(quotaWhilePlaying.blockingStatus).toBe('playing');
    }

    // 6. Guest A's jumped song finishes (`skip` -> `played`) -> UNLOCKED immediately!
    await mutateQueueItem('FAIR01', 'skip');
    const quotaAfterFinished = await checkGuestPriorityJumpQuota('FAIR01', {
      requestedDeviceId: 'dev_ton',
      requestedBy: 'ต้น',
    });
    expect(quotaAfterFinished.allowed).toBe(true);
  });

  it('does not burn 1-jump fairness quota when playNext is used on an empty waiting queue', async () => {
    await createRoom('Empty Queue Room', 'FAIR02');

    const playing = await addSongToQueue('FAIR02', {
      sourceInput: 'https://youtu.be/66666666666',
      title: 'Currently Playing Song',
      requestedBy: 'Host',
    });
    await mutateQueueItem('FAIR02', 'set_playing', playing.queueItem.id);

    // Waiting queue is currently empty -> playNext must NOT consume the guest's jump quota
    const firstWaiting = await addSongToQueue('FAIR02', {
      sourceInput: 'https://youtu.be/77777777777',
      title: 'Guest First Waiting Song',
      requestedBy: 'ฟ้า',
      requestedDeviceId: 'dev_fah',
      playNext: true,
      isGuestPriorityJump: true,
    });
    expect(firstWaiting.queueItem.isPriorityJump).toBe(false);

    const quota = await checkGuestPriorityJumpQuota('FAIR02', {
      requestedDeviceId: 'dev_fah',
      requestedBy: 'ฟ้า',
    });
    expect(quota.allowed).toBe(true);
  });
});

describe('PlaybackClockStore and lyric-line-wrap cache', () => {
  it('gates subscribeSecond to whole-second transitions while delivering frame updates immediately', () => {
    const store = createPlaybackClockStore();
    const frameTimes: number[] = [];
    const secondTicks: number[] = [];

    const unsubFrame = store.subscribeFrame((t) => frameTimes.push(t));
    const unsubSec = store.subscribeSecond((whole) => secondTicks.push(whole));

    store.setExternalClock(1.1, 180, true);
    store.setExternalClock(1.4, 180, true);
    store.setExternalClock(1.9, 180, true);
    store.setExternalClock(2.05, 180, true);
    store.setTime(5.7);

    expect(frameTimes).toEqual([1.1, 1.4, 1.9, 2.05, 5.7]);
    expect(secondTicks).toEqual([1, 2, 5]);
    expect(store.getSnapshot().currentTimeSec).toBe(5.7);

    unsubFrame();
    unsubSec();
    store.dispose();
  });

  it('memoizes repeated splitBalancedLyricLines calls via bounded LRU cache', () => {
    const line = 'ถ้าเธอรักฉันจริงก็อย่าปล่อยให้ฉันต้องรอเก้ออยู่คนเดียวตรงนี้';
    const first = splitBalancedLyricLines(line, 30);
    const second = splitBalancedLyricLines(line, 30);
    expect(second).toBe(first);
    expect(second).toHaveLength(2);
  });
});

describe('auto-play first song when room is idle', () => {
  beforeEach(() => {
    resetDevStateForTests();
  });

  it('starts the first added song immediately as playing, queues the second, and restarts as playing once room becomes idle again', async () => {
    await createRoom('AutoStart Room', 'AUTO01');

    // 1. Fresh empty room -> first song starts playing immediately and still gets Lane 1 urgent processing
    const first = await addSongToQueue('AUTO01', {
      sourceInput: 'https://youtu.be/aaaaaaaaaaa',
      title: 'First Song - Artist One',
      requestedBy: 'Host',
    });
    expect(first.queueItem.status).toBe('playing');
    expect(first.enqueuedLane).toBe(1);

    let q = await getRoomQueue('AUTO01', 'host');
    expect(q.playing?.id).toBe(first.queueItem.id);
    expect(q.queued).toHaveLength(0);

    // 2. Second song while first is playing -> goes to queued[0], does not interrupt playing
    const second = await addSongToQueue('AUTO01', {
      sourceInput: 'https://youtu.be/bbbbbbbbbbb',
      title: 'Second Song - Artist Two',
      requestedBy: 'ต้น',
    });
    expect(second.queueItem.status).toBe('queued');

    q = await getRoomQueue('AUTO01', 'host');
    expect(q.playing?.id).toBe(first.queueItem.id);
    expect(q.queued).toHaveLength(1);
    expect(q.queued[0].id).toBe(second.queueItem.id);

    // 3. Skip both songs until room is completely idle -> next song starts playing immediately again
    await mutateQueueItem('AUTO01', 'skip');
    await mutateQueueItem('AUTO01', 'skip');
    q = await getRoomQueue('AUTO01', 'host');
    expect(q.playing).toBeNull();
    expect(q.queued).toHaveLength(0);

    const third = await addSongToQueue('AUTO01', {
      sourceInput: 'https://youtu.be/ccccccccccc',
      title: 'Third Song - Artist Three (คาราโอเกะ)',
      requestedBy: 'มายด์',
    });
    expect(third.queueItem.status).toBe('playing');
    q = await getRoomQueue('AUTO01', 'host');
    expect(q.playing?.id).toBe(third.queueItem.id);
    expect(q.queued).toHaveLength(0);

    // 4. Removing an already-ready song removes it from queue without enqueueing a Lane 2 GPU job
    const readyQueued = await addSongToQueue('AUTO01', {
      sourceInput: 'https://youtu.be/ddddddddddd',
      title: 'Ready Karaoke Song (คาราโอเกะ)',
      requestedBy: 'Host',
    });
    expect(readyQueued.song.status).toBe('ready');
    await mutateQueueItem('AUTO01', 'remove', readyQueued.queueItem.id);
    q = await getRoomQueue('AUTO01', 'host');
    expect(q.queued).toHaveLength(0);
    expect(getDevJobsForTests().some((j) => j.songId === readyQueued.song.id)).toBe(false);
  });
});

describe('multi-PC N-worker cluster routing (1 primary + unlimited helpers)', () => {
  const makeNode = (overrides: Partial<ResolvedWorkerNode>): ResolvedWorkerNode => ({
    workerId: 'pc-1',
    role: 'helper',
    online: true,
    explicitlyOffline: false,
    tunnelConnected: true,
    url: 'https://pc-1.trycloudflare.com',
    publicUrl: 'https://pc-1.trycloudflare.com',
    gpu: 'GTX 1060 6GB',
    vramGb: 6,
    vramProfile: '6gb',
    busyLane1: false,
    busyLane2: false,
    trainingVoiceId: null,
    convertingSongId: null,
    currentTaskLabel: null,
    lastSeenAt: '2026-12-27T12:00:00Z',
    heartbeatMs: 1_700_000_000_000,
    ...overrides,
  });

  it('routes voice operations to strongest idle RVC GPU (breaking equal-VRAM ties to primary) while load-balancing stem dispatch across 5 PCs', () => {
    const cluster: ResolvedWorkerNode[] = [
      makeNode({ workerId: 'pc-main', role: 'primary', gpu: 'RTX 3060 12GB', vramGb: 12, rvcReady: true, voiceCount: 2, busyLane1: false }),
      makeNode({ workerId: 'pc-2', role: 'helper', gpu: 'GTX 1060 6GB', vramGb: 6, rvcReady: true, voiceCount: 2, busyLane1: false }),
      makeNode({ workerId: 'pc-3', role: 'helper', gpu: 'RTX 4070 12GB', vramGb: 12, rvcReady: true, voiceCount: 2, busyLane1: false }),
      makeNode({ workerId: 'pc-4', role: 'helper', gpu: 'RTX 4090 24GB', vramGb: 24, rvcReady: true, voiceCount: 2, busyLane1: true }),
      makeNode({ workerId: 'pc-5', role: 'helper', gpu: 'RTX 3080 10GB', vramGb: 10, rvcReady: true, voiceCount: 2, online: false, url: null }),
    ];

    // Voice cloning/listing picks strongest idle RVC GPU, breaking 12GB tie in favor of primary (pc-main)
    expect(selectBestWorkerNode(cluster, 'voice')?.workerId).toBe('pc-main');
    expect(selectBestWorkerNode(cluster, 'voice_work')?.workerId).toBe('pc-main');

    // Stem dispatch picks idle strongest GPU, breaking 12GB tie in favor of helper (pc-3) to keep primary free for RVC
    const ranked = rankIdleDispatchWorkers(cluster);
    expect(ranked.map((n) => n.workerId)).toEqual(['pc-3', 'pc-main', 'pc-2']);
    expect(selectBestWorkerNode(cluster, 'dispatch')?.workerId).toBe('pc-3');

    // When ALL online PCs are busy, dispatch returns null so Supabase central queue balances them
    const allBusy = cluster.map((n) => ({ ...n, busyLane1: true }));
    expect(selectBestWorkerNode(allBusy, 'dispatch')).toBeNull();
    // Voice operations still locate the Primary PC first even when all are busy
    expect(selectBestWorkerNode(allBusy, 'voice')?.workerId).toBe('pc-main');
  });

  it('prioritizes Primary PC for RVC first even if Helper has higher VRAM, while failing over to Helper when Primary is busy or lacks RVC/Tunnel', () => {
    const idleBoth: ResolvedWorkerNode[] = [
      makeNode({
        workerId: 'home-pc-gtx1060-6gb',
        role: 'primary',
        gpu: 'NVIDIA GeForce GTX 1060 6GB',
        vramGb: 6,
        rvcReady: true,
        voiceCount: 2,
      }),
      makeNode({
        workerId: 'pc-desktop-rtx3060',
        role: 'helper',
        gpu: 'NVIDIA GeForce RTX 3060',
        vramGb: 12,
        rvcReady: true,
        voiceCount: 2,
      }),
    ];

    // Both idle & RVC ready -> Primary PC wins first for BOTH voice listing and voice work!
    expect(selectBestWorkerNode(idleBoth, 'voice')?.workerId).toBe('home-pc-gtx1060-6gb');
    expect(selectBestWorkerNode(idleBoth, 'voice_work')?.workerId).toBe('home-pc-gtx1060-6gb');

    // Primary actively converting a song -> status polling ('voice') stays locked on Primary for live progress,
    // while concurrent work ('voice_work') spills over to idle Helper!
    const primaryConverting = idleBoth.map((n) =>
      n.workerId === 'home-pc-gtx1060-6gb' ? { ...n, convertingSongId: 'song-abc' } : n
    );
    expect(selectBestWorkerNode(primaryConverting, 'voice')?.workerId).toBe('home-pc-gtx1060-6gb');
    expect(selectBestWorkerNode(primaryConverting, 'voice_work')?.workerId).toBe('pc-desktop-rtx3060');

    // Primary busy separating stems with Demucs (no voice job) -> RVC work goes immediately to idle Helper!
    const primaryDemucsBusy = idleBoth.map((n) =>
      n.workerId === 'home-pc-gtx1060-6gb' ? { ...n, busyLane1: true } : n
    );
    expect(selectBestWorkerNode(primaryDemucsBusy, 'voice_work')?.workerId).toBe('pc-desktop-rtx3060');

    // Primary Tunnel down (url: null) -> falls back cleanly to RVC-ready Helper with active Tunnel URL!
    const primaryNoTunnel = idleBoth.map((n) =>
      n.workerId === 'home-pc-gtx1060-6gb' ? { ...n, url: null, publicUrl: null, tunnelConnected: false } : n
    );
    expect(selectBestWorkerNode(primaryNoTunnel, 'voice')?.workerId).toBe('pc-desktop-rtx3060');
    expect(selectBestWorkerNode(primaryNoTunnel, 'voice_work')?.workerId).toBe('pc-desktop-rtx3060');
  });

  it('routes voice cloning to whichever online PC has rvcReady=true even if primary lacks RVC/Applio', () => {
    const cluster: ResolvedWorkerNode[] = [
      makeNode({
        workerId: 'pc-desktop-rtx3060',
        role: 'primary',
        gpu: 'NVIDIA GeForce RTX 3060',
        vramGb: 12,
        rvcReady: false,
        voiceCount: 0,
      }),
      makeNode({
        workerId: 'home-pc-gtx1060-6gb',
        role: 'helper',
        gpu: 'NVIDIA GeForce GTX 1060 6GB',
        vramGb: 6,
        rvcReady: true,
        voiceCount: 2,
      }),
    ];

    // Voice cloning MUST pick the GTX 1060 helper that actually has RVC/Applio + voices
    expect(selectBestWorkerNode(cluster, 'voice')?.workerId).toBe('home-pc-gtx1060-6gb');
    expect(selectBestWorkerNode(cluster, 'voice_work')?.workerId).toBe('home-pc-gtx1060-6gb');
    // Stem separation dispatch still picks the faster RTX 3060 12GB first
    expect(selectBestWorkerNode(cluster, 'dispatch')?.workerId).toBe('pc-desktop-rtx3060');
  });
});

describe('MV playback sync & 2-3s intro loop prevention (Tablet & PC)', () => {
  it('prevents late YouTube setExternalClock ticks from hijacking or freezing PlaybackClockStore during stem handoff', () => {
    let mockTime = 0.5;
    let mockAdvancing = true;
    const mockEngine = {
      isPlayingNow: () => true,
      isClockAdvancing: () => mockAdvancing,
      getCurrentTime: () => mockTime,
      getDurationSec: () => 240,
      getMeterLevels: () => ({
        vocals: 10,
        backing_vocals: 0,
        ai_vocals: 0,
        guitar: 10,
        drums: 10,
        others: 10,
      }),
    } as unknown as StemMixerEngine;

    const store = createPlaybackClockStore();
    store.bindEngine(mockEngine);
    expect(store.getSnapshot().currentTimeSec).toBe(0.5);
    expect(store.getSnapshot().clockAdvancing).toBe(true);

    // Simulate a late 120ms YouTube poller / onStateChange callback arriving right after syncFromEngine()
    store.setExternalClock(0.1, 240, true);

    // Engine clock advances -> getSnapshot() MUST keep advancing (NEVER frozen at 0.1s!)
    mockTime = 2.5;
    expect(store.getSnapshot().currentTimeSec).toBe(2.5);
    expect(store.getSnapshot().clockAdvancing).toBe(true);

    mockTime = 4.5;
    expect(store.getSnapshot().currentTimeSec).toBe(4.5);

    // If AudioContext gets suspended/interrupted on tablet, clockAdvancing reports false
    mockAdvancing = false;
    expect(store.getSnapshot().clockAdvancing).toBe(false);

    store.dispose();
  });

  it('never seeks YouTube back to 0:00 when AudioContext is suspended, YouTube is buffering, or keyframes snap back', () => {
    const t0 = 10_000;
    const state = createYoutubeDriftSyncState(t0);

    // 1. Suspended/interrupted AudioContext (clockAdvancing=false, target frozen at 0) while YT plays to 2.5s -> MUST NOT seek!
    expect(
      evaluateYoutubeDriftSync({
        nowMs: t0 + 5000,
        ytTime: 2.5,
        ytPlayerState: 1,
        targetSec: 0,
        durationSec: 240,
        clockAdvancing: false,
        isMobileOrTablet: true,
        inHandoffGrace: false,
        state,
      })
    ).toEqual({ action: 'noop' });

    // 2. Stalled target clock (clockAdvancing=true, but targetSec hasn't moved for >1.5s) -> MUST NOT seek!
    const stalledState = createYoutubeDriftSyncState(t0);
    evaluateYoutubeDriftSync({
      nowMs: t0 + 1000,
      ytTime: 1.0,
      ytPlayerState: 1,
      targetSec: 0.2,
      durationSec: 240,
      clockAdvancing: true,
      isMobileOrTablet: false,
      inHandoffGrace: false,
      state: stalledState,
    });
    expect(
      evaluateYoutubeDriftSync({
        nowMs: t0 + 3000,
        ytTime: 2.8,
        ytPlayerState: 1,
        targetSec: 0.2, // stuck!
        durationSec: 240,
        clockAdvancing: true,
        isMobileOrTablet: false,
        inHandoffGrace: false,
        state: stalledState,
      })
    ).toEqual({ action: 'noop' });

    // 3. YouTube buffering (state=3) or unstarted (-1) -> MUST NOT seek!
    const activeState = createYoutubeDriftSyncState(t0);
    expect(
      evaluateYoutubeDriftSync({
        nowMs: t0 + 6000,
        ytTime: 0.0,
        ytPlayerState: 3,
        targetSec: 6.0,
        durationSec: 240,
        clockAdvancing: true,
        isMobileOrTablet: true,
        inHandoffGrace: false,
        state: activeState,
      })
    ).toEqual({ action: 'noop' });

    // 4. Small HLS drift (1.1s on tablet, 0.9s on desktop) -> NO seek (avoids keyframe jitter!)
    expect(
      evaluateYoutubeDriftSync({
        nowMs: t0 + 7000,
        ytTime: 5.9,
        ytPlayerState: 1,
        targetSec: 7.0,
        durationSec: 240,
        clockAdvancing: true,
        isMobileOrTablet: true,
        inHandoffGrace: false,
        state: activeState,
      })
    ).toEqual({ action: 'noop' });

    // 5. Real large drift (ytTime=10, targetSec=15, clock advancing, past startup) -> seeks forward with +0.25s lead
    const seekDecision = evaluateYoutubeDriftSync({
      nowMs: t0 + 15000,
      ytTime: 10.0,
      ytPlayerState: 1,
      targetSec: 15.0,
      durationSec: 240,
      clockAdvancing: true,
      isMobileOrTablet: true,
      inHandoffGrace: false,
      state: activeState,
    });
    expect(seekDecision).toEqual({ action: 'seek', seekToSec: 15.25 });

    // 6. Keyframe snap-back loop breaker: if YouTube still reports ~10.3s after cooldown, back off instead of looping!
    const loopBreakerDecision = evaluateYoutubeDriftSync({
      nowMs: t0 + 21000, // >5s tablet cooldown
      ytTime: 10.3,
      ytPlayerState: 1,
      targetSec: 15.8,
      durationSec: 240,
      clockAdvancing: true,
      isMobileOrTablet: true,
      inHandoffGrace: false,
      state: activeState,
    });
    expect(loopBreakerDecision).toEqual({ action: 'noop' });
  });
});

describe('hasCompleteDriveStems (Drive-backed deduplication after local purge)', () => {
  it('returns true when all 4 stems have valid Google Drive fileIds even if localCached is false', () => {
    const driveBacked = {
      localCached: false,
      formats: {
        flac: {
          vocals: { fileId: 'fv', name: 'vocals.flac', bytes: 10, mimeType: 'audio/flac' },
          guitar: { fileId: 'fg', name: 'guitar.flac', bytes: 10, mimeType: 'audio/flac' },
          drums: { fileId: 'fd', name: 'drums.flac', bytes: 10, mimeType: 'audio/flac' },
          others: { fileId: 'fo', name: 'others.flac', bytes: 10, mimeType: 'audio/flac' },
        },
      },
    };
    expect(hasCompleteDriveStems(driveBacked, 'flac')).toBe(true);
    expect(hasCompleteDriveStems(driveBacked)).toBe(true);
    expect(hasCompleteDriveStems(driveBacked, 'opus')).toBe(false);
  });

  it('returns false when any stem is missing, empty, or marked localOnly', () => {
    expect(
      hasCompleteDriveStems(
        {
          localCached: true,
          formats: {
            flac: {
              vocals: { fileId: '', name: 'vocals.flac', bytes: 10, mimeType: 'audio/flac', localOnly: true },
              guitar: { fileId: 'fg', name: 'guitar.flac', bytes: 10, mimeType: 'audio/flac' },
              drums: { fileId: 'fd', name: 'drums.flac', bytes: 10, mimeType: 'audio/flac' },
              others: { fileId: 'fo', name: 'others.flac', bytes: 10, mimeType: 'audio/flac' },
            },
          },
        },
        'flac'
      )
    ).toBe(false);
    expect(hasCompleteDriveStems({ localCached: false })).toBe(false);
    expect(hasCompleteDriveStems(undefined)).toBe(false);
  });

  it('keeps STEM_NAMES at the 4 required stems while exposing optional backing_vocals in MIXER_CHANNELS', () => {
    expect(STEM_NAMES).toEqual(['vocals', 'guitar', 'drums', 'others']);
    expect(MIXER_CHANNELS).toContain('backing_vocals');
    expect(MIXER_CHANNELS).toContain('ai_vocals');
    const fiveStemDrive = {
      leadSplitDone: true,
      formats: {
        flac: {
          vocals: { fileId: 'fv', name: 'vocals.flac', bytes: 10, mimeType: 'audio/flac' },
          backing_vocals: { fileId: 'fb', name: 'backing_vocals.flac', bytes: 8, mimeType: 'audio/flac' },
          guitar: { fileId: 'fg', name: 'guitar.flac', bytes: 10, mimeType: 'audio/flac' },
          drums: { fileId: 'fd', name: 'drums.flac', bytes: 10, mimeType: 'audio/flac' },
          others: { fileId: 'fo', name: 'others.flac', bytes: 10, mimeType: 'audio/flac' },
        },
      },
    };
    expect(hasCompleteDriveStems(fiveStemDrive, 'flac')).toBe(true);
  });
});

describe('multi-PC exclusive background_jobs lock (prevents 2 GPUs duplicating the same song)', () => {
  beforeEach(() => {
    resetDevStateForTests();
  });

  it('never resets an active claimed job to pending/lane 2 when removed to wishlist or re-added', async () => {
    const { room } = await createRoom('LOCK01', 'Lock Test');
    const added = await addSongToQueue(room.code, {
      sourceInput: 'https://www.youtube.com/watch?v=Uq5jlgfJhoI',
      title: 'ฝนตกไหม - Three Man Down',
    });
    expect(added.enqueuedLane).toBe(1);

    // Simulate PC #1 (RTX 3060) claiming the song
    const jobs = getDevJobsForTests();
    const job = jobs.find((j) => j.songId === added.song.id)!;
    job.status = 'claimed';
    job.workerId = 'pc-desktop-9denksa-rtx3060';

    // 1. User removes song to wishlist while RTX 3060 is still processing it -> MUST NOT overwrite to pending/lane 2!
    await mutateQueueItem(room.code, 'remove', added.queueItem.id);
    const afterRemove = getDevJobsForTests().find((j) => j.songId === added.song.id)!;
    expect(afterRemove.status).toBe('claimed');
    expect(afterRemove.workerId).toBe('pc-desktop-9denksa-rtx3060');
    expect(afterRemove.lane).toBe(1);

    // 2. Another guest re-adds the same song while RTX 3060 is still processing -> MUST NOT reset to pending!
    const reAdded = await addSongToQueue(room.code, {
      sourceInput: 'https://www.youtube.com/watch?v=Uq5jlgfJhoI',
      title: 'ฝนตกไหม - Three Man Down',
    });
    expect(reAdded.enqueuedLane).toBeNull();
    const afterReAdd = getDevJobsForTests().find((j) => j.songId === added.song.id)!;
    expect(afterReAdd.status).toBe('claimed');
    expect(afterReAdd.workerId).toBe('pc-desktop-9denksa-rtx3060');
  });

  it('enqueueBackgroundJobSafe refuses to overwrite claimed jobs and handles mid-flight claim races', async () => {
    let row: { id: string; status: string; worker_id: string | null } | null = {
      id: 'job-1',
      status: 'claimed',
      worker_id: 'pc-desktop-9denksa-rtx3060',
    };
    let updateCalls = 0;

    const makeMockSb = (raceClaimBeforeUpdate: boolean) => ({
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: row, error: null }),
          }),
        }),
        update: (patch: { status: string }) => ({
          eq: () => ({
            in: (_col: string, allowed: string[]) => ({
              select: async () => {
                updateCalls++;
                if (raceClaimBeforeUpdate) {
                  // Simulate PC #2 claiming the row 1ms before our UPDATE runs
                  row = { id: 'job-1', status: 'claimed', worker_id: 'home-pc-gtx1060-6gb' };
                }
                if (row && allowed.includes(row.status)) {
                  row = { ...row, status: patch.status };
                  return { data: [{ id: row.id }], error: null };
                }
                return { data: [], error: null };
              },
            }),
          }),
        }),
      }),
    });

    // Case A: Already claimed -> must return alreadyClaimedBy and issue ZERO updates
    const resA = await enqueueBackgroundJobSafe(
      makeMockSb(false) as unknown as Parameters<typeof enqueueBackgroundJobSafe>[0],
      { songId: 's1', lane: 2, priority: 500, audioFormat: 'flac', replaceExisting: false }
    );
    expect(resA).toEqual({ enqueued: false, alreadyClaimedBy: 'pc-desktop-9denksa-rtx3060' });
    expect(updateCalls).toBe(0);

    // Case B: Initially pending, but claimed 1ms before conditional UPDATE -> 0 rows updated, reports new owner!
    row = { id: 'job-1', status: 'pending', worker_id: null };
    const resB = await enqueueBackgroundJobSafe(
      makeMockSb(true) as unknown as Parameters<typeof enqueueBackgroundJobSafe>[0],
      { songId: 's1', lane: 1, priority: 10, audioFormat: 'flac', replaceExisting: false }
    );
    expect(resB).toEqual({ enqueued: false, alreadyClaimedBy: 'home-pc-gtx1060-6gb' });
    expect(row?.status).toBe('claimed');
  });
});

describe('per-room karaoke lyrics font & size settings', () => {
  it('defaults to modern looped Thai font at 100% scale and sanitizes custom font names', () => {
    expect(DEFAULT_ROOM_SETTINGS.lyricsFont).toBe('plex_looped');
    expect(DEFAULT_ROOM_SETTINGS.lyricsCustomFont).toBe('');
    expect(DEFAULT_ROOM_SETTINGS.lyricsFontScale).toBe(1.0);

    const defFamily = resolveLyricsFontFamily(DEFAULT_ROOM_SETTINGS.lyricsFont, '');
    expect(defFamily).toContain('--font-lyric-plex-looped');

    const notoFamily = resolveLyricsFontFamily('noto_looped');
    expect(notoFamily).toContain('--font-lyric-noto-looped');

    const customFamily = resolveLyricsFontFamily('sarabun', 'TH Sarabun New"; }');
    expect(customFamily.startsWith('"TH Sarabun New",')).toBe(true);
    expect(customFamily).not.toContain(';');
    expect(customFamily).not.toContain('}');

    expect(clampLyricsFontScale(0.2)).toBe(0.75);
    expect(clampLyricsFontScale(2.5)).toBe(1.65);
    expect(clampLyricsFontScale(1.25)).toBe(1.25);
    expect(clampLyricsFontScale(undefined)).toBe(1.0);
  });
});
