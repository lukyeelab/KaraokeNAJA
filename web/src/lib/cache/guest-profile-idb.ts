const DB_NAME = 'bandbox_guest_profile_v1';
const DB_VERSION = 1;
const STORE_NAME = 'profile';
const PROFILE_KEY = 'current';

export interface GuestProfile {
  name: string;
  deviceId: string;
  updatedAt: number;
}

function createDeviceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `dev_${crypto.randomUUID()}`;
  }
  return `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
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
    const raw = await new Promise<Partial<GuestProfile> | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(PROFILE_KEY);
      req.onsuccess = () => resolve((req.result as Partial<GuestProfile> | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
    if (!raw || !raw.name) return null;
    if (!raw.deviceId) {
      return await saveGuestProfile(raw.name, createDeviceId());
    }
    return {
      name: raw.name,
      deviceId: raw.deviceId,
      updatedAt: raw.updatedAt ?? Date.now(),
    };
  } catch {
    return null;
  }
}

export async function saveGuestProfile(
  name: string,
  existingDeviceId?: string | null
): Promise<GuestProfile> {
  const clean = name.trim().slice(0, 32);
  let deviceId = (existingDeviceId || '').trim();
  if (!deviceId) {
    try {
      const db = await openGuestDb();
      const prev = await new Promise<Partial<GuestProfile> | null>((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(PROFILE_KEY);
        req.onsuccess = () => resolve((req.result as Partial<GuestProfile> | undefined) ?? null);
        req.onerror = () => resolve(null);
      });
      deviceId = prev?.deviceId || createDeviceId();
    } catch {
      deviceId = createDeviceId();
    }
  }
  const profile: GuestProfile = { name: clean, deviceId, updatedAt: Date.now() };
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
