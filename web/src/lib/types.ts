export type AudioFormat = 'flac' | 'opus' | 'wav';

export type StemName = 'vocals' | 'guitar' | 'drums' | 'others';

export type StemLevels = Record<StemName, number>; // 0..100

export type StemFlags = Record<StemName, boolean>;

export type MixerChannelName = StemName | 'backing_vocals' | 'ai_vocals';

export type MixerLevels = Record<MixerChannelName, number>; // 0..100

export type MixerFlags = Record<MixerChannelName, boolean>;

export const MIXER_CHANNELS: MixerChannelName[] = [
  'vocals',
  'backing_vocals',
  'ai_vocals',
  'guitar',
  'drums',
  'others',
];

export type QueueMode = 'stem_ai' | 'karaoke_direct';

export type SongStatus =
  | 'pending'
  | 'processing_lane1'
  | 'processing_lane2'
  | 'ready'
  | 'failed';

export type ProcessingTier = 'tablet' | 'home_pc' | 'modal' | 'direct' | 'demo' | null;

export interface SyncedWord {
  start: number;
  end: number;
  text: string;
}

export interface SyncedLine {
  start: number;
  end: number;
  text: string;
  words: SyncedWord[];
}

export interface DriveStemFile {
  fileId: string;
  name: string;
  bytes: number;
  mimeType: string;
  localOnly?: boolean;
}

export interface VoiceModelDriveBackup {
  folderId?: string;
  folderName?: string;
  folderUrl?: string;
  pthFileId?: string;
  indexFileId?: string | null;
  metaFileId?: string | null;
  syncedAt?: string;
  error?: string | null;
}

export interface VoiceModelRecord {
  id: string;
  name: string;
  status: 'ready' | 'training' | 'failed';
  source: 'imported' | 'trained';
  hasPth: boolean;
  hasIndex: boolean;
  sampleRate: number;
  epochs: number;
  datasetDurationSec: number;
  progressPct: number;
  stage: string;
  errorMessage: string | null;
  canResume?: boolean;
  autoCleanup?: boolean;
  cleanedWith?: string | null;
  driveBackup?: VoiceModelDriveBackup | null;
  createdAt: string;
  updatedAt?: string;
}

export interface VoiceCoverFile {
  coverId?: string;
  version?: number;
  voiceId: string;
  voiceName: string;
  pitchShift: number;
  indexRate?: number;
  addStudioReverb?: boolean;
  separateBackingVocals?: boolean;
  matchLoudness?: boolean;
  banterMutedCount?: number;
  createdAt?: string;
  fileId: string;
  name: string;
  bytes: number;
  mimeType: string;
  audioFormat?: AudioFormat;
  localCached?: boolean;
  localOnly?: boolean;
  fullCoverFileId?: string;
  fullCoverUrl?: string;
  fullCoverName?: string;
  fullCoverFolderUrl?: string;
}

export type LyricsAlignmentMode = 'studio' | 'concert' | 'whisper';

export interface SubtitlesDriveManifest {
  jsonFileId?: string;
  lrcFileId?: string;
  mode?: LyricsAlignmentMode;
  lineCount?: number;
  updatedAt?: string;
}

export interface VoiceWorkerStatus {
  ok: boolean;
  workerMeta?: {
    workerId?: string;
    role?: WorkerRole;
    gpu?: string;
  };
  rvc: {
    ready: boolean;
    applioInstalled: boolean;
    rmvpeReady: boolean;
    uvrCleanupReady?: boolean;
    missingPackages: string[];
    vramProfile: string;
    recommendedBatchSize: number;
  };
  voices: VoiceModelRecord[];
  active: {
    training_voice_id: string | null;
    converting_song_id: string | null;
    converting_voice_id: string | null;
    converting_stage?: string | null;
    last_error: string | null;
  };
}

export type DriveFilesMap = Partial<Record<StemName | 'backing_vocals', DriveStemFile>> & {
  formats?: Partial<Record<AudioFormat, Partial<Record<StemName | 'backing_vocals', DriveStemFile>>>>;
  voiceCovers?: Record<string, VoiceCoverFile>;
  lyricsOffsetMs?: number;
  subtitles?: SubtitlesDriveManifest;
  localCached?: boolean;
  leadSplitDone?: boolean;
  banterSpans?: Array<[number, number]>;
  driveUploadError?: string | null;
};

export interface SongRecord {
  id: string;
  canonicalKey: string;
  sourceUrl: string;
  sourceType: 'youtube' | 'upload' | 'demo';
  youtubeId: string | null;
  title: string;
  artist: string;
  durationSec: number;
  thumbnailUrl: string | null;
  isKaraokeDirect: boolean;
  audioFormat: AudioFormat;
  driveFiles: DriveFilesMap;
  lyricsSynced: SyncedLine[];
  lyricsSource: 'lrclib' | 'web_whisper' | 'captions' | 'demo' | 'none';
  status: SongStatus;
  processingTier: ProcessingTier;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SlimQueueSong {
  id: string;
  canonicalKey: string;
  youtubeId: string | null;
  title: string;
  artist: string;
  durationSec: number;
  thumbnailUrl: string | null;
  isKaraokeDirect: boolean;
  audioFormat: AudioFormat;
  status: SongStatus;
  processingTier: ProcessingTier;
  voiceCoverCount?: number;
  lyricsMode?: LyricsAlignmentMode | null;
}

export function getVoiceCoverKey(cov: VoiceCoverFile): string {
  return cov.coverId || cov.voiceId;
}

export function getVoiceCoverLabel(cov: VoiceCoverFile): string {
  const ver = cov.version ?? 1;
  const pitchTag = cov.pitchShift
    ? ` (${cov.pitchShift > 0 ? `+${cov.pitchShift}` : cov.pitchShift}st)`
    : '';
  return `${cov.voiceName} v${ver}${pitchTag}`;
}

export interface QueueItem {
  id: string;
  roomId: string;
  songId: string;
  position: number;
  requestedBy: string;
  requestedDeviceId: string | null;
  isPriorityJump?: boolean;
  mode: QueueMode;
  status: 'queued' | 'playing' | 'played' | 'removed_to_wishlist';
  createdAt: string;
  song: SongRecord | SlimQueueSong;
}

export interface BackgroundJobRecord {
  id: string;
  songId: string;
  lane: 1 | 2;
  priority: number;
  audioFormat: AudioFormat;
  replaceExisting: boolean;
  status: 'pending' | 'claimed' | 'done' | 'failed';
  workerId: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type LyricsFontId =
  | 'plex_looped'
  | 'noto_looped'
  | 'sarabun'
  | 'mali'
  | 'kanit'
  | 'plex_sans';

export interface LyricsFontOption {
  id: LyricsFontId;
  label: string;
  tag: string;
  cssFamily: string;
  sample: string;
}

export const LYRICS_FONT_OPTIONS: LyricsFontOption[] = [
  {
    id: 'plex_looped',
    label: 'IBM Plex Thai Looped',
    tag: 'มีหัวโมเดิร์น • ค่าเริ่มต้น',
    cssFamily: 'var(--font-lyric-plex-looped), var(--font-sans), sans-serif',
    sample: 'ตอนที่เราคบกันฉันรอตั้งนาน',
  },
  {
    id: 'noto_looped',
    label: 'Noto Sans Thai Looped',
    tag: 'มีหัวโมเดิร์น • ชัดอ่านง่าย',
    cssFamily: 'var(--font-lyric-noto-looped), var(--font-sans), sans-serif',
    sample: 'ตอนที่เราคบกันฉันรอตั้งนาน',
  },
  {
    id: 'sarabun',
    label: 'Sarabun (สารบรรณ)',
    tag: 'มีหัวคลาสสิก • สบายตา',
    cssFamily: 'var(--font-lyric-sarabun), var(--font-sans), sans-serif',
    sample: 'ตอนที่เราคบกันฉันรอตั้งนาน',
  },
  {
    id: 'mali',
    label: 'Mali (มะลิ)',
    tag: 'มีหัวมน • สนุกเป็นกันเอง',
    cssFamily: 'var(--font-lyric-mali), var(--font-sans), sans-serif',
    sample: 'ตอนที่เราคบกันฉันรอตั้งนาน',
  },
  {
    id: 'kanit',
    label: 'Kanit (คณิต)',
    tag: 'ไม่มีหัวโมเดิร์น • หนาเด่น',
    cssFamily: 'var(--font-lyric-kanit), var(--font-sans), sans-serif',
    sample: 'ตอนที่เราคบกันฉันรอตั้งนาน',
  },
  {
    id: 'plex_sans',
    label: 'IBM Plex Thai (เดิม)',
    tag: 'ไม่มีหัวคลีน',
    cssFamily: 'var(--font-sans), sans-serif',
    sample: 'ตอนที่เราคบกันฉันรอตั้งนาน',
  },
];

export const LYRICS_FONT_META: Record<LyricsFontId, LyricsFontOption> = Object.fromEntries(
  LYRICS_FONT_OPTIONS.map((opt) => [opt.id, opt])
) as Record<LyricsFontId, LyricsFontOption>;

export function resolveLyricsFontFamily(
  fontId?: LyricsFontId | string | null,
  customFont?: string | null
): string {
  const key = (fontId && fontId in LYRICS_FONT_META ? fontId : 'plex_looped') as LyricsFontId;
  const base = LYRICS_FONT_META[key].cssFamily;
  const cleaned = String(customFont || '')
    .replace(/["';{}<>\\]/g, '')
    .trim()
    .slice(0, 64);
  return cleaned ? `"${cleaned}", ${base}` : base;
}

export function clampLyricsFontScale(scale?: number | null): number {
  if (typeof scale !== 'number' || !Number.isFinite(scale)) return 1.0;
  return Math.round(Math.max(0.75, Math.min(1.65, scale)) * 100) / 100;
}

export interface RoomSettings {
  audioFormat: AudioFormat;
  replaceExistingFormat: boolean;
  allowGuestReorder: boolean;
  allowTabletWebGpu: boolean;
  maxGuestQueuePerUser: number;
  defaultSyncOffsetMs: number;
  indexedDbQuotaMb: number;
  lyricsFont: LyricsFontId;
  lyricsCustomFont: string;
  lyricsFontScale: number;
}

export interface RoomRecord {
  id: string;
  code: string;
  name: string;
  settings: RoomSettings;
  createdAt: string;
  updatedAt: string;
}

export type WorkerRole = 'primary' | 'helper';

export interface WorkerNodeSummary {
  workerId: string;
  role: WorkerRole;
  online: boolean;
  tunnelConnected: boolean;
  rvcReady?: boolean;
  voiceCount?: number;
  gpu?: string;
  vramGb?: number;
  vramProfile?: string;
  busyLane1: boolean;
  busyLane2: boolean;
  currentTaskLabel?: string | null;
  lastSeenAt?: string | null;
}

export interface WorkerHealthStatus {
  supabaseConfigured: boolean;
  driveConfigured: boolean;
  homePc: {
    configured: boolean;
    online: boolean;
    explicitlyOffline?: boolean;
    tunnelConnected?: boolean;
    workerId?: string;
    role?: WorkerRole;
    onlineCount?: number;
    idleCount?: number;
    workers?: WorkerNodeSummary[];
    gpu?: string;
    vramGb?: number;
    vramProfile?: string;
    busyLane1?: boolean;
    busyLane2?: boolean;
    currentTaskLabel?: string | null;
    lastSeenAt?: string | null;
  };
  modal: {
    configured: boolean;
    note: string;
  };
}

export const DEFAULT_ROOM_SETTINGS: RoomSettings = {
  audioFormat: 'flac',
  replaceExistingFormat: false,
  allowGuestReorder: false,
  allowTabletWebGpu: true,
  maxGuestQueuePerUser: 10,
  defaultSyncOffsetMs: 0,
  indexedDbQuotaMb: 5120,
  lyricsFont: 'plex_looped',
  lyricsCustomFont: '',
  lyricsFontScale: 1.0,
};

export const STEM_NAMES: StemName[] = ['vocals', 'guitar', 'drums', 'others'];

export const AUDIO_FORMAT_META: Record<
  AudioFormat,
  { label: string; badge: string; mimeType: string; ext: string; approxMbPerSong: number; summary: string }
> = {
  flac: {
    label: 'FLAC (Lossless 100%)',
    badge: 'FLAC',
    mimeType: 'audio/flac',
    ext: 'flac',
    approxMbPerSong: 80,
    summary: 'คุณภาพเสียงเต็ม 100% เท่า WAV บิตต่อบิต แต่ไฟล์เล็กกว่าครึ่ง (~80 MB/เพลง)',
  },
  opus: {
    label: 'Opus 256 kbps',
    badge: 'OPUS',
    mimeType: 'audio/ogg',
    ext: 'opus',
    approxMbPerSong: 25,
    summary: 'โหลดเข้า Tablet เร็วสุด 3–5 วิ แคชได้เยอะขึ้น 3 เท่า (~25 MB/เพลง)',
  },
  wav: {
    label: 'WAV (0% Compression)',
    badge: 'WAV',
    mimeType: 'audio/wav',
    ext: 'wav',
    approxMbPerSong: 168,
    summary: 'ไฟล์ดิบไม่บีบอัด PCM 16-bit (~168 MB/เพลง)',
  },
};
