import type { AudioFormat, DriveStemFile, StemName } from '../types';
import type { StorageAdapter, UploadInitParams } from './adapter';

/** Google Drive requires every non-final resumable chunk to be a multiple of 256 KiB. */
export const CHUNK_ALIGNMENT_BYTES = 262_144; // 256 KiB
export const DEFAULT_CHUNK_SIZE = CHUNK_ALIGNMENT_BYTES * 32; // 8 MiB

export interface ChunkByteRange {
  start: number;
  end: number; // inclusive
  size: number;
  contentRange: string;
}

/**
 * Pure deterministic chunk splitter for Google Drive Resumable Uploads.
 * Guarantees every intermediate chunk size is an exact multiple of 262,144 bytes (256 KiB).
 */
export function computeChunkRanges(
  totalBytes: number,
  requestedChunkSize = DEFAULT_CHUNK_SIZE
): ChunkByteRange[] {
  if (totalBytes <= 0) {
    throw new Error('totalBytes must be > 0');
  }

  const alignedChunk = Math.max(
    CHUNK_ALIGNMENT_BYTES,
    Math.floor(requestedChunkSize / CHUNK_ALIGNMENT_BYTES) * CHUNK_ALIGNMENT_BYTES
  );

  const ranges: ChunkByteRange[] = [];
  let start = 0;

  while (start < totalBytes) {
    let endExclusive = Math.min(start + alignedChunk, totalBytes);
    if (endExclusive < totalBytes) {
      const length = endExclusive - start;
      const alignedLength = Math.max(
        CHUNK_ALIGNMENT_BYTES,
        Math.floor(length / CHUNK_ALIGNMENT_BYTES) * CHUNK_ALIGNMENT_BYTES
      );
      endExclusive = Math.min(start + alignedLength, totalBytes);
    }

    const endInclusive = endExclusive - 1;
    ranges.push({
      start,
      end: endInclusive,
      size: endExclusive - start,
      contentRange: `bytes ${start}-${endInclusive}/${totalBytes}`,
    });
    start = endExclusive;
  }

  return ranges;
}

/**
 * Uploads a Blob directly to Google Drive using a Code.gs-minted resumable `sessionUrl`.
 * IMPORTANT: Never attach an `Authorization` header on browser PUT chunk requests!
 */
export async function uploadBlobChunkedToDrive(
  blob: Blob,
  sessionUrl: string,
  mimeType: string,
  onProgress?: (percent: number) => void,
  chunkSize = DEFAULT_CHUNK_SIZE
): Promise<DriveStemFile> {
  const ranges = computeChunkRanges(blob.size, chunkSize);

  for (const range of ranges) {
    const slice = blob.slice(range.start, range.end + 1);
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(sessionUrl, {
          method: 'PUT',
          headers: {
            'Content-Range': range.contentRange,
            'Content-Type': mimeType,
          },
          body: slice,
        });

        if (res.status === 308) {
          onProgress?.(Math.min(99, Math.round(((range.end + 1) / blob.size) * 100)));
          lastError = null;
          break;
        }

        if (res.status === 200 || res.status === 201) {
          const meta = (await res.json()) as { id: string; name?: string };
          onProgress?.(100);
          return {
            fileId: meta.id,
            name: meta.name || 'stem',
            bytes: blob.size,
            mimeType,
          };
        }

        const errText = await res.text();
        lastError = new Error(`Drive PUT failed (${res.status}): ${errText.slice(0, 200)}`);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }

      await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
    }

    if (lastError) throw lastError;
  }

  throw new Error('Chunked upload finished without Drive 200/201 confirmation');
}

export class GoogleDriveGasAdapter implements StorageAdapter {
  readonly providerName = 'google_drive_gas' as const;
  private cachedAccessToken: { token: string; expiresAt: number } | null = null;

  constructor(private readonly roomCode: string, private readonly hostToken?: string) {}

  async uploadStem(
    params: UploadInitParams,
    blob: Blob,
    onProgress?: (percent: number) => void
  ): Promise<DriveStemFile> {
    const initRes = await fetch('/api/drive/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'initResumableUpload',
        roomCode: this.roomCode,
        hostToken: this.hostToken,
        ...params,
      }),
    });

    const data = (await initRes.json()) as { ok?: boolean; sessionUrl?: string; error?: string };
    if (!initRes.ok || !data.ok || !data.sessionUrl) {
      throw new Error(data.error || 'Failed to initialize Google Drive upload session');
    }

    return uploadBlobChunkedToDrive(blob, data.sessionUrl, params.mimeType, onProgress);
  }

  async getHostAccessToken(hostToken: string): Promise<string> {
    if (this.cachedAccessToken && Date.now() < this.cachedAccessToken.expiresAt) {
      return this.cachedAccessToken.token;
    }

    const res = await fetch('/api/drive/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'getHostToken',
        roomCode: this.roomCode,
        hostToken,
      }),
    });

    const data = (await res.json()) as {
      ok?: boolean;
      accessToken?: string;
      expiresInSec?: number;
      error?: string;
    };

    if (!res.ok || !data.ok || !data.accessToken) {
      throw new Error(data.error || 'Failed to obtain Host Google Drive token');
    }

    this.cachedAccessToken = {
      token: data.accessToken,
      expiresAt: Date.now() + Math.max(60, (data.expiresInSec ?? 3000) - 120) * 1000,
    };

    return data.accessToken;
  }

  /**
   * Downloads a stem through the authenticated Next.js server-side proxy
   * (tries Home PC local cache first for instant LAN speed, then Google Drive 5TB with zero CORS issues).
   */
  async downloadStemViaProxy(
    params: {
      canonicalKey: string;
      format: AudioFormat;
      stem: StemName | 'backing_vocals';
      fileId?: string;
      voiceId?: string;
    },
    hostToken: string
  ): Promise<Blob> {
    const qs = new URLSearchParams({
      roomCode: this.roomCode,
      canonicalKey: params.canonicalKey,
      format: params.format,
      stem: params.stem,
    });
    if (params.fileId) qs.set('fileId', params.fileId);
    if (params.voiceId) qs.set('voiceId', params.voiceId);

    const res = await fetch(`/api/stems/download?${qs.toString()}`, {
      method: 'GET',
      headers: hostToken ? { 'x-host-token': hostToken } : undefined,
    });

    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error || `โหลดไฟล์เสียง ${params.stem} ไม่สำเร็จ (${res.status})`);
    }
    return res.blob();
  }

  /**
   * Direct Host download from Google Drive REST API v3 into IndexedDB.
   * Uses ONLY Authorization Bearer token (never mixes API key query param).
   */
  async downloadStem(fileId: string, hostToken: string): Promise<Blob> {
    const accessToken = await this.getHostAccessToken(hostToken);
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );

    if (!res.ok) {
      throw new Error(`Drive stem download failed (${res.status})`);
    }
    return res.blob();
  }
}
