import type { AudioFormat, StemName, SyncedLine } from '../types';

const DB_NAME = 'bandbox_karaoke_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'songs';

export interface CachedSongEntry {
  canonicalKey: string;
  title: string;
  artist: string;
  audioFormat: AudioFormat;
  durationSec: number;
  stems: Record<StemName, Blob>;
  lyricsSynced: SyncedLine[];
  lyricsUpdatedAt?: string;
  totalBytes: number;
  cachedAt: number;
  lastAccessedAt: number;
}

export interface CacheStats {
  songCount: number;
  totalBytes: number;
  entries: Array<{
    canonicalKey: string;
    title: string;
    audioFormat: AudioFormat;
    totalBytes: number;
    lastAccessedAt: number;
  }>;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'canonicalKey' });
        store.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class KaraokeIndexedDbCache {
  async get(canonicalKey: string): Promise<CachedSongEntry | null> {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(canonicalKey);
        req.onsuccess = () => {
          const entry = req.result as CachedSongEntry | undefined;
          if (!entry) {
            resolve(null);
            return;
          }
          entry.lastAccessedAt = Date.now();
          store.put(entry);
          resolve(entry);
        };
        req.onerror = () => reject(req.error);
      });
    } catch {
      return null;
    }
  }

  async has(canonicalKey: string, expectedFormat?: AudioFormat): Promise<boolean> {
    const entry = await this.get(canonicalKey);
    if (!entry) return false;
    if (expectedFormat && entry.audioFormat !== expectedFormat) return false;
    return true;
  }

  async put(
    entry: Omit<CachedSongEntry, 'totalBytes' | 'cachedAt' | 'lastAccessedAt'>,
    quotaMb = 5120
  ): Promise<void> {
    const totalBytes =
      entry.stems.vocals.size +
      entry.stems.guitar.size +
      entry.stems.drums.size +
      entry.stems.others.size;

    const record: CachedSongEntry = {
      ...entry,
      totalBytes,
      cachedAt: Date.now(),
      lastAccessedAt: Date.now(),
    };

    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    await this.evictToQuota(quotaMb * 1024 * 1024, entry.canonicalKey);
  }

  async updateLyrics(
    canonicalKey: string,
    lyricsSynced: SyncedLine[],
    lyricsUpdatedAt?: string
  ): Promise<void> {
    try {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(canonicalKey);
        req.onsuccess = () => {
          const entry = req.result as CachedSongEntry | undefined;
          if (entry) {
            entry.lyricsSynced = lyricsSynced;
            if (lyricsUpdatedAt) entry.lyricsUpdatedAt = lyricsUpdatedAt;
            entry.lastAccessedAt = Date.now();
            store.put(entry);
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // ignore IndexedDB update failures
    }
  }

  async delete(canonicalKey: string): Promise<void> {
    try {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(canonicalKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // ignore
    }
  }

  async clearAll(): Promise<void> {
    try {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // ignore
    }
  }

  async getStats(): Promise<CacheStats> {
    try {
      const db = await openDb();
      const all = await new Promise<CachedSongEntry[]>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => resolve((req.result as CachedSongEntry[]) || []);
        req.onerror = () => reject(req.error);
      });

      all.sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
      const totalBytes = all.reduce((sum, item) => sum + (item.totalBytes || 0), 0);

      return {
        songCount: all.length,
        totalBytes,
        entries: all.map((e) => ({
          canonicalKey: e.canonicalKey,
          title: e.title,
          audioFormat: e.audioFormat,
          totalBytes: e.totalBytes,
          lastAccessedAt: e.lastAccessedAt,
        })),
      };
    } catch {
      return { songCount: 0, totalBytes: 0, entries: [] };
    }
  }

  private async evictToQuota(maxBytes: number, protectKey: string): Promise<void> {
    const db = await openDb();
    const all = await new Promise<CachedSongEntry[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as CachedSongEntry[]) || []);
      req.onerror = () => reject(req.error);
    });

    let total = all.reduce((sum, e) => sum + (e.totalBytes || 0), 0);
    if (total <= maxBytes) return;

    // Evict least-recently-used entries first (never evict the entry just inserted)
    const lru = all
      .filter((e) => e.canonicalKey !== protectKey)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

    const toDelete: string[] = [];
    for (const item of lru) {
      if (total <= maxBytes) break;
      toDelete.push(item.canonicalKey);
      total -= item.totalBytes || 0;
    }

    if (toDelete.length === 0) return;

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const key of toDelete) {
        store.delete(key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}

export const karaokeCache = new KaraokeIndexedDbCache();
