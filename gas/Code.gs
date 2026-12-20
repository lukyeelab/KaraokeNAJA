/**
 * BandBox Web Karaoke — Google Drive 5TB Gateway (Google Apps Script)
 *
 * Security & Architecture:
 * - Uses ONLY `https://www.googleapis.com/auth/drive.file` scope (cannot see personal files outside this app).
 * - Never streams large audio binaries through Apps Script (bypasses the 50MB payload & 6-min execution limits).
 * - Initializes Google Drive Resumable Upload sessions so Worker/Tablet PUTs 256KiB-aligned chunks DIRECTLY to Drive.
 * - Supports `replaceExisting: true` to trash old stem files when switching audio format (FLAC / Opus / WAV).
 * - Issues short-lived `drive.file` tokens ONLY to authenticated Host API requests for direct download into IndexedDB.
 */

const ROOT_FOLDER_NAME = 'KaraokeApp-Cache';

function doGet() {
  return jsonResponse({
    ok: true,
    service: 'BandBox Karaoke Drive Gateway',
    note: 'Use POST with GAS_SHARED_SECRET.'
  });
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ ok: false, error: 'Missing JSON payload' });
    }

    const body = JSON.parse(e.postData.contents);
    const expectedSecret = PropertiesService.getScriptProperties().getProperty('GAS_SHARED_SECRET');

    if (!expectedSecret) {
      return jsonResponse({
        ok: false,
        error: 'GAS_SHARED_SECRET is not configured in Script Properties'
      });
    }

    if (!body.secret || body.secret !== expectedSecret) {
      return jsonResponse({ ok: false, error: 'Unauthorized' });
    }

    const action = String(body.action || '');
    switch (action) {
      case 'ping':
        return handlePing();
      case 'initResumableUpload':
        return handleInitResumableUpload(body);
      case 'getHostToken':
        return handleGetHostToken();
      case 'deleteFiles':
        return handleDeleteFiles(body);
      default:
        return jsonResponse({ ok: false, error: 'Unknown action: ' + action });
    }
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: err && err.message ? err.message : String(err)
    });
  }
}

function handlePing() {
  const token = ScriptApp.getOAuthToken();
  const rootFolderId = ensureFolder(ROOT_FOLDER_NAME, null, token);
  return jsonResponse({
    ok: true,
    rootFolderName: ROOT_FOLDER_NAME,
    rootFolderId: rootFolderId,
    timestamp: new Date().toISOString()
  });
}

/**
 * Initializes a Google Drive Resumable Upload Session URI.
 * Client/Worker then PUTs 256KiB-aligned chunks (e.g., 8 MiB) directly to `sessionUrl`.
 */
function handleInitResumableUpload(body) {
  const canonicalKey = sanitizeName(body.canonicalKey || 'unknown-song');
  const fileName = sanitizeName(body.fileName || 'stem.flac');
  const stemPrefix = body.stemName ? sanitizeName(body.stemName) + '.' : null;
  const mimeType = String(body.mimeType || 'audio/flac');
  const fileSize = Number(body.fileSize || 0);
  const replaceExisting = Boolean(body.replaceExisting);
  const origin = body.origin ? String(body.origin) : null;

  if (!fileSize || fileSize <= 0) {
    return jsonResponse({ ok: false, error: 'fileSize must be > 0' });
  }

  const token = ScriptApp.getOAuthToken();
  const rootFolderId = ensureFolder(ROOT_FOLDER_NAME, null, token);
  const songFolderId = ensureFolder(canonicalKey, rootFolderId, token);

  const trashedFileIds = [];
  if (replaceExisting && stemPrefix) {
    const existing = listFilesInFolder(songFolderId, token);
    for (let i = 0; i < existing.length; i++) {
      const f = existing[i];
      if (f.name === fileName || f.name.indexOf(stemPrefix) === 0) {
        if (trashDriveFile(f.id, token)) {
          trashedFileIds.push(f.id);
        }
      }
    }
  }

  const metadata = {
    name: fileName,
    mimeType: mimeType,
    parents: [songFolderId]
  };

  const headers = {
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': mimeType,
    'X-Upload-Content-Length': String(fileSize)
  };

  // Passing Origin tells Google Drive to allow browser CORS PUT requests from Vercel
  if (origin) {
    headers['Origin'] = origin;
  }

  const res = UrlFetchApp.fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,mimeType',
    {
      method: 'post',
      headers: headers,
      payload: JSON.stringify(metadata),
      muteHttpExceptions: true
    }
  );

  const code = res.getResponseCode();
  const resHeaders = res.getAllHeaders();
  const sessionUrl = resHeaders['Location'] || resHeaders['location'];

  if ((code === 200 || code === 201) && sessionUrl) {
    return jsonResponse({
      ok: true,
      sessionUrl: sessionUrl,
      folderId: songFolderId,
      trashedFileIds: trashedFileIds
    });
  }

  return jsonResponse({
    ok: false,
    status: code,
    error: res.getContentText()
  });
}

/**
 * Returns a short-lived OAuth token scoped strictly to `drive.file` for the Host Tablet
 * so the Host downloads stems directly from Google Drive API into IndexedDB.
 */
function handleGetHostToken() {
  const token = ScriptApp.getOAuthToken();
  return jsonResponse({
    ok: true,
    accessToken: token,
    scope: 'https://www.googleapis.com/auth/drive.file',
    expiresInSec: 3000
  });
}

function handleDeleteFiles(body) {
  const fileIds = Array.isArray(body.fileIds) ? body.fileIds : [];
  const token = ScriptApp.getOAuthToken();
  const deleted = [];

  for (let i = 0; i < fileIds.length; i++) {
    const id = String(fileIds[i] || '').trim();
    if (id && trashDriveFile(id, token)) {
      deleted.push(id);
    }
  }

  return jsonResponse({ ok: true, deleted: deleted });
}

function ensureFolder(folderName, parentId, token) {
  const escaped = folderName.replace(/'/g, "\\'");
  let q = "mimeType='application/vnd.google-apps.folder' and name='" + escaped + "' and trashed=false";
  if (parentId) {
    q += " and '" + parentId + "' in parents";
  }

  const searchUrl =
    'https://www.googleapis.com/drive/v3/files?q=' +
    encodeURIComponent(q) +
    '&fields=files(id,name)&pageSize=1';

  const searchRes = UrlFetchApp.fetch(searchUrl, {
    method: 'get',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  });

  if (searchRes.getResponseCode() === 200) {
    const parsed = JSON.parse(searchRes.getContentText());
    if (parsed.files && parsed.files.length > 0) {
      return parsed.files[0].id;
    }
  }

  const payload = {
    name: folderName,
    mimeType: 'application/vnd.google-apps.folder'
  };
  if (parentId) {
    payload.parents = [parentId];
  }

  const createRes = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'post',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json; charset=UTF-8'
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  if (createRes.getResponseCode() !== 200 && createRes.getResponseCode() !== 201) {
    throw new Error('Failed to create folder ' + folderName + ': ' + createRes.getContentText());
  }

  return JSON.parse(createRes.getContentText()).id;
}

function listFilesInFolder(folderId, token) {
  const q = "'" + folderId + "' in parents and trashed=false";
  const url =
    'https://www.googleapis.com/drive/v3/files?q=' +
    encodeURIComponent(q) +
    '&fields=files(id,name,mimeType)&pageSize=50';

  const res = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  });

  if (res.getResponseCode() !== 200) return [];
  const parsed = JSON.parse(res.getContentText());
  return parsed.files || [];
}

function trashDriveFile(fileId, token) {
  const url = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId);
  const res = UrlFetchApp.fetch(url, {
    method: 'patch',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json; charset=UTF-8'
    },
    payload: JSON.stringify({ trashed: true }),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  return code === 200 || code === 204;
}

function sanitizeName(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}
