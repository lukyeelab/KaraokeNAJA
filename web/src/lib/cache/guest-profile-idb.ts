const DB_NAME = 'bandbox_guest_profile_v1';
const DB_VERSION = 1;
const STORE_NAME = 'profile';
const PROFILE_KEY = 'current';

export interface GuestProfile {
  name: string;
  updatedAt: number;
}

function openGuestDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getGuestProfile(): Promise<GuestProfile | null> {
  try {
    const db = await openGuestDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(PROFILE_KEY);
      req.onsuccess = () => resolve((req.result as GuestProfile | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function saveGuestProfile(name: string): Promise<GuestProfile> {
  const clean = name.trim().slice(0, 32);
  const profile: GuestProfile = { name: clean, updatedAt: Date.now() };
  try {
    const db = await openGuestDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(profile, PROFILE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Fallback gracefully if private browsing blocks IndexedDB
  }
  return profile;
}

export async function clearGuestProfile(): Promise<void> {
  try {
    const db = await openGuestDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(PROFILE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}
