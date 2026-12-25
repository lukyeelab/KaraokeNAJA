let cachedGasToken: { token: string; expiresAt: number } | null = null;

export async function getServerDriveAccessToken(): Promise<string | null> {
  if (cachedGasToken && Date.now() < cachedGasToken.expiresAt) {
    return cachedGasToken.token;
  }
  const gasUrl = process.env.GAS_WEBAPP_URL;
  const gasSecret = process.env.GAS_SHARED_SECRET;
  if (!gasUrl || !gasSecret) return null;

  try {
    const res = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: gasSecret, action: 'getHostToken' }),
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;

    const data = (await res.json()) as {
      ok?: boolean;
      accessToken?: string;
      expiresInSec?: number;
    };
    if (!data.ok || !data.accessToken) return null;

    const ttlSec = Math.max(60, Math.min(2400, (data.expiresInSec ?? 3000) - 300));
    cachedGasToken = {
      token: data.accessToken,
      expiresAt: Date.now() + ttlSec * 1000,
    };
    return data.accessToken;
  } catch {
    return null;
  }
}

export async function trashDriveFiles(fileIds: string[]): Promise<string[]> {
  const uniqueIds = Array.from(new Set(fileIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return [];

  const gasUrl = process.env.GAS_WEBAPP_URL;
  const gasSecret = process.env.GAS_SHARED_SECRET;
  if (!gasUrl || !gasSecret) return [];

  try {
    const res = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: gasSecret,
        action: 'deleteFiles',
        fileIds: uniqueIds,
      }),
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { ok?: boolean; deleted?: string[] };
    return data.ok && Array.isArray(data.deleted) ? data.deleted : [];
  } catch {
    return [];
  }
}
