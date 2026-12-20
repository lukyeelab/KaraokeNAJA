/**
 * BandBox Web Karaoke — Google Drive 5TB Gateway (Google Apps Script)
 *
 * NOTE ABOUT MANIFEST JSON (`appsscript.json`):
 * The `{ "timeZone": ..., "oauthScopes": [...] }` JSON belongs in `appsscript.json`
 * (see `gas/appsscript.json` in this repo), NOT inside `Code.gs` / `รหัส.gs`.
 * However, `authorizeDriveScope()` below also references `DriveApp` so Google Apps Script
 * AUTOMATICALLY detects and requests Google Drive permission even if you only paste `Code.gs`!
 *
 * Folder Structure:
 * - Organizes 1 folder per song under `KaraokeApp-Cache/` (e.g. `ถ้าเธอรักฉันจริง - Three Man Down [yt_JBAuRoIRAs8]/`)
 *   containing all 4 tracks (`vocals.flac`, `guitar.flac`, `drums.flac`, `others.flac`) plus any additional formats
 *   (`vocals.opus`, `vocals.wav`, etc.) side-by-side WITHOUT deleting previous formats!
 * - Initializes Google Drive Resumable Upload sessions so Worker/Tablet PUTs 256KiB-aligned chunks DIRECTLY to Drive.
 * - Issues short-lived OAuth tokens ONLY to authenticated Host API requests for direct download into IndexedDB.
 */

const ROOT_FOLDER_NAME = 'KaraokeApp-Cache';
const DEFAULT_ROOT_FOLDER_ID = '1cvxiYFnUEUnOB_Un5R1xQfzjg4VR2Tlj';

/**
 * Run this once from the Apps Script editor (or run `handlePing`) to trigger the Google Drive
 * OAuth permission dialog automatically — works even if `appsscript.json` was not manually edited.
 */
function authorizeDriveScope() {
  const rootName = DriveApp.getRootFolder().getName();
  const pingResult = handlePing();
  Logger.log('Drive authorized! Root: ' + rootName + ' | Ping: ' + pingResult.getContent());
  return pingResult.getContent();
}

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

function resolveRootFolderId(token) {
  const configuredId =
    PropertiesService.getScriptProperties().getProperty('DRIVE_ROOT_FOLDER_ID') ||
    DEFAULT_ROOT_FOLDER_ID;
  if (configuredId) {
    const checkUrl =
      'https://www.googleapis.com/drive/v3/files/' +
      encodeURIComponent(configuredId) +
      '?fields=id,name,trashed&supportsAllDrives=true';
    const res = UrlFetchApp.fetch(checkUrl, {
      method: 'get',
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() === 200) {
      const info = JSON.parse(res.getContentText());
      if (!info.trashed) {
        return { id: info.id, name: info.name };
      }
    }
    throw new Error(
      'Cannot access root folder ' +
        configuredId +
        ' (HTTP ' +
        res.getResponseCode() +
        '): make sure appsscript.json uses https://www.googleapis.com/auth/drive scope.'
    );
  }
  const fallbackId = ensureFolder(ROOT_FOLDER_NAME, null, token);
  return { id: fallbackId, name: ROOT_FOLDER_NAME };
}

function handlePing() {
  const token = ScriptApp.getOAuthToken();
  const root = resolveRootFolderId(token);
  return jsonResponse({
    ok: true,
    rootFolderName: root.name,
    rootFolderId: root.id,
    timestamp: new Date().toISOString()
  });
}

/**
 * Initializes a Google Drive Resumable Upload Session URI inside the song's dedicated 1-song folder.
 * Keeps existing formats intact (only deduplicates exact same filename such as vocals.flac -> vocals.flac).
 */
function handleInitResumableUpload(body) {
  const canonicalKey = sanitizeKey(body.canonicalKey || 'unknown-song');
  const folderDisplayName = buildSongFolderName(body.songFolderLabel, canonicalKey);
  const fileName = sanitizeFileName(body.fileName || 'stem.flac');
  const mimeType = String(body.mimeType || 'audio/flac');
  const fileSize = Number(body.fileSize || 0);
  const origin = body.origin ? String(body.origin) : null;

  if (!fileSize || fileSize <= 0) {
    return jsonResponse({ ok: false, error: 'fileSize must be > 0' });
  }

  const token = ScriptApp.getOAuthToken();
  const rootFolderId = resolveRootFolderId(token).id;
  const songFolderId = ensureSongFolder(folderDisplayName, canonicalKey, rootFolderId, token);

  // Deduplicate ONLY exact same filename (never delete other formats like .flac when adding .opus!)
  const trashedFileIds = [];
  const existing = listFilesInFolder(songFolderId, token);
  for (let i = 0; i < existing.length; i++) {
    const f = existing[i];
    if (f.name === fileName && trashDriveFile(f.id, token)) {
      trashedFileIds.push(f.id);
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

  if (origin) {
    headers['Origin'] = origin;
  }

  const res = UrlFetchApp.fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size,mimeType',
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
      folderName: folderDisplayName,
      trashedFileIds: trashedFileIds
    });
  }

  return jsonResponse({
    ok: false,
    status: code,
    error: res.getContentText()
  });
}

function handleGetHostToken() {
  const token = ScriptApp.getOAuthToken();
  return jsonResponse({
    ok: true,
    accessToken: token,
    scope: 'https://www.googleapis.com/auth/drive',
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

/**
 * Guarantees strictly 1 folder per song by looking up `[canonicalKey]` suffix first,
 * even if the song's title is edited slightly later.
 */
function ensureSongFolder(folderDisplayName, canonicalKey, rootFolderId, token) {
  const keyTag = '[' + canonicalKey + ']';
  const escapedTag = keyTag.replace(/'/g, "\\'");
  const q =
    "mimeType='application/vnd.google-apps.folder' and '" +
    rootFolderId +
    "' in parents and name contains '" +
    escapedTag +
    "' and trashed=false";

  const searchUrl =
    'https://www.googleapis.com/drive/v3/files?q=' +
    encodeURIComponent(q) +
    '&fields=files(id,name)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true';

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

  return ensureFolder(folderDisplayName, rootFolderId, token);
}

function ensureFolder(folderName, parentId, token) {
  const escaped = folderName.replace(/'/g, "\\'");
  let q =
    "mimeType='application/vnd.google-apps.folder' and name='" +
    escaped +
    "' and trashed=false";
  if (parentId) {
    q += " and '" + parentId + "' in parents";
  }

  const searchUrl =
    'https://www.googleapis.com/drive/v3/files?q=' +
    encodeURIComponent(q) +
    '&fields=files(id,name)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true';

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

  const createRes = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true', {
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
    '&fields=files(id,name,mimeType)&pageSize=50&supportsAllDrives=true&includeItemsFromAllDrives=true';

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
  const url =
    'https://www.googleapis.com/drive/v3/files/' +
    encodeURIComponent(fileId) +
    '?supportsAllDrives=true';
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

function buildSongFolderName(label, canonicalKey) {
  const cleanLabel = String(label || '')
    .replace(/[\\/:*?"<>|']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (cleanLabel) {
    return cleanLabel + ' [' + canonicalKey + ']';
  }
  return '[' + canonicalKey + ']';
}

function sanitizeKey(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
}

function sanitizeFileName(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}
