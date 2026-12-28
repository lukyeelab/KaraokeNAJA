import type { AudioFormat, StemName, SyncedLine } from '../types';

const DB_NAME = 'bandbox_karaoke_cache_v1';
const DB_VERSION = 3;
const STORE_NAME = 'songs';
const META_STORE_NAME = 'songs_meta';
const VOICE_COVERS_STORE_NAME = 'voice_covers';
const VOICE_COVERS_MAX_BYTES = 400 * 1024 * 1024;

export interface CachedVoiceCoverEntry {
  key: string;
  canonicalKey: string;
  coverId: string;
  audioFormat: AudioFormat;
  blob: Blob;
  bytes: number;
  cachedAt: number;
  lastAccessedAt: number;
}

export interface CachedSongEntry {
  canonicalKey: string;
  title: string;
  artist: string;
  audioFormat: AudioFormat;
  durationSec: number;
  stems: Record<StemName, Blob> & { backing_vocals?: Blob };
  lyricsSynced: SyncedLine[];
  lyricsUpdatedAt?: string;
  totalBytes: number;
  cachedAt: number;
  lastAccessedAt: number;
}

export interface CachedSongMeta {
  key: string;
  songId: string;
  versionId: string;
  title: string;
  artist: string;
  audioFormat: AudioFormat;
  totalBytes: number;
  cachedAt: number;
  lastAccessedAt: number;
  stemNames: StemName[];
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

let cachedDbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (cachedDbPromise) {
    return cachedDbPromise;
  }

  cachedDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      cachedDbPromise = null;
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
      if (!db.objectStoreNames.contains(META_STORE_NAME)) {
        const metaStore = db.createObjectStore(META_STORE_NAME, { keyPath: 'key' });
        metaStore.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(VOICE_COVERS_STORE_NAME)) {
        const coverStore = db.createObjectStore(VOICE_COVERS_STORE_NAME, { keyPath: 'key' });
        coverStore.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        cachedDbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        cachedDbPromise = null;
      };
      resolve(db);
    };

    req.onerror = () => {
      cachedDbPromise = null;
      reject(req.error);
    };

    req.onblocked = () => {
      cachedDbPromise = null;
    };
  });

  return cachedDbPromise;
}

function toMetaRecord(entry: CachedSongEntry): CachedSongMeta {
  const stemNames = entry.stems ? (Object.keys(entry.stems) as StemName[]) : [];
  return {
    key: entry.canonicalKey,
    songId: entry.canonicalKey,
    versionId: entry.audioFormat,
    title: entry.title,
    artist: entry.artist,
    audioFormat: entry.audioFormat,
    totalBytes: entry.totalBytes || 0,
    cachedAt: entry.cachedAt || Date.now(),
    lastAccessedAt: entry.lastAccessedAt || Date.now(),
    stemNames,
  };
}

export class KaraokeIndexedDbCache {
  private metaBackfillDone = false;
  private metaBackfillPromise: Promise<void> | null = null;

  async get(canonicalKey: string): Promise<CachedSongEntry | null> {
    try {
      const db = await openDb();
      const entry = await new Promise<CachedSongEntry | null>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(canonicalKey);
        req.onsuccess = () => resolve((req.result as CachedSongEntry | undefined) ?? null);
        req.onerror = () => reject(req.error);
      });

      if (entry) {
        // Touch lastAccessedAt asynchronously on lightweight songs_meta only (never re-writes Blobs)
        void this.touchMetaLastAccessed(db, entry);
      }
      return entry;
    } catch {
      return null;
    }
  }

  async has(canonicalKey: string, expectedFormat?: AudioFormat): Promise<boolean> {
    try {
      const db = await openDb();
      await this.ensureMetaBackfilled(db);
      const meta = await new Promise<CachedSongMeta | undefined>((resolve, reject) => {
        const tx = db.transaction(META_STORE_NAME, 'readonly');
        const req = tx.objectStore(META_STORE_NAME).get(canonicalKey);
        req.onsuccess = () => resolve(req.result as CachedSongMeta | undefined);
        req.onerror = () => reject(req.error);
      });
      if (!meta) return false;
      if (expectedFormat && meta.audioFormat !== expectedFormat) return false;
      return true;
    } catch {
      return false;
    }
  }

  async listCachedKeys(): Promise<string[]> {
    try {
      const db = await openDb();
      await this.ensureMetaBackfilled(db);
      return await new Promise<string[]>((resolve, reject) => {
        const tx = db.transaction(META_STORE_NAME, 'readonly');
        const req = tx.objectStore(META_STORE_NAME).getAllKeys();
        req.onsuccess = () => resolve(((req.result as IDBValidKey[]) || []).map(String));
        req.onerror = () => reject(req.error);
      });
    } catch {
      return [];
    }
  }

  async put(
    entry: Omit<CachedSongEntry, 'totalBytes' | 'cachedAt' | 'lastAccessedAt'>,
    quotaMb = 5120
  ): Promise<void> {
    const totalBytes =
      entry.stems.vocals.size +
      entry.stems.guitar.size +
      entry.stems.drums.size +
      entry.stems.others.size +
      (entry.stems.backing_vocals?.size ?? 0);

    const now = Date.now();
    const record: CachedSongEntry = {
      ...entry,
      totalBytes,
      cachedAt: now,
      lastAccessedAt: now,
    };
    const meta = toMetaRecord(record);

    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.objectStore(META_STORE_NAME).put(meta);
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
        const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const metaStore = tx.objectStore(META_STORE_NAME);
        const req = store.get(canonicalKey);
        req.onsuccess = () => {
          const entry = req.result as CachedSongEntry | undefined;
          if (entry) {
            const now = Date.now();
            entry.lyricsSynced = lyricsSynced;
            if (lyricsUpdatedAt) entry.lyricsUpdatedAt = lyricsUpdatedAt;
            entry.lastAccessedAt = now;
            store.put(entry);
            metaStore.put(toMetaRecord(entry));
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // ignore IndexedDB update failures
    }
  }

  async updateStems(
    canonicalKey: string,
    patch: Partial<Record<StemName | 'backing_vocals', Blob>>
  ): Promise<void> {
    try {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const metaStore = tx.objectStore(META_STORE_NAME);
        const req = store.get(canonicalKey);
        req.onsuccess = () => {
          const entry = req.result as CachedSongEntry | undefined;
          if (entry && entry.stems) {
            entry.stems = { ...entry.stems, ...patch };
            entry.totalBytes =
              entry.stems.vocals.size +
              entry.stems.guitar.size +
              entry.stems.drums.size +
              entry.stems.others.size +
              (entry.stems.backing_vocals?.size ?? 0);
            entry.lastAccessedAt = Date.now();
            store.put(entry);
            metaStore.put(toMetaRecord(entry));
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
        const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
        tx.objectStore(STORE_NAME).delete(canonicalKey);
        tx.objectStore(META_STORE_NAME).delete(canonicalKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // ignore
    }
  }

  async clear(): Promise<void> {
    return this.clearAll();
  }

  async clearAll(): Promise<void> {
    try {
      const db = await openDb();
      const stores = db.objectStoreNames.contains(VOICE_COVERS_STORE_NAME)
        ? [STORE_NAME, META_STORE_NAME, VOICE_COVERS_STORE_NAME]
        : [STORE_NAME, META_STORE_NAME];
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(stores, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.objectStore(META_STORE_NAME).clear();
        if (db.objectStoreNames.contains(VOICE_COVERS_STORE_NAME)) {
          tx.objectStore(VOICE_COVERS_STORE_NAME).clear();
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      this.metaBackfillDone = true;
    } catch {
      // ignore
    }
  }

  async getVoiceCover(
    canonicalKey: string,
    coverId: string,
    expectedFormat?: AudioFormat
  ): Promise<Blob | null> {
    try {
      const db = await openDb();
      if (!db.objectStoreNames.contains(VOICE_COVERS_STORE_NAME)) return null;
      const key = `${canonicalKey}::${coverId}`;
      const entry = await new Promise<CachedVoiceCoverEntry | null>((resolve, reject) => {
        const tx = db.transaction(VOICE_COVERS_STORE_NAME, 'readonly');
        const req = tx.objectStore(VOICE_COVERS_STORE_NAME).get(key);
        req.onsuccess = () => resolve((req.result as CachedVoiceCoverEntry | undefined) ?? null);
        req.onerror = () => reject(req.error);
      });
      if (!entry || !entry.blob) return null;
      if (expectedFormat && entry.audioFormat !== expectedFormat) return null;
      return entry.blob;
    } catch {
      return null;
    }
  }

  async putVoiceCover(
    canonicalKey: string,
    coverId: string,
    blob: Blob,
    audioFormat: AudioFormat,
    maxCovers = 15
  ): Promise<void> {
    try {
      const db = await openDb();
      if (!db.objectStoreNames.contains(VOICE_COVERS_STORE_NAME)) return;
      const key = `${canonicalKey}::${coverId}`;
      const now = Date.now();
      const record: CachedVoiceCoverEntry = {
        key,
        canonicalKey,
        coverId,
        audioFormat,
        blob,
        bytes: blob.size,
        cachedAt: now,
        lastAccessedAt: now,
      };
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(VOICE_COVERS_STORE_NAME, 'readwrite');
        tx.objectStore(VOICE_COVERS_STORE_NAME).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      // Evict oldest covers by lastAccessedAt via cursor (avoid getAll() Blob bloat)
      const metaList: Array<{ key: string; bytes: number; lastAccessedAt: number }> = [];
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(VOICE_COVERS_STORE_NAME, 'readonly');
        const cursorReq = tx.objectStore(VOICE_COVERS_STORE_NAME).openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          const val = cursor.value as CachedVoiceCoverEntry | undefined;
          if (val?.key) {
            metaList.push({
              key: val.key,
              bytes: val.bytes || 0,
              lastAccessedAt: val.lastAccessedAt || 0,
            });
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      let totalBytes = metaList.reduce((sum, item) => sum + item.bytes, 0);
      let count = metaList.length;
      if (count <= maxCovers && totalBytes <= VOICE_COVERS_MAX_BYTES) return;

      const lru = metaList
        .filter((item) => item.key !== key)
        .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
      const toDelete: string[] = [];
      for (const item of lru) {
        if (count <= maxCovers && totalBytes <= VOICE_COVERS_MAX_BYTES) break;
        toDelete.push(item.key);
        count -= 1;
        totalBytes -= item.bytes;
      }

      if (toDelete.length > 0) {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(VOICE_COVERS_STORE_NAME, 'readwrite');
          const store = tx.objectStore(VOICE_COVERS_STORE_NAME);
          for (const k of toDelete) store.delete(k);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      }
    } catch {
      // ignore IndexedDB quota or private-mode errors
    }
  }

  async deleteVoiceCover(canonicalKey: string, coverId: string): Promise<void> {
    try {
      const db = await openDb();
      if (!db.objectStoreNames.contains(VOICE_COVERS_STORE_NAME)) return;
      const key = `${canonicalKey}::${coverId}`;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(VOICE_COVERS_STORE_NAME, 'readwrite');
        tx.objectStore(VOICE_COVERS_STORE_NAME).delete(key);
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
      await this.ensureMetaBackfilled(db);
      const all = await new Promise<CachedSongMeta[]>((resolve, reject) => {
        const tx = db.transaction(META_STORE_NAME, 'readonly');
        const req = tx.objectStore(META_STORE_NAME).getAll();
        req.onsuccess = () => resolve((req.result as CachedSongMeta[]) || []);
        req.onerror = () => reject(req.error);
      });

      all.sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
      const totalBytes = all.reduce((sum, item) => sum + (item.totalBytes || 0), 0);

      return {
        songCount: all.length,
        totalBytes,
        entries: all.map((e) => ({
          canonicalKey: e.key,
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

  private async touchMetaLastAccessed(db: IDBDatabase, entry: CachedSongEntry): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(META_STORE_NAME, 'readwrite');
        const metaStore = tx.objectStore(META_STORE_NAME);
        const req = metaStore.get(entry.canonicalKey);
        req.onsuccess = () => {
          const existing = req.result as CachedSongMeta | undefined;
          const now = Date.now();
          if (existing) {
            existing.lastAccessedAt = now;
            metaStore.put(existing);
          } else {
            metaStore.put({ ...toMetaRecord(entry), lastAccessedAt: now });
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // fire-and-forget; never block playback or decode
    }
  }

  private async ensureMetaBackfilled(db: IDBDatabase): Promise<void> {
    if (this.metaBackfillDone) return;
    if (this.metaBackfillPromise) return this.metaBackfillPromise;

    this.metaBackfillPromise = (async () => {
      try {
        const [metaCount, songsCount] = await new Promise<[number, number]>((resolve, reject) => {
          const tx = db.transaction([META_STORE_NAME, STORE_NAME], 'readonly');
          const metaReq = tx.objectStore(META_STORE_NAME).count();
          const songsReq = tx.objectStore(STORE_NAME).count();
          let mCount = 0;
          let sCount = 0;
          metaReq.onsuccess = () => {
            mCount = metaReq.result;
          };
          songsReq.onsuccess = () => {
            sCount = songsReq.result;
          };
          tx.oncomplete = () => resolve([mCount, sCount]);
          tx.onerror = () => reject(tx.error);
        });

        if (metaCount > 0 || songsCount === 0) {
          this.metaBackfillDone = true;
          return;
        }

        // Lazy v1 -> v2 backfill using a cursor over 'songs' (one record at a time, never loads all Blobs into RAM)
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
          const songsStore = tx.objectStore(STORE_NAME);
          const metaStore = tx.objectStore(META_STORE_NAME);
          const cursorReq = songsStore.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const entry = cursor.value as CachedSongEntry | undefined;
            if (entry && entry.canonicalKey) {
              metaStore.put(toMetaRecord(entry));
            }
            cursor.continue();
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });

        this.metaBackfillDone = true;
      } finally {
        this.metaBackfillPromise = null;
      }
    })();

    return this.metaBackfillPromise;
  }

  private async evictToQuota(maxBytes: number, protectKey: string): Promise<void> {
    const db = await openDb();
    await this.ensureMetaBackfilled(db);

    const all = await new Promise<CachedSongMeta[]>((resolve, reject) => {
      const tx = db.transaction(META_STORE_NAME, 'readonly');
      const req = tx.objectStore(META_STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as CachedSongMeta[]) || []);
      req.onerror = () => reject(req.error);
    });

    let total = all.reduce((sum, e) => sum + (e.totalBytes || 0), 0);
    if (total <= maxBytes) return;

    // Evict least-recently-used entries first (never evict the entry just inserted)
    const lru = all
      .filter((e) => e.key !== protectKey)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

    const toDelete: string[] = [];
    for (const item of lru) {
      if (total <= maxBytes) break;
      toDelete.push(item.key);
      total -= item.totalBytes || 0;
    }

    if (toDelete.length === 0) return;

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
      const songsStore = tx.objectStore(STORE_NAME);
      const metaStore = tx.objectStore(META_STORE_NAME);
      for (const key of toDelete) {
        songsStore.delete(key);
        metaStore.delete(key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}

export const karaokeCache = new KaraokeIndexedDbCache();
