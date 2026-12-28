import crypto from 'node:crypto';
import {
  DEFAULT_ROOM_SETTINGS,
  type AudioFormat,
  type BackgroundJobRecord,
  type DriveFilesMap,
  type QueueItem,
  type QueueMode,
  type RoomRecord,
  type RoomSettings,
  type SlimQueueSong,
  type SongRecord,
} from '../types';
import { canonicalizeSource, detectKaraokeDirect, parseArtistTitle } from '../karaoke-detect';
import { getSupabaseServerClient } from './supabase-client';

interface LocalRoomInternal extends RoomRecord {
  hostSecretHash: string;
}

interface LocalDevState {
  rooms: Map<string, LocalRoomInternal>; // keyed by uppercase room code
  songs: Map<string, SongRecord>; // keyed by song id
  songsByCanonical: Map<string, string>; // canonicalKey -> songId
  queue: Map<string, QueueItem[]>; // keyed by roomId
  jobs: Map<string, BackgroundJobRecord>; // keyed by songId
}

const globalRef = globalThis as typeof globalThis & { __bandboxDevState?: LocalDevState };

function getDevState(): LocalDevState {
  if (!globalRef.__bandboxDevState) {
    globalRef.__bandboxDevState = {
      rooms: new Map(),
      songs: new Map(),
      songsByCanonical: new Map(),
      queue: new Map(),
      jobs: new Map(),
    };
  }
  return globalRef.__bandboxDevState;
}

export function resetDevStateForTests(): void {
  globalRef.__bandboxDevState = {
    rooms: new Map(),
    songs: new Map(),
    songsByCanonical: new Map(),
    queue: new Map(),
    jobs: new Map(),
  };
}

export interface SafeEnqueueJobParams {
  songId: string;
  lane: 1 | 2;
  priority: number;
  audioFormat: AudioFormat;
  replaceExisting: boolean;
}

export interface SafeEnqueueJobResult {
  enqueued: boolean;
  alreadyClaimedBy?: string | null;
  alreadyDone?: boolean;
  error?: string | null;
}

/**
 * Atomically enqueues or updates a `background_jobs` row WITHOUT EVER overwriting an
 * actively `'claimed'` job back to `'pending'`. Prevents 2+ GPU PCs from duplicating the
 * exact same song when a song is removed to wishlist, re-added, or dispatched concurrently.
 */
export async function enqueueBackgroundJobSafe(
  sb: NonNullable<ReturnType<typeof getSupabaseServerClient>>,
  params: SafeEnqueueJobParams
): Promise<SafeEnqueueJobResult> {
  const { songId, lane, priority, audioFormat, replaceExisting } = params;
  const { data: existing, error: selErr } = await sb
    .from('background_jobs')
    .select('id, status, worker_id')
    .eq('song_id', songId)
    .maybeSingle();

  if (selErr) {
    return { enqueued: false, error: selErr.message };
  }

  if (existing?.status === 'claimed') {
    return {
      enqueued: false,
      alreadyClaimedBy: (existing.worker_id as string | null) || 'worker',
    };
  }
  if (existing?.status === 'done' && !replaceExisting) {
    return { enqueued: false, alreadyDone: true };
  }

  if (existing) {
    const allowedStatuses = replaceExisting ? ['pending', 'failed', 'done'] : ['pending', 'failed'];
    const { data: updatedRows, error: updErr } = await sb
      .from('background_jobs')
      .update({
        lane,
        priority,
        audio_format: audioFormat,
        replace_existing: replaceExisting,
        status: 'pending',
        last_error: null,
      })
      .eq('song_id', songId)
      .in('status', allowedStatuses)
      .select('id');

    if (updErr) {
      return { enqueued: false, error: updErr.message };
    }
    if (Array.isArray(updatedRows) && updatedRows.length > 0) {
      return { enqueued: true };
    }

    // 0 rows updated -> another worker claimed or completed it concurrently; re-read owner
    const { data: latest } = await sb
      .from('background_jobs')
      .select('status, worker_id')
      .eq('song_id', songId)
      .maybeSingle();
    if (latest?.status === 'claimed') {
      return {
        enqueued: false,
        alreadyClaimedBy: (latest.worker_id as string | null) || 'worker',
      };
    }
    if (latest?.status === 'done' && !replaceExisting) {
      return { enqueued: false, alreadyDone: true };
    }
    return { enqueued: false };
  }

  // Row did not exist -> insert with ignoreDuplicates (ON CONFLICT DO NOTHING) so a concurrent claim is never overwritten
  const { data: insertedRows, error: insErr } = await sb
    .from('background_jobs')
    .upsert(
      {
        song_id: songId,
        lane,
        priority,
        audio_format: audioFormat,
        replace_existing: replaceExisting,
        status: 'pending',
        last_error: null,
      },
      { onConflict: 'song_id', ignoreDuplicates: true }
    )
    .select('id');

  if (insErr) {
    return { enqueued: false, error: insErr.message };
  }
  if (Array.isArray(insertedRows) && insertedRows.length > 0) {
    return { enqueued: true };
  }

  // Lost concurrent insert race -> inspect who owns it now
  const { data: afterRace } = await sb
    .from('background_jobs')
    .select('status, worker_id')
    .eq('song_id', songId)
    .maybeSingle();
  if (afterRace?.status === 'claimed') {
    return {
      enqueued: false,
      alreadyClaimedBy: (afterRace.worker_id as string | null) || 'worker',
    };
  }
  if (afterRace?.status === 'done' && !replaceExisting) {
    return { enqueued: false, alreadyDone: true };
  }
  return { enqueued: true };
}

function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return code;
}

const SLIM_SONG_COLUMNS =
  'id, canonical_key, source_url, source_type, title, artist, duration_sec, thumbnail_url, is_karaoke_direct, audio_format, status, processing_tier, created_at, updated_at';

const HOST_QUEUE_SONG_COLUMNS = `${SLIM_SONG_COLUMNS}, drive_files, lyrics_source, error_message`;

const REQUIRED_DRIVE_STEMS = ['vocals', 'guitar', 'drums', 'others'] as const;

function hasAllFourDriveIds(
  map?: Partial<Record<(typeof REQUIRED_DRIVE_STEMS)[number], { fileId?: string; localOnly?: boolean }>> | null
): boolean {
  if (!map || typeof map !== 'object') return false;
  return REQUIRED_DRIVE_STEMS.every((stem) => {
    const entry = map[stem];
    return Boolean(entry && !entry.localOnly && typeof entry.fileId === 'string' && entry.fileId.trim().length > 0);
  });
}

/**
 * Checks whether all 4 separated stems (`vocals`, `guitar`, `drums`, `others`) have valid
 * Google Drive `fileId`s in `songs_cache.drive_files` (independent of whether local PC cache still exists).
 */
export function hasCompleteDriveStems(
  driveFiles?: DriveFilesMap | null,
  format?: AudioFormat
): boolean {
  if (!driveFiles || typeof driveFiles !== 'object') return false;
  if (format) {
    const fmtMap = driveFiles.formats?.[format];
    if (hasAllFourDriveIds(fmtMap)) return true;
    // Fallback to top-level stem entries only when `formats` doesn't have another explicit format mismatch
    if (!driveFiles.formats || Object.keys(driveFiles.formats).length === 0) {
      return hasAllFourDriveIds(driveFiles);
    }
    return false;
  }
  if (hasAllFourDriveIds(driveFiles)) return true;
  if (driveFiles.formats) {
    return Object.values(driveFiles.formats).some((fmtMap) => hasAllFourDriveIds(fmtMap));
  }
  return false;
}

function sanitizePostgrestIlike(raw: string): string {
  return raw.replace(/[,()%*\\]/g, ' ').replace(/\s+/g, ' ').trim();
}

function toSlimSong(song: SongRecord): SlimQueueSong {
  const voiceCoverCount = song.driveFiles?.voiceCovers
    ? Object.keys(song.driveFiles.voiceCovers).length
    : 0;
  return {
    id: song.id,
    canonicalKey: song.canonicalKey,
    youtubeId: song.youtubeId,
    title: song.title,
    artist: song.artist,
    durationSec: song.durationSec,
    thumbnailUrl: song.thumbnailUrl,
    isKaraokeDirect: song.isKaraokeDirect,
    audioFormat: song.audioFormat,
    status: song.status,
    processingTier: song.processingTier,
    voiceCoverCount,
    lyricsMode: song.driveFiles?.subtitles?.mode ?? null,
  };
}

function mapSupabaseSong(row: Record<string, unknown>): SongRecord {
  const canonicalKey = String(row.canonical_key || '');
  const ytMatch = canonicalKey.startsWith('yt_') ? canonicalKey.slice(3) : null;
  return {
    id: String(row.id),
    canonicalKey,
    sourceUrl: String(row.source_url || ''),
    sourceType: (row.source_type as SongRecord['sourceType']) || 'youtube',
    youtubeId: ytMatch,
    title: String(row.title || 'Untitled'),
    artist: String(row.artist || ''),
    durationSec: Number(row.duration_sec || 0),
    thumbnailUrl: (row.thumbnail_url as string | null) ?? null,
    isKaraokeDirect: Boolean(row.is_karaoke_direct),
    audioFormat: (row.audio_format as AudioFormat) || 'flac',
    driveFiles: (row.drive_files as SongRecord['driveFiles']) || {},
    lyricsSynced: (row.lyrics_synced as SongRecord['lyricsSynced']) || [],
    lyricsSource: (row.lyrics_source as SongRecord['lyricsSource']) || 'none',
    status: (row.status as SongRecord['status']) || 'pending',
    processingTier: (row.processing_tier as SongRecord['processingTier']) ?? null,
    errorMessage: (row.error_message as string | null) ?? null,
    createdAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || new Date().toISOString()),
  };
}

export async function createRoom(name?: string, requestedCode?: string): Promise<{
  room: RoomRecord;
  hostToken: string;
}> {
  const code = (requestedCode || generateRoomCode()).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const hostToken = crypto.randomBytes(24).toString('hex');
  const hostSecretHash = hashSecret(hostToken);
  const roomName = (name || 'BandBox Karaoke Stage').trim();
  const settings: RoomSettings = { ...DEFAULT_ROOM_SETTINGS };

  const sb = getSupabaseServerClient();
  if (sb) {
    const { data, error } = await sb
      .from('rooms')
      .insert({
        code,
        name: roomName,
        host_secret_hash: hostSecretHash,
        settings,
      })
      .select('id, code, name, settings, created_at, updated_at')
      .single();

    if (error || !data) {
      throw new Error(error?.message || 'Failed to create room in Supabase');
    }

    return {
      room: {
        id: data.id,
        code: data.code,
        name: data.name,
        settings: { ...DEFAULT_ROOM_SETTINGS, ...(data.settings as Partial<RoomSettings>) },
        createdAt: data.created_at,
        updatedAt: data.updated_at,
      },
      hostToken,
    };
  }

  const state = getDevState();
  const now = new Date().toISOString();
  const existing = state.rooms.get(code);
  if (existing) {
    existing.hostSecretHash = hostSecretHash;
    return {
      room: {
        id: existing.id,
        code: existing.code,
        name: existing.name,
        settings: existing.settings,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
      },
      hostToken,
    };
  }

  const room: LocalRoomInternal = {
    id: crypto.randomUUID(),
    code,
    name: roomName,
    settings,
    hostSecretHash,
    createdAt: now,
    updatedAt: now,
  };
  state.rooms.set(code, room);
  state.queue.set(room.id, []);

  return {
    room: {
      id: room.id,
      code: room.code,
      name: room.name,
      settings: room.settings,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
    },
    hostToken,
  };
}

export async function getRoomByCode(code: string): Promise<RoomRecord | null> {
  const normalized = code.trim().toUpperCase();
  const sb = getSupabaseServerClient();
  if (sb) {
    const { data } = await sb
      .from('rooms')
      .select('id, code, name, settings, created_at, updated_at')
      .eq('code', normalized)
      .maybeSingle();

    if (!data) return null;
    return {
      id: data.id,
      code: data.code,
      name: data.name,
      settings: { ...DEFAULT_ROOM_SETTINGS, ...(data.settings as Partial<RoomSettings>) },
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    };
  }

  const room = getDevState().rooms.get(normalized);
  if (!room) return null;
  return {
    id: room.id,
    code: room.code,
    name: room.name,
    settings: room.settings,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  };
}

export async function verifyHostToken(code: string, hostToken?: string | null): Promise<boolean> {
  if (!hostToken) return false;
  const normalized = code.trim().toUpperCase();
  const expectedHash = hashSecret(hostToken);

  const sb = getSupabaseServerClient();
  if (sb) {
    const { data } = await sb
      .from('rooms')
      .select('host_secret_hash')
      .eq('code', normalized)
      .maybeSingle();
    return Boolean(data && data.host_secret_hash === expectedHash);
  }

  const room = getDevState().rooms.get(normalized);
  return Boolean(room && room.hostSecretHash === expectedHash);
}

export async function updateRoomSettings(
  code: string,
  patch: Partial<RoomSettings>
): Promise<RoomRecord> {
  const normalized = code.trim().toUpperCase();
  const room = await getRoomByCode(normalized);
  if (!room) throw new Error('Room not found');

  const merged: RoomSettings = { ...room.settings, ...patch };
  const sb = getSupabaseServerClient();
  if (sb) {
    const { data, error } = await sb
      .from('rooms')
      .update({ settings: merged })
      .eq('code', normalized)
      .select('id, code, name, settings, created_at, updated_at')
      .single();
    if (error || !data) throw new Error(error?.message || 'Failed to update settings');
    return {
      id: data.id,
      code: data.code,
      name: data.name,
      settings: merged,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    };
  }

  const devRoom = getDevState().rooms.get(normalized)!;
  devRoom.settings = merged;
  devRoom.updatedAt = new Date().toISOString();
  return {
    id: devRoom.id,
    code: devRoom.code,
    name: devRoom.name,
    settings: devRoom.settings,
    createdAt: devRoom.createdAt,
    updatedAt: devRoom.updatedAt,
  };
}

export const GUEST_PRIORITY_JUMP_TAG = '::pjump';

export function isPriorityJumpDeviceId(raw?: string | null): boolean {
  return Boolean(raw && raw.endsWith(GUEST_PRIORITY_JUMP_TAG));
}

export function stripPriorityJumpTag(raw?: string | null): string | null {
  if (!raw) return null;
  const stripped = raw.endsWith(GUEST_PRIORITY_JUMP_TAG)
    ? raw.slice(0, -GUEST_PRIORITY_JUMP_TAG.length)
    : raw;
  return stripped.trim() || null;
}

export function encodePriorityJumpDeviceId(
  deviceId?: string | null,
  requestedBy?: string | null
): string {
  const baseDev = stripPriorityJumpTag(deviceId);
  const base =
    baseDev || `name:${(requestedBy || 'guest').trim().toLowerCase().slice(0, 32) || 'guest'}`;
  return `${base}${GUEST_PRIORITY_JUMP_TAG}`;
}

export class PriorityJumpLimitError extends Error {
  readonly code = 'PRIORITY_JUMP_LIMIT' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PriorityJumpLimitError';
  }
}

export type PriorityJumpQuotaResult =
  | { allowed: true }
  | {
      allowed: false;
      blockingSongTitle: string;
      blockingStatus: 'queued' | 'playing';
      reason: string;
    };

interface PriorityJumpCheckRow {
  status: string;
  requestedBy: string | null | undefined;
  requestedDeviceId: string | null | undefined;
  songTitle: string;
}

function matchesGuestIdentity(
  rowDeviceId: string | null | undefined,
  rowRequestedBy: string | null | undefined,
  identity: { requestedDeviceId?: string | null; requestedBy?: string | null }
): boolean {
  const targetDev = stripPriorityJumpTag(identity.requestedDeviceId);
  const targetName = (identity.requestedBy || '').trim().toLowerCase();
  const rowDev = stripPriorityJumpTag(rowDeviceId);
  const rowName = String(rowRequestedBy || '').trim().toLowerCase();
  return (
    (Boolean(targetDev) && Boolean(rowDev) && rowDev === targetDev) ||
    (Boolean(targetName) && Boolean(rowName) && rowName === targetName)
  );
}

function evaluatePriorityJumpQuota(
  rows: PriorityJumpCheckRow[],
  identity: { requestedDeviceId?: string | null; requestedBy?: string | null }
): PriorityJumpQuotaResult {
  const targetDev = stripPriorityJumpTag(identity.requestedDeviceId);
  const targetName = (identity.requestedBy || '').trim().toLowerCase();
  if (!targetDev && !targetName) return { allowed: true };

  for (const row of rows) {
    if (row.status !== 'playing' && row.status !== 'queued') continue;
    if (!isPriorityJumpDeviceId(row.requestedDeviceId)) continue;
    if (matchesGuestIdentity(row.requestedDeviceId, row.requestedBy, identity)) {
      const songTitle = row.songTitle || 'เพลงก่อนหน้า';
      const st = row.status === 'playing' ? 'playing' : 'queued';
      return {
        allowed: false,
        blockingSongTitle: songTitle,
        blockingStatus: st,
        reason:
          st === 'playing'
            ? `เพลงที่คุณลัดคิว ("${songTitle}") กำลังเล่นอยู่ รอให้เล่นจบก่อนจึงจะลัดคิวเพลงใหม่ได้`
            : `คุณใช้สิทธิ์ลัดคิวครบ 1 คิวแล้ว (เพลง "${songTitle}") รอให้เพลงนี้เล่นจบก่อนจึงจะลัดคิวใหม่ได้`,
      };
    }
  }
  return { allowed: true };
}

export async function checkGuestPriorityJumpQuota(
  roomCode: string,
  identity: { requestedDeviceId?: string | null; requestedBy?: string | null },
  existingRoom?: RoomRecord
): Promise<PriorityJumpQuotaResult> {
  const room = existingRoom ?? (await getRoomByCode(roomCode));
  if (!room) return { allowed: true };

  const targetDev = stripPriorityJumpTag(identity.requestedDeviceId);
  const targetName = (identity.requestedBy || '').trim().toLowerCase();
  if (!targetDev && !targetName) return { allowed: true };

  const sb = getSupabaseServerClient();
  if (sb) {
    const { data: rows } = await sb
      .from('queue_items')
      .select('id, status, requested_by, requested_device_id, song:songs_cache(title)')
      .eq('room_id', room.id)
      .in('status', ['playing', 'queued']);

    const checkRows: PriorityJumpCheckRow[] = (rows || []).map((row) => {
      const songObj = Array.isArray(row.song) ? row.song[0] : row.song;
      return {
        status: String(row.status || ''),
        requestedBy: row.requested_by as string | null,
        requestedDeviceId: row.requested_device_id as string | null,
        songTitle: String((songObj as { title?: string } | null)?.title || 'เพลงก่อนหน้า'),
      };
    });
    return evaluatePriorityJumpQuota(checkRows, identity);
  }

  const state = getDevState();
  const list = state.queue.get(room.id) || [];
  const checkRows: PriorityJumpCheckRow[] = list.map((item) => {
    const latestSong = state.songs.get(item.songId) || item.song;
    return {
      status: item.status,
      requestedBy: item.requestedBy,
      requestedDeviceId: item.requestedDeviceId,
      songTitle: latestSong?.title || 'เพลงก่อนหน้า',
    };
  });
  return evaluatePriorityJumpQuota(checkRows, identity);
}

export interface AddSongInput {
  sourceInput: string;
  title?: string;
  artist?: string;
  durationSec?: number;
  requestedBy?: string;
  requestedDeviceId?: string;
  modeOverride?: QueueMode;
  audioFormatOverride?: AudioFormat;
  replaceExisting?: boolean;
  playNext?: boolean;
  isGuestPriorityJump?: boolean;
  existingRoom?: RoomRecord;
}

export interface AddSongResult {
  queueItem: QueueItem;
  song: SongRecord;
  deduplicatedCacheHit: boolean;
  enqueuedLane: 1 | 2 | null;
}

export async function addSongToQueue(
  roomCode: string,
  input: AddSongInput
): Promise<AddSongResult> {
  const room = input.existingRoom ?? (await getRoomByCode(roomCode));
  if (!room) throw new Error('Room not found');

  const canonical = canonicalizeSource(input.sourceInput);
  const rawTitle = input.title?.trim() || input.sourceInput.trim();
  const parsed = parseArtistTitle(rawTitle);
  const title = input.title?.trim() ? parsed.title : parsed.title || rawTitle;
  const artist = input.artist?.trim() || parsed.artist;
  const autoKaraoke = detectKaraokeDirect(rawTitle);
  const mode: QueueMode = input.modeOverride ?? (autoKaraoke ? 'karaoke_direct' : 'stem_ai');
  const desiredFormat: AudioFormat = input.audioFormatOverride ?? room.settings.audioFormat ?? 'flac';
  const replaceExisting = input.replaceExisting ?? room.settings.replaceExistingFormat;

  const sb = getSupabaseServerClient();
  if (sb) {
    // 1. Inspect current active queue first so fairness quota only triggers when actually jumping over waiting songs
    const { data: currentQueue } = await sb
      .from('queue_items')
      .select('id, position, status, requested_by, requested_device_id, song:songs_cache(title)')
      .eq('room_id', room.id)
      .in('status', ['playing', 'queued'])
      .order('position', { ascending: true });

    const activeList = currentQueue || [];
    const hasPlaying = activeList.some((q) => q.status === 'playing');
    const queuedOnly = activeList.filter((q) => q.status === 'queued');
    const autoStartNow = !hasPlaying && queuedOnly.length === 0;

    // Fairness fix: If there are NO songs currently waiting in queue, adding with playNext
    // simply places the song at queue #1 without burning the guest's 1-jump fairness quota.
    const effectiveGuestJump = Boolean(
      input.playNext && input.isGuestPriorityJump && queuedOnly.length > 0
    );

    if (effectiveGuestJump) {
      const checkRows: PriorityJumpCheckRow[] = activeList.map((row) => {
        const songObj = Array.isArray(row.song) ? row.song[0] : row.song;
        return {
          status: String(row.status || ''),
          requestedBy: row.requested_by as string | null,
          requestedDeviceId: row.requested_device_id as string | null,
          songTitle: String((songObj as { title?: string } | null)?.title || 'เพลงก่อนหน้า'),
        };
      });
      const quota = evaluatePriorityJumpQuota(checkRows, {
        requestedDeviceId: input.requestedDeviceId,
        requestedBy: input.requestedBy,
      });
      if (!quota.allowed) {
        throw new PriorityJumpLimitError(quota.reason);
      }
    }

    const storedDeviceId = effectiveGuestJump
      ? encodePriorityJumpDeviceId(input.requestedDeviceId, input.requestedBy)
      : stripPriorityJumpTag(input.requestedDeviceId);

    // 2. Deduplicate song by canonical_key
    const { data: existingRow } = await sb
      .from('songs_cache')
      .select('*')
      .eq('canonical_key', canonical.canonicalKey)
      .maybeSingle();

    let song: SongRecord;
    let deduplicatedCacheHit = false;
    let needsProcessing = false;

    if (existingRow) {
      song = mapSupabaseSong(existingRow as Record<string, unknown>);
      const hasDriveFormat =
        hasCompleteDriveStems(song.driveFiles, desiredFormat) ||
        (song.audioFormat === desiredFormat && hasCompleteDriveStems(song.driveFiles));
      const hasAnyDrive = hasCompleteDriveStems(song.driveFiles);
      const hasPlayableLocal = Boolean(
        song.driveFiles?.localCached || song.driveFiles?.vocals?.localOnly
      );
      const hasPlayableSource = hasDriveFormat || hasAnyDrive || hasPlayableLocal;
      const hasFormatAlready =
        hasDriveFormat || (song.audioFormat === desiredFormat && hasPlayableLocal);
      if (mode === 'karaoke_direct') {
        deduplicatedCacheHit = true;
      } else if (song.status === 'ready' && hasPlayableSource && hasFormatAlready) {
        deduplicatedCacheHit = true;
      } else if (song.status === 'ready' && hasPlayableSource && !replaceExisting) {
        deduplicatedCacheHit = true;
      } else {
        needsProcessing = true;
        if (replaceExisting && !hasFormatAlready) {
          const { data: updated } = await sb
            .from('songs_cache')
            .update({ audio_format: desiredFormat, status: 'pending' })
            .eq('id', song.id)
            .select('*')
            .single();
          if (updated) song = mapSupabaseSong(updated as Record<string, unknown>);
        }
      }
    } else {
      const initialStatus = mode === 'karaoke_direct' ? 'ready' : 'pending';
      const { data: created, error: songErr } = await sb
        .from('songs_cache')
        .insert({
          canonical_key: canonical.canonicalKey,
          source_url: canonical.sourceUrl,
          source_type: canonical.youtubeId ? 'youtube' : 'upload',
          title,
          artist,
          duration_sec: input.durationSec ?? 0,
          thumbnail_url: canonical.thumbnailUrl,
          is_karaoke_direct: mode === 'karaoke_direct',
          audio_format: desiredFormat,
          status: initialStatus,
          processing_tier: mode === 'karaoke_direct' ? 'direct' : null,
        })
        .select('*')
        .single();
      if (songErr || !created) {
        throw new Error(songErr?.message || 'Failed to insert song');
      }
      song = mapSupabaseSong(created as Record<string, unknown>);
      needsProcessing = mode === 'stem_ai';
    }

    // 3. Compute queue position
    let nextPos: number;
    if (input.playNext && queuedOnly.length > 0) {
      nextPos = Number(queuedOnly[0].position) - 10;
    } else {
      const maxPos = activeList.reduce((m, q) => Math.max(m, Number(q.position)), 0);
      nextPos = maxPos + 100;
    }

    const { data: insertedItem, error: qErr } = await sb
      .from('queue_items')
      .insert({
        room_id: room.id,
        song_id: song.id,
        position: nextPos,
        requested_by: (input.requestedBy || 'Guest').slice(0, 40),
        requested_device_id: storedDeviceId,
        mode,
        status: autoStartNow ? 'playing' : 'queued',
      })
      .select('*')
      .single();

    if (qErr || !insertedItem) {
      throw new Error(qErr?.message || 'Failed to enqueue song');
    }

    // 4. 2-Lane Priority Assignment: Top 5 -> Lane 1 (urgent), Position 6+ -> Lane 2 (Home PC idle only!)
    const rankInQueue = autoStartNow
      ? 1
      : input.playNext && queuedOnly.length > 0
        ? 1
        : queuedOnly.length + 1;
    let enqueuedLane: 1 | 2 | null = null;
    if (needsProcessing) {
      const targetLane: 1 | 2 = rankInQueue <= 5 ? 1 : 2;
      const jobRes = await enqueueBackgroundJobSafe(sb, {
        songId: song.id,
        lane: targetLane,
        priority: rankInQueue,
        audioFormat: desiredFormat,
        replaceExisting,
      });
      if (jobRes.enqueued) {
        enqueuedLane = targetLane;
      }
    }

    return {
      queueItem: {
        id: insertedItem.id,
        roomId: insertedItem.room_id,
        songId: insertedItem.song_id,
        position: Number(insertedItem.position),
        requestedBy: insertedItem.requested_by,
        requestedDeviceId: stripPriorityJumpTag(insertedItem.requested_device_id),
        isPriorityJump: isPriorityJumpDeviceId(insertedItem.requested_device_id),
        mode: insertedItem.mode as QueueMode,
        status: insertedItem.status,
        createdAt: insertedItem.created_at,
        song,
      },
      song,
      deduplicatedCacheHit,
      enqueuedLane,
    };
  }

  // --- Local Dev Store fallback ---
  const state = getDevState();
  const list = state.queue.get(room.id) || [];
  const active = list
    .filter((q) => q.status === 'queued' || q.status === 'playing')
    .sort((a, b) => a.position - b.position);
  const hasPlaying = active.some((q) => q.status === 'playing');
  const queuedOnly = active.filter((q) => q.status === 'queued');
  const autoStartNow = !hasPlaying && queuedOnly.length === 0;

  const effectiveGuestJump = Boolean(
    input.playNext && input.isGuestPriorityJump && queuedOnly.length > 0
  );

  if (effectiveGuestJump) {
    const checkRows: PriorityJumpCheckRow[] = active.map((item) => {
      const latestSong = state.songs.get(item.songId) || item.song;
      return {
        status: item.status,
        requestedBy: item.requestedBy,
        requestedDeviceId: item.requestedDeviceId,
        songTitle: latestSong?.title || 'เพลงก่อนหน้า',
      };
    });
    const quota = evaluatePriorityJumpQuota(checkRows, {
      requestedDeviceId: input.requestedDeviceId,
      requestedBy: input.requestedBy,
    });
    if (!quota.allowed) {
      throw new PriorityJumpLimitError(quota.reason);
    }
  }

  const storedDeviceId = effectiveGuestJump
    ? encodePriorityJumpDeviceId(input.requestedDeviceId, input.requestedBy)
    : stripPriorityJumpTag(input.requestedDeviceId);

  const now = new Date().toISOString();
  const existingSongId = state.songsByCanonical.get(canonical.canonicalKey);
  let song: SongRecord;
  let deduplicatedCacheHit = false;
  let needsProcessing = false;

  if (existingSongId && state.songs.has(existingSongId)) {
    song = state.songs.get(existingSongId)!;
    const hasFormatAlready =
      song.audioFormat === desiredFormat ||
      Boolean(song.driveFiles?.formats?.[desiredFormat]?.vocals?.fileId);
    if (mode === 'karaoke_direct') {
      deduplicatedCacheHit = true;
    } else if (song.status === 'ready' && (hasFormatAlready || !replaceExisting)) {
      deduplicatedCacheHit = true;
    } else {
      needsProcessing = true;
      if (replaceExisting && !hasFormatAlready) {
        song.audioFormat = desiredFormat;
        song.status = 'pending';
        song.updatedAt = now;
      }
    }
  } else {
    song = {
      id: crypto.randomUUID(),
      canonicalKey: canonical.canonicalKey,
      sourceUrl: canonical.sourceUrl,
      sourceType: canonical.youtubeId ? 'youtube' : 'upload',
      youtubeId: canonical.youtubeId,
      title,
      artist,
      durationSec: input.durationSec ?? 0,
      thumbnailUrl: canonical.thumbnailUrl,
      isKaraokeDirect: mode === 'karaoke_direct',
      audioFormat: desiredFormat,
      driveFiles: {},
      lyricsSynced: [],
      lyricsSource: 'none',
      status: mode === 'karaoke_direct' ? 'ready' : 'pending',
      processingTier: mode === 'karaoke_direct' ? 'direct' : null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };
    state.songs.set(song.id, song);
    state.songsByCanonical.set(song.canonicalKey, song.id);
    needsProcessing = mode === 'stem_ai';
  }

  let position: number;
  if (input.playNext && queuedOnly.length > 0) {
    position = queuedOnly[0].position - 10;
  } else {
    const maxPos = active.reduce((m, q) => Math.max(m, q.position), 0);
    position = maxPos + 100;
  }

  const queueItem: QueueItem = {
    id: crypto.randomUUID(),
    roomId: room.id,
    songId: song.id,
    position,
    requestedBy: (input.requestedBy || 'Guest').slice(0, 40),
    requestedDeviceId: storedDeviceId,
    isPriorityJump: isPriorityJumpDeviceId(storedDeviceId),
    mode,
    status: autoStartNow ? 'playing' : 'queued',
    createdAt: now,
    song,
  };
  list.push(queueItem);
  state.queue.set(room.id, list);

  const rank = autoStartNow
    ? 1
    : input.playNext && queuedOnly.length > 0
      ? 1
      : queuedOnly.length + 1;
  let enqueuedLane: 1 | 2 | null = null;
  if (needsProcessing) {
    const existingJob = state.jobs.get(song.id);
    if (existingJob?.status === 'claimed') {
      enqueuedLane = null;
    } else if (existingJob?.status === 'done' && !replaceExisting) {
      enqueuedLane = null;
    } else {
      enqueuedLane = rank <= 5 ? 1 : 2;
      state.jobs.set(song.id, {
        id: existingJob?.id || crypto.randomUUID(),
        songId: song.id,
        lane: enqueuedLane,
        priority: rank,
        audioFormat: desiredFormat,
        replaceExisting,
        status: 'pending',
        workerId: null,
        attempts: existingJob?.attempts || 0,
        lastError: null,
        createdAt: existingJob?.createdAt || now,
        updatedAt: now,
      });
    }
  }

  return {
    queueItem: {
      ...queueItem,
      requestedDeviceId: stripPriorityJumpTag(storedDeviceId),
      isPriorityJump: isPriorityJumpDeviceId(storedDeviceId),
    },
    song,
    deduplicatedCacheHit,
    enqueuedLane,
  };
}

export async function getRoomQueue(
  roomCode: string,
  role: 'host' | 'guest',
  existingRoom?: RoomRecord
): Promise<{
  room: RoomRecord;
  playing: QueueItem | null;
  queued: QueueItem[];
  wishlistCount: number;
  wishlist: QueueItem[];
}> {
  const room = existingRoom ?? (await getRoomByCode(roomCode));
  if (!room) throw new Error('Room not found');

  const sb = getSupabaseServerClient();
  if (sb) {
    const songSelect = role === 'host' ? HOST_QUEUE_SONG_COLUMNS : SLIM_SONG_COLUMNS;
    const { data: rows } = await sb
      .from('queue_items')
      .select(`*, song:songs_cache(${songSelect})`)
      .eq('room_id', room.id)
      .in('status', ['playing', 'queued', 'removed_to_wishlist'])
      .order('position', { ascending: true });

    const mapped: QueueItem[] = (rows || []).map((r) => {
      const fullSong = mapSupabaseSong(r.song as Record<string, unknown>);
      return {
        id: r.id,
        roomId: r.room_id,
        songId: r.song_id,
        position: Number(r.position),
        requestedBy: r.requested_by,
        requestedDeviceId: stripPriorityJumpTag(r.requested_device_id),
        isPriorityJump: isPriorityJumpDeviceId(r.requested_device_id),
        mode: r.mode as QueueMode,
        status: r.status,
        createdAt: r.created_at,
        song: role === 'host' ? fullSong : toSlimSong(fullSong),
      };
    });

    const playing = mapped.find((m) => m.status === 'playing') || null;
    const queued = mapped.filter((m) => m.status === 'queued');
    const wishlist = mapped.filter((m) => m.status === 'removed_to_wishlist');

    return {
      room,
      playing,
      queued,
      wishlistCount: wishlist.length,
      wishlist: role === 'host' ? wishlist.slice(0, 30) : [],
    };
  }

  const state = getDevState();
  const rawList = state.queue.get(room.id) || [];
  const enriched = rawList
    .map((item) => {
      const latestSong = state.songs.get(item.songId) || (item.song as SongRecord);
      return {
        ...item,
        requestedDeviceId: stripPriorityJumpTag(item.requestedDeviceId),
        isPriorityJump: isPriorityJumpDeviceId(item.requestedDeviceId),
        song: role === 'host' ? latestSong : toSlimSong(latestSong),
      };
    })
    .sort((a, b) => a.position - b.position);

  const playing = enriched.find((i) => i.status === 'playing') || null;
  const queued = enriched.filter((i) => i.status === 'queued');
  const wishlist = enriched.filter((i) => i.status === 'removed_to_wishlist');

  return {
    room,
    playing,
    queued,
    wishlistCount: wishlist.length,
    wishlist: role === 'host' ? wishlist.slice(0, 30) : [],
  };
}

export async function mutateQueueItem(
  roomCode: string,
  action:
    | 'play_next'
    | 'move_up'
    | 'move_down'
    | 'set_playing'
    | 'skip'
    | 'remove'
    | 'reprocess_format',
  queueItemId?: string,
  options?: {
    audioFormat?: AudioFormat;
    replaceExisting?: boolean;
    markGuestPriorityJump?: boolean;
    guestDeviceId?: string | null;
    guestRequestedBy?: string | null;
    requireGuestOwnership?: boolean;
    existingRoom?: RoomRecord;
  }
): Promise<{ ok: boolean; promotedToLane1SongId?: string | null }> {
  const room = options?.existingRoom ?? (await getRoomByCode(roomCode));
  if (!room) throw new Error('Room not found');

  const sb = getSupabaseServerClient();
  if (sb) {
    const { data: items } = await sb
      .from('queue_items')
      .select('id, song_id, position, status, mode, requested_by, requested_device_id, song:songs_cache(title, status)')
      .eq('room_id', room.id)
      .in('status', ['playing', 'queued'])
      .order('position', { ascending: true });

    const active = items || [];
    const queued = active.filter((i) => i.status === 'queued');
    const playing = active.find((i) => i.status === 'playing');

    if (action === 'skip') {
      if (playing) {
        await sb.from('queue_items').update({ status: 'played' }).eq('id', playing.id);
      }
      if (queued.length > 0) {
        await sb.from('queue_items').update({ status: 'playing' }).eq('id', queued[0].id);
      }
      return { ok: true };
    }

    const target = active.find((i) => i.id === queueItemId);
    if (!target) return { ok: false };

    if (action === 'set_playing') {
      if (playing && playing.id !== target.id) {
        await sb.from('queue_items').update({ status: 'played' }).eq('id', playing.id);
      }
      await sb.from('queue_items').update({ status: 'playing' }).eq('id', target.id);
      return { ok: true };
    }

    if (action === 'play_next' && queued.length > 0) {
      if (queued[0].id === target.id) {
        return { ok: true };
      }
      if (options?.markGuestPriorityJump) {
        if (
          options.requireGuestOwnership &&
          !matchesGuestIdentity(
            target.requested_device_id as string | null,
            target.requested_by as string | null,
            {
              requestedDeviceId: options.guestDeviceId,
              requestedBy: options.guestRequestedBy,
            }
          )
        ) {
          throw new Error('คุณสามารถลัดคิวได้เฉพาะเพลงที่คุณขอเองเท่านั้น');
        }
        const checkRows: PriorityJumpCheckRow[] = active.map((row) => {
          const songObj = Array.isArray(row.song) ? row.song[0] : row.song;
          return {
            status: String(row.status || ''),
            requestedBy: row.requested_by as string | null,
            requestedDeviceId: row.requested_device_id as string | null,
            songTitle: String((songObj as { title?: string } | null)?.title || 'เพลงก่อนหน้า'),
          };
        });
        const quota = evaluatePriorityJumpQuota(checkRows, {
          requestedDeviceId: options.guestDeviceId,
          requestedBy: options.guestRequestedBy,
        });
        if (!quota.allowed) {
          throw new PriorityJumpLimitError(quota.reason);
        }
      }
      const minPos = Number(queued[0].position);
      const patch: Record<string, unknown> = { position: minPos - 10 };
      if (options?.markGuestPriorityJump) {
        patch.requested_device_id = encodePriorityJumpDeviceId(
          options.guestDeviceId,
          options.guestRequestedBy
        );
      }
      await sb.from('queue_items').update(patch).eq('id', target.id);
      if (target.mode === 'stem_ai') {
        await sb
          .from('background_jobs')
          .update({ lane: 1, priority: 1 })
          .eq('song_id', target.song_id)
          .eq('status', 'pending');
        return { ok: true, promotedToLane1SongId: target.song_id };
      }
      return { ok: true };
    }

    if (action === 'move_up' || action === 'move_down') {
      const idx = queued.findIndex((q) => q.id === target.id);
      const swapIdx = action === 'move_up' ? idx - 1 : idx + 1;
      if (idx >= 0 && swapIdx >= 0 && swapIdx < queued.length) {
        const other = queued[swapIdx];
        await sb.from('queue_items').update({ position: other.position }).eq('id', target.id);
        await sb.from('queue_items').update({ position: target.position }).eq('id', other.id);
      }
      return { ok: true };
    }

    if (action === 'remove') {
      if (
        options?.requireGuestOwnership &&
        !matchesGuestIdentity(
          target.requested_device_id as string | null,
          target.requested_by as string | null,
          {
            requestedDeviceId: options.guestDeviceId,
            requestedBy: options.guestRequestedBy,
          }
        )
      ) {
        throw new Error('คุณสามารถลบได้เฉพาะเพลงที่คุณขอเองเท่านั้น');
      }
      // Soft-remove into Lane 2 wishlist; only enqueue Lane 2 GPU work if the song is NOT already ready!
      const { error: rmErr } = await sb
        .from('queue_items')
        .update({ status: 'removed_to_wishlist' })
        .eq('id', target.id);
      if (rmErr) {
        throw new Error(rmErr.message || 'ลบเพลงออกจากคิวไม่สำเร็จ');
      }
      const songObj = Array.isArray(target.song) ? target.song[0] : target.song;
      const songStatus = String((songObj as { status?: string } | null)?.status || '');
      const isAlreadyProcessing =
        songStatus === 'processing_lane1' || songStatus === 'processing_lane2';
      if (target.mode === 'stem_ai' && songStatus !== 'ready' && !isAlreadyProcessing) {
        await enqueueBackgroundJobSafe(sb, {
          songId: target.song_id,
          lane: 2,
          priority: 500,
          audioFormat: room.settings.audioFormat,
          replaceExisting: room.settings.replaceExistingFormat,
        });
      }
      return { ok: true };
    }

    if (action === 'reprocess_format') {
      const fmt = options?.audioFormat ?? room.settings.audioFormat;
      const replace = options?.replaceExisting ?? true;
      const jobRes = await enqueueBackgroundJobSafe(sb, {
        songId: target.song_id,
        lane: 1,
        priority: 1,
        audioFormat: fmt,
        replaceExisting: replace,
      });
      if (jobRes.alreadyClaimedBy) {
        return { ok: true, promotedToLane1SongId: null };
      }
      await sb
        .from('songs_cache')
        .update({ audio_format: fmt, status: 'pending' })
        .eq('id', target.song_id);
      return { ok: true, promotedToLane1SongId: target.song_id };
    }

    return { ok: false };
  }

  // --- Local Dev Store fallback ---
  const state = getDevState();
  const list = state.queue.get(room.id) || [];
  const active = list
    .filter((i) => i.status === 'playing' || i.status === 'queued')
    .sort((a, b) => a.position - b.position);
  const queued = active.filter((i) => i.status === 'queued');
  const playing = active.find((i) => i.status === 'playing');

  if (action === 'skip') {
    if (playing) playing.status = 'played';
    if (queued.length > 0) queued[0].status = 'playing';
    return { ok: true };
  }

  const target = active.find((i) => i.id === queueItemId);
  if (!target) return { ok: false };

  if (action === 'set_playing') {
    if (playing && playing.id !== target.id) playing.status = 'played';
    target.status = 'playing';
    return { ok: true };
  }

  if (action === 'play_next' && queued.length > 0) {
    if (queued[0].id === target.id) {
      return { ok: true };
    }
    if (options?.markGuestPriorityJump) {
      if (
        options.requireGuestOwnership &&
        !matchesGuestIdentity(target.requestedDeviceId, target.requestedBy, {
          requestedDeviceId: options.guestDeviceId,
          requestedBy: options.guestRequestedBy,
        })
      ) {
        throw new Error('คุณสามารถลัดคิวได้เฉพาะเพลงที่คุณขอเองเท่านั้น');
      }
      const checkRows: PriorityJumpCheckRow[] = active.map((item) => {
        const latestSong = state.songs.get(item.songId) || item.song;
        return {
          status: item.status,
          requestedBy: item.requestedBy,
          requestedDeviceId: item.requestedDeviceId,
          songTitle: latestSong?.title || 'เพลงก่อนหน้า',
        };
      });
      const quota = evaluatePriorityJumpQuota(checkRows, {
        requestedDeviceId: options.guestDeviceId,
        requestedBy: options.guestRequestedBy,
      });
      if (!quota.allowed) {
        throw new PriorityJumpLimitError(quota.reason);
      }
    }
    target.position = queued[0].position - 10;
    if (options?.markGuestPriorityJump) {
      target.requestedDeviceId = encodePriorityJumpDeviceId(
        options.guestDeviceId,
        options.guestRequestedBy
      );
    }
    const job = state.jobs.get(target.songId);
    if (job && job.status === 'pending') {
      job.lane = 1;
      job.priority = 1;
    }
    return { ok: true, promotedToLane1SongId: target.songId };
  }

  if (action === 'move_up' || action === 'move_down') {
    const idx = queued.findIndex((q) => q.id === target.id);
    const swapIdx = action === 'move_up' ? idx - 1 : idx + 1;
    if (idx >= 0 && swapIdx >= 0 && swapIdx < queued.length) {
      const tmp = target.position;
      target.position = queued[swapIdx].position;
      queued[swapIdx].position = tmp;
    }
    return { ok: true };
  }

  if (action === 'remove') {
    if (
      options?.requireGuestOwnership &&
      !matchesGuestIdentity(target.requestedDeviceId, target.requestedBy, {
        requestedDeviceId: options.guestDeviceId,
        requestedBy: options.guestRequestedBy,
      })
    ) {
      throw new Error('คุณสามารถลบได้เฉพาะเพลงที่คุณขอเองเท่านั้น');
    }
    // Soft-delete into Lane 2 background wishlist (never sent to Modal Cloud GPU and NEVER resets an active claimed job!)
    target.status = 'removed_to_wishlist';
    const song = state.songs.get(target.songId);
    const existingJob = state.jobs.get(target.songId);
    const isProcessing =
      song?.status === 'processing_lane1' || song?.status === 'processing_lane2';
    if (
      song &&
      target.mode === 'stem_ai' &&
      song.status !== 'ready' &&
      !isProcessing &&
      existingJob?.status !== 'claimed'
    ) {
      const now = new Date().toISOString();
      state.jobs.set(song.id, {
        id: existingJob?.id || crypto.randomUUID(),
        songId: song.id,
        lane: 2,
        priority: 500,
        audioFormat: room.settings.audioFormat,
        replaceExisting: room.settings.replaceExistingFormat,
        status: 'pending',
        workerId: null,
        attempts: existingJob?.attempts || 0,
        lastError: null,
        createdAt: existingJob?.createdAt || now,
        updatedAt: now,
      });
    }
    return { ok: true };
  }

  if (action === 'reprocess_format') {
    const existingJob = state.jobs.get(target.songId);
    if (existingJob?.status === 'claimed') {
      return { ok: true, promotedToLane1SongId: null };
    }
    const fmt = options?.audioFormat ?? room.settings.audioFormat;
    const replace = options?.replaceExisting ?? true;
    const song = state.songs.get(target.songId);
    const now = new Date().toISOString();
    if (song) {
      song.audioFormat = fmt;
      song.status = 'pending';
      song.updatedAt = now;
    }
    state.jobs.set(target.songId, {
      id: existingJob?.id || crypto.randomUUID(),
      songId: target.songId,
      lane: 1,
      priority: 1,
      audioFormat: fmt,
      replaceExisting: replace,
      status: 'pending',
      workerId: null,
      attempts: existingJob?.attempts || 0,
      lastError: null,
      createdAt: existingJob?.createdAt || now,
      updatedAt: now,
    });
    return { ok: true, promotedToLane1SongId: target.songId };
  }

  return { ok: false };
}

export async function getSongById(songId: string): Promise<SongRecord | null> {
  const sb = getSupabaseServerClient();
  if (sb) {
    const { data } = await sb
      .from('songs_cache')
      .select('*')
      .eq('id', songId)
      .maybeSingle();
    return data ? mapSupabaseSong(data as Record<string, unknown>) : null;
  }
  return getDevState().songs.get(songId) ?? null;
}

export async function searchCachedSongs(query: string): Promise<SlimQueueSong[]> {
  const q = query.trim().toLowerCase();
  const safeQ = sanitizePostgrestIlike(q);
  const sb = getSupabaseServerClient();
  if (sb) {
    let req = sb
      .from('songs_cache')
      .select(`${SLIM_SONG_COLUMNS}, drive_files`)
      .order('updated_at', { ascending: false })
      .limit(20);
    if (safeQ) {
      req = req.or(`title.ilike.%${safeQ}%,artist.ilike.%${safeQ}%`);
    }
    const { data } = await req;
    const mapped = (data || []).map((row) =>
      toSlimSong(mapSupabaseSong(row as Record<string, unknown>))
    );
    return mapped.sort((a, b) => (a.status === 'ready' ? 0 : 1) - (b.status === 'ready' ? 0 : 1));
  }

  const all = Array.from(getDevState().songs.values());
  const filtered = q
    ? all.filter(
        (s) => s.title.toLowerCase().includes(q) || s.artist.toLowerCase().includes(q)
      )
    : all;
  return filtered
    .sort((a, b) => (a.status === 'ready' ? 0 : 1) - (b.status === 'ready' ? 0 : 1))
    .slice(0, 20)
    .map(toSlimSong);
}

export async function listReadySongsLibrary(options?: {
  query?: string;
  limit?: number;
  offset?: number;
}): Promise<{ songs: SlimQueueSong[]; total: number; hasMore: boolean }> {
  const rawQuery = (options?.query || '').trim();
  const safeQ = sanitizePostgrestIlike(rawQuery);
  const limit = Math.max(1, Math.min(40, Math.floor(options?.limit ?? 12)));
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));

  const sb = getSupabaseServerClient();
  if (sb) {
    let req = sb
      .from('songs_cache')
      .select(`${SLIM_SONG_COLUMNS}, drive_files`, { count: 'exact' })
      .eq('status', 'ready')
      .order('updated_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (safeQ) {
      req = req.or(`title.ilike.%${safeQ}%,artist.ilike.%${safeQ}%`);
    }
    const { data, count } = await req;
    const songs = (data || []).map((row) =>
      toSlimSong(mapSupabaseSong(row as Record<string, unknown>))
    );
    const total = typeof count === 'number' ? count : offset + songs.length;
    return {
      songs,
      total,
      hasMore: offset + songs.length < total,
    };
  }

  const qLower = rawQuery.toLowerCase();
  const allReady = Array.from(getDevState().songs.values())
    .filter((s) => s.status === 'ready')
    .filter((s) =>
      qLower
        ? s.title.toLowerCase().includes(qLower) || s.artist.toLowerCase().includes(qLower)
        : true
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const slice = allReady.slice(offset, offset + limit).map(toSlimSong);
  return {
    songs: slice,
    total: allReady.length,
    hasMore: offset + slice.length < allReady.length,
  };
}

export async function patchSongDriveFiles(
  songId: string,
  mutator: (current: DriveFilesMap) => DriveFilesMap
): Promise<DriveFilesMap | null> {
  const sb = getSupabaseServerClient();
  if (sb) {
    const { data: row } = await sb
      .from('songs_cache')
      .select('drive_files')
      .eq('id', songId)
      .maybeSingle();
    if (!row) return null;
    const current = ((row.drive_files as DriveFilesMap | null) || {}) as DriveFilesMap;
    const next = mutator({ ...current });
    const { error } = await sb
      .from('songs_cache')
      .update({ drive_files: next })
      .eq('id', songId);
    if (error) {
      throw new Error(error.message || 'Failed to update song drive_files');
    }
    return next;
  }

  const song = getDevState().songs.get(songId);
  if (!song) return null;
  const next = mutator({ ...(song.driveFiles || {}) });
  song.driveFiles = next;
  song.updatedAt = new Date().toISOString();
  return next;
}

export async function findCachedSongsByCanonicalKeys(
  keys: string[]
): Promise<Record<string, SlimQueueSong>> {
  const unique = Array.from(new Set(keys.filter(Boolean)));
  if (unique.length === 0) return {};

  const sb = getSupabaseServerClient();
  if (sb) {
    const { data } = await sb
      .from('songs_cache')
      .select(`${SLIM_SONG_COLUMNS}, drive_files`)
      .in('canonical_key', unique);
    const out: Record<string, SlimQueueSong> = {};
    for (const row of data || []) {
      const song = toSlimSong(mapSupabaseSong(row as Record<string, unknown>));
      out[song.canonicalKey] = song;
    }
    return out;
  }

  const state = getDevState();
  const out: Record<string, SlimQueueSong> = {};
  for (const key of unique) {
    const songId = state.songsByCanonical.get(key);
    if (songId) {
      const song = state.songs.get(songId);
      if (song) out[key] = toSlimSong(song);
    }
  }
  return out;
}

export function getDevJobsForTests(): BackgroundJobRecord[] {
  return Array.from(getDevState().jobs.values());
}
