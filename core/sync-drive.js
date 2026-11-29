/* NEXUS-X · Sincronización nativa offline-first con Google Drive (appDataFolder).
 * Usa Google Identity Services (GIS) solo para access_token y fetch nativo contra Drive REST v3.
 * Nunca bloquea el arranque ni sobrescribe cambios locales sin resguardar copia de conflicto. */
(function (root) {
  'use strict';

  const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
  const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
  const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
  const USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
  const DRIVE_SCOPES = 'https://www.googleapis.com/auth/drive.appdata email profile';
  const DRIVE_META_KEY = 'nexus_x_drive_sync_meta_v1';
  const MAX_SYNC_BLOB_BYTES = 2 * 1024 * 1024; // 2 MB para mantener liviano el respaldo JSON en equipos de 8 GB RAM

  function stableHash(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function docIdForPath(path) {
    const clean = String(path || '').trim();
    const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'doc';
    return `${slug}_${stableHash(clean)}`;
  }

  function scopeKeyShort(scopeId) {
    return stableHash(String(scopeId || '/'));
  }

  function manifestFileName(scopeId) {
    return `manifest_${scopeKeyShort(scopeId)}.json`;
  }

  function driveDocFileName(scopeId, docId) {
    return `doc_${scopeKeyShort(scopeId)}_${String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
  }

  function notesFileName(scopeId) {
    return `notes_${scopeKeyShort(scopeId)}.json`;
  }

  function mergeNotesState(localNotes = [], remoteNotes = []) {
    const byId = new Map();
    const ingest = list => {
      for (const item of Array.isArray(list) ? list : []) {
        if (!item || typeof item !== 'object' || !item.id) continue;
        const texto = String(item.texto ?? item.text ?? '').trim();
        const deleted = Boolean(item.deleted);
        if (!texto && !deleted) continue;
        const normalized = {
          id: String(item.id),
          texto,
          text: texto,
          time: String(item.time || '').trim(),
          createdAt: String(item.createdAt || item.updatedAt || new Date().toISOString()),
          updatedAt: String(item.updatedAt || item.createdAt || new Date().toISOString()),
          deleted
        };
        const cur = byId.get(normalized.id);
        if (!cur) {
          byId.set(normalized.id, normalized);
          continue;
        }
        const curMs = parseTimeMs(cur.updatedAt || cur.createdAt);
        const nextMs = parseTimeMs(normalized.updatedAt || normalized.createdAt);
        if (nextMs > curMs || (nextMs === curMs && normalized.deleted && !cur.deleted)) {
          byId.set(normalized.id, normalized);
        }
      }
    };
    ingest(localNotes);
    ingest(remoteNotes);
    return [...byId.values()].sort((a, b) => parseTimeMs(b.updatedAt) - parseTimeMs(a.updatedAt));
  }

  function parseTimeMs(iso) {
    const t = Date.parse(String(iso || ''));
    return Number.isFinite(t) ? t : 0;
  }

  function normalizeSyncDocMeta(doc, prevDoc = null, { scopeId = '', deleted = false, now = new Date().toISOString() } = {}) {
    const path = String(doc?.path || prevDoc?.path || doc?.name || '').trim();
    const docId = String(doc?.docId || prevDoc?.docId || docIdForPath(path));
    const prevVersion = Math.max(0, Math.floor(Number(prevDoc?.version || 0)));
    const incomingVersion = Math.max(0, Math.floor(Number(doc?.version || 0)));
    const nextVersion = Math.max(prevVersion + 1, incomingVersion || 1);
    const updatedAt = String(now);
    const deletedAt = deleted ? String(doc?.deletedAt || updatedAt) : null;
    return {
      ...doc,
      docId,
      path,
      scopeId: String(doc?.scopeId || prevDoc?.scopeId || scopeId || ''),
      version: nextVersion,
      updatedAt,
      deletedAt
    };
  }

  function buildConflictCopy(doc, now = new Date().toISOString()) {
    const stamp = String(now).replace(/[:.]/g, '-').slice(0, 19);
    const baseName = String(doc?.name || doc?.path || 'documento');
    const dot = baseName.lastIndexOf('.');
    const conflictName = dot > 0
      ? `${baseName.slice(0, dot)} (conflicto ${stamp})${baseName.slice(dot)}`
      : `${baseName} (conflicto ${stamp})`;
    const basePath = String(doc?.path || baseName);
    const pDot = basePath.lastIndexOf('.');
    const conflictPath = pDot > 0
      ? `${basePath.slice(0, pDot)}__conflicto_${stamp}${basePath.slice(pDot)}`
      : `${basePath}__conflicto_${stamp}`;
    return {
      ...doc,
      name: conflictName,
      path: conflictPath,
      docId: docIdForPath(conflictPath),
      version: 1,
      updatedAt: now,
      deletedAt: null,
      source: 'Conflicto de sincronización'
    };
  }

  /**
   * Resuelve la fusión determinista entre versión local y remota respetando tombstones (deletedAt)
   * y creando copia de conflicto cuando hubo edición concurrente para evitar pérdida de datos.
   */
  function mergeDocumentState(localDoc, remoteDoc, { now = new Date().toISOString() } = {}) {
    if (!localDoc && !remoteDoc) return { winner: 'none', doc: null, conflictCopy: null };
    if (!localDoc) return { winner: 'remote', doc: remoteDoc, conflictCopy: null };
    if (!remoteDoc) return { winner: 'local', doc: localDoc, conflictCopy: null };

    const localVer = Math.max(0, Math.floor(Number(localDoc.version || 0)));
    const remoteVer = Math.max(0, Math.floor(Number(remoteDoc.version || 0)));
    const localMs = parseTimeMs(localDoc.updatedAt || localDoc.indexedAt);
    const remoteMs = parseTimeMs(remoteDoc.updatedAt || remoteDoc.indexedAt);
    const localDeleted = Boolean(localDoc.deletedAt);
    const remoteDeleted = Boolean(remoteDoc.deletedAt);

    // Mismo estado exacto (misma versión, mismo borrado y mismo contenido/huella)
    const sameContent =
      localDeleted === remoteDeleted &&
      (localDoc.fingerprint && remoteDoc.fingerprint
        ? localDoc.fingerprint === remoteDoc.fingerprint
        : String(localDoc.text || '') === String(remoteDoc.text || ''));
    if (localVer === remoteVer && sameContent) {
      return { winner: 'equal', doc: localMs >= remoteMs ? localDoc : remoteDoc, conflictCopy: null };
    }

    // Regla de tombstones: un borrado con versión >= o más reciente no revive;
    // si hubo edición concurrente en la otra copia no borrada, guardamos copia de conflicto.
    if (localDeleted && remoteDeleted) {
      return { winner: remoteVer > localVer || (remoteVer === localVer && remoteMs > localMs) ? 'remote' : 'local', doc: remoteVer >= localVer ? remoteDoc : localDoc, conflictCopy: null };
    }
    if (localDeleted && !remoteDeleted) {
      if (remoteVer > localVer || (remoteVer === localVer && remoteMs > localMs)) {
        return { winner: 'remote', doc: remoteDoc, conflictCopy: null };
      }
      return { winner: 'local', doc: localDoc, conflictCopy: null };
    }
    if (!localDeleted && remoteDeleted) {
      if (localVer > remoteVer || (localVer === remoteVer && localMs > remoteMs)) {
        // Local editó después del borrado remoto: gana local
        return { winner: 'local', doc: localDoc, conflictCopy: null };
      }
      // Remoto borró con versión >= local: prevalece el tombstone para que no reviva
      return { winner: 'remote', doc: remoteDoc, conflictCopy: null };
    }

    // Ambos activos con contenido diferente
    const concurrentSameVersion = localVer === remoteVer && !sameContent;
    if (remoteVer > localVer) {
      return { winner: 'remote', doc: remoteDoc, conflictCopy: null };
    }
    if (localVer > remoteVer) {
      return { winner: 'local', doc: localDoc, conflictCopy: null };
    }
    // Empate de versión con contenido distinto: gana el más reciente y se guarda copia de conflicto del perdedor
    if (concurrentSameVersion) {
      if (remoteMs > localMs) {
        return {
          winner: 'remote',
          doc: { ...remoteDoc, version: remoteVer + 1 },
          conflictCopy: buildConflictCopy(localDoc, now)
        };
      }
      return {
        winner: 'local',
        doc: { ...localDoc, version: localVer + 1 },
        conflictCopy: buildConflictCopy(remoteDoc, now)
      };
    }
    return { winner: 'local', doc: localDoc, conflictCopy: null };
  }

  function serializeDocForDrive(doc) {
    const clean = {
      docId: doc.docId || docIdForPath(doc.path),
      path: doc.path,
      name: doc.name,
      type: doc.type || '',
      size: Number(doc.size || 0),
      source: doc.source || 'local',
      scopeId: doc.scopeId || '',
      version: Math.max(1, Math.floor(Number(doc.version || 1))),
      updatedAt: doc.updatedAt || doc.indexedAt || new Date().toISOString(),
      deletedAt: doc.deletedAt || null,
      indexedAt: doc.indexedAt || doc.updatedAt || new Date().toISOString(),
      fingerprint: doc.fingerprint || '',
      revision: doc.revision || '',
      mime: doc.mime || '',
      text: doc.deletedAt ? '' : String(doc.text || ''),
      chunks: doc.deletedAt ? [] : (Array.isArray(doc.chunks) ? doc.chunks : []),
      relations: doc.deletedAt ? [] : (Array.isArray(doc.relations) ? doc.relations : [])
    };
    return clean;
  }

  function createDriveSyncModule(ctx) {
    const {
      DOM, $, navigator, state, health, INSTALL_SCOPE, GOOGLE_DRIVE_CLIENT_ID = '',
      readJsonStorage, writeStorage, removeStorage, toast, saveActivity, download
    } = ctx;

    const { escapeHtml } = root.NexusSecurityIds;
    const fetchImpl = (...args) => (ctx.fetch || globalThis.fetch)(...args);

    let accessToken = '';
    let tokenExpiresAt = 0;
    let sessionExpired = false;
    let tokenClient = null;
    let gisLoadPromise = null;
    let syncing = false;
    let autoRetryTimer = null;

    let meta = loadMeta();

    function loadMeta() {
      const saved = readJsonStorage(DRIVE_META_KEY, null);
      if (saved && typeof saved === 'object') {
        return {
          connected: Boolean(saved.connected),
          accountEmail: String(saved.accountEmail || ''),
          accountName: String(saved.accountName || ''),
          lastSyncAt: String(saved.lastSyncAt || ''),
          pageToken: String(saved.pageToken || ''),
          manifestFileId: String(saved.manifestFileId || ''),
          backedUpCount: Math.max(0, Number(saved.backedUpCount || 0)),
          lastError: ''
        };
      }
      return {
        connected: false,
        accountEmail: '',
        accountName: '',
        lastSyncAt: '',
        pageToken: '',
        manifestFileId: '',
        backedUpCount: 0,
        lastError: ''
      };
    }

    function persistMeta() {
      try {
        writeStorage(DRIVE_META_KEY, JSON.stringify({
          connected: meta.connected,
          accountEmail: meta.accountEmail,
          accountName: meta.accountName,
          lastSyncAt: meta.lastSyncAt,
          pageToken: meta.pageToken,
          manifestFileId: meta.manifestFileId,
          backedUpCount: meta.backedUpCount
        }));
      } catch {}
    }

    function getClientId() {
      return String(GOOGLE_DRIVE_CLIENT_ID || globalThis.NEXUS_CONFIG?.googleDriveClientId || '').trim();
    }

    function hasValidToken() {
      return Boolean(accessToken && Date.now() < tokenExpiresAt - 15000);
    }

    function loadGisScript() {
      if (globalThis.google?.accounts?.oauth2) return Promise.resolve(globalThis.google.accounts.oauth2);
      if (gisLoadPromise) return gisLoadPromise;
      gisLoadPromise = new Promise((resolve, reject) => {
        if (!DOM?.createElement) return reject(new Error('DOM no disponible para cargar Google Identity Services'));
        const script = DOM.createElement('script');
        script.src = GIS_SCRIPT_URL;
        script.async = true;
        script.defer = true;
        script.onload = () => {
          if (globalThis.google?.accounts?.oauth2) resolve(globalThis.google.accounts.oauth2);
          else { gisLoadPromise = null; reject(new Error('Google Identity Services no se inicializó correctamente.')); }
        };
        script.onerror = () => {
          script.remove();
          gisLoadPromise = null;
          reject(new Error('No se pudo cargar Google Identity Services. Verificá tu conexión y CSP.'));
        };
        DOM.head.appendChild(script);
      });
      return gisLoadPromise;
    }

    async function requestAccessToken({ prompt = '' } = {}) {
      const clientId = getClientId();
      if (!clientId) {
        throw new Error('Falta configurar googleDriveClientId en config.js (Client ID de Google Cloud Console).');
      }
      if (!navigator.onLine) {
        throw new Error('Sin conexión: tus cambios siguen seguros localmente y se sincronizarán al reconectar.');
      }
      const oauth2 = await loadGisScript();
      return new Promise((resolve, reject) => {
        tokenClient = oauth2.initTokenClient({
          client_id: clientId,
          scope: DRIVE_SCOPES,
          callback: resp => {
            if (resp?.error) {
              reject(new Error(resp.error_description || resp.error || 'Autorización cancelada'));
              return;
            }
            if (!resp?.access_token) {
              reject(new Error('Google no devolvió un token de acceso válido.'));
              return;
            }
            accessToken = resp.access_token;
            const expiresIn = Math.max(60, Number(resp.expires_in || 3600));
            tokenExpiresAt = Date.now() + expiresIn * 1000;
            sessionExpired = false;
            resolve(accessToken);
          },
          error_callback: err => {
            reject(new Error(err?.message || 'No se pudo completar la ventana de Google.'));
          }
        });
        tokenClient.requestAccessToken({ prompt });
      });
    }

    function createAuthExpiredError(message = 'Sesión expirada · Reconectar') {
      const err = new Error(message);
      err.code = 'AUTH_EXPIRED';
      err.status = 401;
      return err;
    }

    function markSessionExpired() {
      accessToken = '';
      tokenExpiresAt = 0;
      sessionExpired = true;
      clearTimeout(autoRetryTimer);
      autoRetryTimer = null;
    }

    async function driveFetch(url, options = {}) {
      const { allow404 = false, ...fetchOptions } = options;
      if (!accessToken) {
        if (meta.connected) markSessionExpired();
        throw createAuthExpiredError('Sesión de Google Drive no iniciada o expirada.');
      }
      const headers = new Headers(fetchOptions.headers || {});
      headers.set('Authorization', `Bearer ${accessToken}`);
      const res = await fetchImpl(url, { ...fetchOptions, headers, cache: 'no-store' });
      if (res.status === 401) {
        markSessionExpired();
        throw createAuthExpiredError('Sesión expirada · Reconectar');
      }
      if (allow404 && res.status === 404) {
        return res;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Google Drive HTTP ${res.status}${body ? ': ' + body.slice(0, 140) : ''}`);
      }
      return res;
    }

    async function deleteRemoteFile(fileId) {
      if (!fileId) return { deleted: false, ignored: true };
      const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`;
      const res = await driveFetch(url, { method: 'DELETE', allow404: true });
      return { deleted: res.status !== 404, notFound: res.status === 404 };
    }

    async function fetchAccountProfile() {
      try {
        const res = await driveFetch(USERINFO_URL);
        const info = await res.json();
        meta.accountEmail = String(info?.email || meta.accountEmail || 'Cuenta de Google');
        meta.accountName = String(info?.name || meta.accountName || '');
      } catch {
        if (!meta.accountEmail) meta.accountEmail = 'Cuenta conectada';
      }
    }

    async function findAppDataFileByName(name) {
      const q = encodeURIComponent(`name = '${String(name).replace(/'/g, "\\'")}' and trashed = false`);
      const url = `${DRIVE_API_BASE}/files?spaces=appDataFolder&fields=files(id,name,modifiedTime)&q=${q}&pageSize=5`;
      const res = await driveFetch(url);
      const data = await res.json();
      return Array.isArray(data?.files) && data.files.length ? data.files[0] : null;
    }

    async function downloadJsonFile(fileId) {
      const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`;
      const res = await driveFetch(url);
      return res.json();
    }

    async function uploadJsonFile({ fileId = '', name, payload }) {
      const boundary = 'nexus_drive_' + Math.random().toString(36).slice(2, 12);
      const metadata = fileId
        ? { name, mimeType: 'application/json' }
        : { name, parents: ['appDataFolder'], mimeType: 'application/json' };
      const body =
        `--${boundary}\r\n` +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        JSON.stringify(metadata) + '\r\n' +
        `--${boundary}\r\n` +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        JSON.stringify(payload) + '\r\n' +
        `--${boundary}--`;
      const url = fileId
        ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,name,modifiedTime`
        : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,modifiedTime`;
      const res = await driveFetch(url, {
        method: fileId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body
      });
      return res.json();
    }

    async function fetchStartPageToken() {
      const res = await driveFetch(`${DRIVE_API_BASE}/changes/startPageToken?supportsAllDrives=false`);
      const data = await res.json();
      return String(data?.startPageToken || '');
    }

    async function listDifferentialChanges(pageToken) {
      let token = pageToken;
      const changedFiles = [];
      let newStartPageToken = '';
      while (token) {
        const url = `${DRIVE_API_BASE}/changes?spaces=appDataFolder&pageToken=${encodeURIComponent(token)}&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,trashed,modifiedTime))`;
        const res = await driveFetch(url);
        const data = await res.json();
        for (const ch of Array.isArray(data?.changes) ? data.changes : []) {
          if (ch?.file?.name && !ch.removed && !ch.file.trashed) {
            changedFiles.push(ch.file);
          }
        }
        if (data?.newStartPageToken) newStartPageToken = String(data.newStartPageToken);
        token = data?.nextPageToken || '';
      }
      return { changedFiles, newStartPageToken };
    }

    async function loadRemoteManifest() {
      const mName = manifestFileName(INSTALL_SCOPE);
      let fileId = meta.manifestFileId;
      if (!fileId) {
        const found = await findAppDataFileByName(mName);
        if (found?.id) {
          fileId = found.id;
          meta.manifestFileId = fileId;
        }
      }
      if (!fileId) {
        return {
          fileId: '',
          manifest: {
            schemaVersion: 1,
            scopeId: INSTALL_SCOPE,
            updatedAt: new Date().toISOString(),
            docs: {}
          }
        };
      }
      try {
        const manifest = await downloadJsonFile(fileId);
        return {
          fileId,
          manifest: {
            schemaVersion: 1,
            scopeId: INSTALL_SCOPE,
            updatedAt: manifest?.updatedAt || new Date().toISOString(),
            docs: manifest?.docs && typeof manifest.docs === 'object' ? { ...manifest.docs } : {}
          }
        };
      } catch (err) {
        if (err?.code === 'AUTH_EXPIRED') throw err;
        // Si el fileId guardado ya no existe, re-buscamos por nombre
        meta.manifestFileId = '';
        const found = await findAppDataFileByName(mName);
        if (!found?.id) {
          return {
            fileId: '',
            manifest: { schemaVersion: 1, scopeId: INSTALL_SCOPE, updatedAt: new Date().toISOString(), docs: {} }
          };
        }
        meta.manifestFileId = found.id;
        const manifest = await downloadJsonFile(found.id);
        return { fileId: found.id, manifest: { schemaVersion: 1, scopeId: INSTALL_SCOPE, updatedAt: manifest?.updatedAt || new Date().toISOString(), docs: manifest?.docs || {} } };
      }
    }

    async function syncNow({ interactive = false, reason = 'manual' } = {}) {
      if (syncing) return { ok: false, busy: true, reason: 'Sincronización ya en curso' };
      if (!navigator.onLine) {
        meta.lastError = '';
        await renderDriveSyncUI();
        return { ok: false, offline: true, reason: 'Sin conexión' };
      }
      if (!hasValidToken()) {
        if (!interactive) {
          if (meta.connected) markSessionExpired();
          await renderDriveSyncUI();
          return { ok: false, needsAuth: true, sessionExpired: Boolean(meta.connected), reason: 'Sesión expirada · Reconectar' };
        }
        await requestAccessToken({ prompt: meta.connected ? '' : 'consent' });
      }

      syncing = true;
      meta.lastError = '';
      await renderDriveSyncUI();

      try {
        if (!meta.accountEmail) await fetchAccountProfile();
        meta.connected = true;

        // 1) Cargar manifiesto remoto y cambios diferenciales si existe pageToken
        const { fileId: initialManifestId, manifest } = await loadRemoteManifest();
        let manifestId = initialManifestId;
        const docPrefix = `doc_${scopeKeyShort(INSTALL_SCOPE)}_`;
        const changedDocFileIds = new Set();

        if (meta.pageToken) {
          try {
            const diff = await listDifferentialChanges(meta.pageToken);
            for (const f of diff.changedFiles) {
              if (f.name.startsWith(docPrefix) && f.id) changedDocFileIds.add(f.id);
            }
            if (diff.newStartPageToken) meta.pageToken = diff.newStartPageToken;
          } catch (err) {
            if (err?.code === 'AUTH_EXPIRED') throw err;
            // Si el pageToken expiró, obtenemos uno nuevo y usamos el manifiesto completo
            meta.pageToken = await fetchStartPageToken();
          }
        } else {
          meta.pageToken = await fetchStartPageToken();
        }

        // 2) Mapa local completo (incluyendo tombstones)
        const allLocal = await ctx.getAllDocsWithTombstones();
        const localById = new Map();
        for (const d of allLocal) {
          const id = d.docId || docIdForPath(d.path);
          localById.set(id, { ...d, docId: id });
        }

        // 3) Pull diferencial de documentos remotos nuevos o actualizados
        let pulled = 0;
        let conflicts = 0;
        const remoteEntries = Object.entries(manifest.docs || {});
        for (const [docId, entry] of remoteEntries) {
          const localDoc = localById.get(docId) || null;
          const needsFetch =
            !localDoc ||
            changedDocFileIds.has(entry.fileId) ||
            Number(entry.version || 0) > Number(localDoc.version || 0) ||
            Boolean(entry.deletedAt) !== Boolean(localDoc.deletedAt) ||
            parseTimeMs(entry.updatedAt) > parseTimeMs(localDoc.updatedAt);

          if (!needsFetch) continue;
          let remoteDoc = null;
          if (entry.deletedAt && !entry.fileId) {
            // El archivo remoto ya fue eliminado físicamente; reconstruimos el tombstone desde manifest.json
            remoteDoc = {
              docId,
              path: entry.path,
              name: entry.name || entry.path,
              scopeId: INSTALL_SCOPE,
              version: Math.max(1, Math.floor(Number(entry.version || 1))),
              updatedAt: entry.updatedAt || entry.deletedAt,
              deletedAt: entry.deletedAt,
              fingerprint: entry.fingerprint || '',
              text: '',
              chunks: [],
              relations: []
            };
          } else {
            if (!entry.fileId) continue;
            remoteDoc = await downloadJsonFile(entry.fileId);
          }
          const merged = mergeDocumentState(localDoc, remoteDoc);
          if (merged.conflictCopy) {
            await ctx.applyRemoteDocument(merged.conflictCopy, { enqueueOutbox: true });
            conflicts++;
          }
          if (merged.winner === 'remote' && merged.doc) {
            await ctx.applyRemoteDocument(merged.doc, { enqueueOutbox: false });
            localById.set(docId, merged.doc);
            pulled++;
          }
        }

        // 4) Push de la cola local (sync_outbox) + documentos locales aún no presentes en el manifiesto remoto
        const dueOps = await ctx.syncOutbox.listDue(Date.now());
        const pushIds = new Set(dueOps.map(op => op.docId));
        if (reason === 'manual' || reason === 'connect') {
          for (const [docId, localDoc] of localById.entries()) {
            const remoteMeta = manifest.docs[docId];
            if (!remoteMeta || Number(localDoc.version || 1) > Number(remoteMeta.version || 0)) {
              pushIds.add(docId);
            }
          }
        }

        let pushed = 0;
        let deletedRemote = 0;
        const ackIds = [];
        for (const docId of pushIds) {
          const localDoc = localById.get(docId);
          if (!localDoc) {
            ackIds.push(docId);
            continue;
          }
          const payload = serializeDocForDrive(localDoc);
          const existingFileId = manifest.docs[docId]?.fileId || '';
          try {
            if (payload.deletedAt) {
              // Eliminar archivo físico doc_<scope>_<docId>.json en appDataFolder (ignorando 404)
              // y conservar el tombstone en manifest.json para evitar resurrecciones.
              if (existingFileId) {
                const delRes = await deleteRemoteFile(existingFileId);
                if (delRes.deleted) deletedRemote++;
              }
              manifest.docs[docId] = {
                docId,
                path: payload.path,
                name: payload.name,
                version: payload.version,
                updatedAt: payload.updatedAt,
                deletedAt: payload.deletedAt,
                fingerprint: '',
                fileId: ''
              };
            } else {
              const uploaded = await uploadJsonFile({
                fileId: existingFileId,
                name: driveDocFileName(INSTALL_SCOPE, docId),
                payload
              });
              manifest.docs[docId] = {
                docId,
                path: payload.path,
                name: payload.name,
                version: payload.version,
                updatedAt: payload.updatedAt,
                deletedAt: null,
                fingerprint: payload.fingerprint,
                fileId: uploaded.id
              };
            }
            ackIds.push(docId);
            pushed++;
          } catch (err) {
            // Ante 401 no incrementar attempts ni aplicar backoff de red: detener y pedir reconexión
            if (err?.code === 'AUTH_EXPIRED') throw err;
            await ctx.syncOutbox.markAttemptFailed(docId, err);
          }
        }

        if (ackIds.length) await ctx.syncOutbox.acknowledge(ackIds);

        // 5) Sincronizar notas locales (nexus_x_notes_v1) en notes_<scope>.json dentro de appDataFolder
        let notesSynced = 0;
        if (typeof ctx.allLocalNotesWithTombstones === 'function' && typeof ctx.mergeLocalNotes === 'function') {
          const localNotesList = ctx.allLocalNotesWithTombstones();
          const nName = notesFileName(INSTALL_SCOPE);
          let notesFileId = String(manifest.notesFileId || '');
          let remoteNotesList = [];
          if (!notesFileId) {
            const foundNotes = await findAppDataFileByName(nName);
            if (foundNotes?.id) notesFileId = foundNotes.id;
          }
          if (notesFileId) {
            try {
              const remoteNotesPayload = await downloadJsonFile(notesFileId);
              if (Array.isArray(remoteNotesPayload?.notes)) remoteNotesList = remoteNotesPayload.notes;
            } catch (err) {
              if (err?.code === 'AUTH_EXPIRED') throw err;
              notesFileId = '';
            }
          }
          const mergedNotes = mergeNotesState(localNotesList, remoteNotesList);
          if (mergedNotes.length > 0 || notesFileId) {
            ctx.mergeLocalNotes(mergedNotes);
            const savedNotes = await uploadJsonFile({
              fileId: notesFileId,
              name: nName,
              payload: { schemaVersion: 1, scopeId: INSTALL_SCOPE, updatedAt: new Date().toISOString(), notes: mergedNotes }
            });
            manifest.notesFileId = savedNotes.id;
            notesSynced = mergedNotes.filter(n => !n.deleted).length;
          }
        }

        // 6) Actualizar manifest.json si hubo cambios o primera sincronización
        if (pushed > 0 || notesSynced > 0 || !manifestId) {
          manifest.updatedAt = new Date().toISOString();
          const savedManifest = await uploadJsonFile({
            fileId: manifestId,
            name: manifestFileName(INSTALL_SCOPE),
            payload: manifest
          });
          manifestId = savedManifest.id;
          meta.manifestFileId = manifestId;
        }

        const activeBackedUp = Object.values(manifest.docs || {}).filter(d => !d.deletedAt).length;
        meta.backedUpCount = activeBackedUp;
        meta.lastSyncAt = new Date().toISOString();
        meta.lastError = '';
        persistMeta();

        if (pulled > 0 || conflicts > 0) {
          await ctx.loadCachedDocumentIndex();
        }

        if (reason === 'manual' || reason === 'connect') {
          saveActivity(`Google Drive sincronizado: ${pushed} subido(s), ${pulled} recibido(s)${conflicts ? `, ${conflicts} copia(s) de conflicto` : ''}`);
        }
        return { ok: true, pushed, deletedRemote, pulled, conflicts, notesSynced, backedUpCount: activeBackedUp };
      } catch (e) {
        if (e?.code === 'AUTH_EXPIRED') {
          markSessionExpired();
          meta.lastError = '';
          return { ok: false, needsAuth: true, sessionExpired: true, error: e.message };
        }
        meta.lastError = e?.message || String(e);
        health.errors.push({ domain: 'DriveSync', message: meta.lastError, at: new Date().toISOString() });
        health.errors = health.errors.slice(-20);
        return { ok: false, error: meta.lastError };
      } finally {
        syncing = false;
        await renderDriveSyncUI();
      }
    }

    async function connectDrive() {
      try {
        await requestAccessToken({ prompt: 'consent' });
        await fetchAccountProfile();
        meta.connected = true;
        meta.lastError = '';
        persistMeta();
        await renderDriveSyncUI();
        const res = await syncNow({ interactive: false, reason: 'connect' });
        if (res.ok) toast('Google Drive conectado y sincronizado.');
        else if (res.error) toast('Conectado, pero no se pudo completar la sincronización: ' + res.error);
        return res;
      } catch (e) {
        meta.lastError = e?.message || String(e);
        toast(meta.lastError);
        await renderDriveSyncUI();
        return { ok: false, error: meta.lastError };
      }
    }

    async function disconnectDrive() {
      if (accessToken && globalThis.google?.accounts?.oauth2?.revoke) {
        try {
          await new Promise(resolve => globalThis.google.accounts.oauth2.revoke(accessToken, resolve));
        } catch {}
      }
      accessToken = '';
      tokenExpiresAt = 0;
      sessionExpired = false;
      clearTimeout(autoRetryTimer);
      autoRetryTimer = null;
      meta = {
        connected: false,
        accountEmail: '',
        accountName: '',
        lastSyncAt: '',
        pageToken: '',
        manifestFileId: '',
        backedUpCount: 0,
        lastError: ''
      };
      try { removeStorage(DRIVE_META_KEY); } catch {}
      saveActivity('Cuenta de Google Drive desconectada (datos locales conservados)');
      toast('Cuenta de Google Drive desconectada. Tus documentos locales siguen intactos.');
      await renderDriveSyncUI();
      return { ok: true };
    }

    async function downloadLocalBackupJson() {
      const allDocs = await ctx.getAllDocsWithTombstones();
      const activeDocs = allDocs.filter(d => !d.deletedAt).map(serializeDocForDrive);
      const allNotes = typeof ctx.allLocalNotesWithTombstones === 'function'
        ? ctx.allLocalNotesWithTombstones()
        : [];
      const bundle = {
        format: 'nexus-x-local-backup-v2',
        exportedAt: new Date().toISOString(),
        scopeId: INSTALL_SCOPE,
        documentCount: activeDocs.length,
        noteCount: allNotes.filter(n => !n.deleted).length,
        documents: activeDocs,
        notes: allNotes
      };
      const stamp = new Date().toISOString().slice(0, 10);
      download(`nexus-x-respaldo-${stamp}.json`, JSON.stringify(bundle, null, 2), 'application/json');
      saveActivity(`Copia local exportada (${activeDocs.length} documentos, ${bundle.noteCount} notas)`);
      toast(`Copia local descargada (${activeDocs.length} doc(s), ${bundle.noteCount} nota(s)).`);
      return bundle;
    }

    async function importLocalBackupJson(rawOrObj) {
      const data = typeof rawOrObj === 'string' ? JSON.parse(rawOrObj) : rawOrObj;
      if (!data || typeof data !== 'object' || !String(data.format || '').startsWith('nexus-x-local-backup-')) {
        throw new Error('Archivo de respaldo NEXUS-X inválido.');
      }
      let mergedNotesCount = 0;
      if (Array.isArray(data.notes) && typeof ctx.mergeLocalNotes === 'function') {
        const merged = ctx.mergeLocalNotes(data.notes);
        mergedNotesCount = merged.filter(n => !n.deleted).length;
      }
      let mergedDocsCount = 0;
      if (Array.isArray(data.documents) && typeof ctx.getAllDocsWithTombstones === 'function' && typeof ctx.applyRemoteDocument === 'function') {
        const localAll = await ctx.getAllDocsWithTombstones();
        const localById = new Map(localAll.map(d => [d.docId || docIdForPath(d.path), d]));
        for (const inc of data.documents) {
          if (!inc || !inc.path) continue;
          const id = inc.docId || docIdForPath(inc.path);
          const merged = mergeDocumentState(localById.get(id) || null, { ...inc, scopeId: INSTALL_SCOPE });
          if (merged.conflictCopy) await ctx.applyRemoteDocument(merged.conflictCopy, { enqueueOutbox: true });
          if (merged.winner === 'remote' && merged.doc) {
            await ctx.applyRemoteDocument(merged.doc, { enqueueOutbox: true });
            mergedDocsCount++;
          }
        }
        if (mergedDocsCount > 0) await ctx.loadCachedDocumentIndex?.();
      }
      saveActivity(`Copia local fusionada: ${mergedDocsCount} documento(s), ${mergedNotesCount} nota(s) activas`);
      toast(`Respaldo fusionado: ${mergedDocsCount} doc(s) nuevos/actualizados y ${mergedNotesCount} nota(s) activas.`);
      return { ok: true, mergedDocs: mergedDocsCount, activeNotes: mergedNotesCount };
    }

    function scheduleBackgroundSync(delayMs = 1500) {
      clearTimeout(autoRetryTimer);
      if (!meta.connected || sessionExpired || !navigator.onLine || !hasValidToken()) return;
      autoRetryTimer = setTimeout(() => {
        syncNow({ interactive: false, reason: 'auto' }).catch(() => {});
      }, delayMs);
    }

    async function handleConnectivityRestored() {
      await ctx.syncOutbox?.resetBackoff?.().catch(() => {});
      if (meta.connected && !hasValidToken()) {
        markSessionExpired();
        await renderDriveSyncUI();
        return;
      }
      await renderDriveSyncUI();
      if (meta.connected && !sessionExpired && navigator.onLine && hasValidToken()) {
        syncNow({ interactive: false, reason: 'online' }).catch(() => {});
      }
    }

    function formatSyncTime(iso) {
      if (!iso) return 'Todavía sin sincronizar';
      try {
        return new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
      } catch {
        return iso;
      }
    }

    async function renderDriveSyncUI() {
      const pending = await ctx.syncOutbox?.countPending?.().catch(() => 0) || 0;
      const online = Boolean(navigator.onLine);
      const connected = Boolean(meta.connected);
      const clientIdConfigured = Boolean(getClientId());

      // 1) Micro-indicador de nube en la cabecera
      const cloudBtn = $('#driveCloudIndicator');
      if (cloudBtn) {
        let visual = 'disconnected';
        let label = 'Google Drive sin conectar';
        if (syncing) { visual = 'syncing'; label = 'Sincronizando con Google Drive…'; }
        else if (connected && sessionExpired) { visual = 'pending'; label = 'Google Drive · Sesión expirada · Reconectar'; }
        else if (!online && pending > 0) { visual = 'pending'; label = `Sin conexión · ${pending} cambio(s) en cola`; }
        else if (!online) { visual = 'offline'; label = 'Modo offline · respaldo local activo'; }
        else if (connected && pending > 0) { visual = 'pending'; label = `Google Drive · ${pending} cambio(s) pendiente(s)`; }
        else if (connected) { visual = 'synced'; label = `Google Drive sincronizado (${meta.accountEmail || 'conectado'})`; }

        cloudBtn.dataset.syncState = visual;
        cloudBtn.title = label;
        cloudBtn.setAttribute('aria-label', label);
        const badge = $('#driveCloudCount');
        if (badge) {
          badge.textContent = pending > 0 ? String(pending) : '';
          badge.hidden = pending === 0;
        }
      }

      // 2) Tarjeta principal de sincronización en #view-documents
      const card = $('#driveSyncBody');
      if (!card) return;

      const pendingBanner = pending > 0
        ? `<div class="drive-queue-pill" role="status"><span class="drive-dot pending"></span><span>${pending} cambio${pending === 1 ? '' : 's'} local${pending === 1 ? '' : 'es'} en cola · ${online ? 'listo para sincronizar' : 'se sincronizará automáticamente al recuperar conexión'}</span></div>`
        : (!online ? '<div class="drive-queue-pill offline" role="status"><span class="drive-dot offline"></span><span>Sin conexión · modo offline-first activo</span></div>' : '');

      const errorBanner = meta.lastError
        ? `<div class="notice warn section" role="status">${escapeHtml(meta.lastError)}</div>`
        : '';

      if (!connected) {
        const configHint = !clientIdConfigured
          ? '<p class="footer-note">Para activar OAuth en tu despliegue, completá <code>googleDriveClientId</code> en <code>config.js</code> con tu Client ID de Google Cloud Console.</p>'
          : '';
        card.innerHTML =
          '<div class="drive-card-head">' +
            '<div><h3>Sincronizar con Google Drive</h3>' +
            '<p class="muted">Respalda tus <strong>documentos indexados y notas locales</strong> en la carpeta privada y oculta de la aplicación (<code>appDataFolder</code>) de tu propio Google Drive. No accede a otros archivos ni bloquea el modo offline.</p></div>' +
            '<span class="drive-state-chip disconnected">Sin conectar</span>' +
          '</div>' +
          pendingBanner +
          errorBanner +
          '<div class="drive-actions section">' +
            `<button class="btn primary" id="driveConnectBtn" type="button"${syncing ? ' disabled' : ''}>Conectar con Google Drive</button>` +
            '<button class="btn drive-subtle-btn" id="driveBackupLocalBtn" type="button">Descargar copia local (.json)</button>' +
            '<label class="btn drive-subtle-btn" style="cursor:pointer">Importar copia (.json)<input id="driveImportLocalInput" type="file" accept=".json,application/json" hidden></label>' +
          '</div>' +
          configHint;
      } else {
        const stateLabel = syncing ? 'Sincronizando…' : sessionExpired ? 'Sesión expirada · Reconectar' : !online ? 'Offline' : pending > 0 ? 'Pendientes' : 'Sincronizado';
        const stateClass = syncing ? 'syncing' : sessionExpired ? 'pending' : !online ? 'offline' : pending > 0 ? 'pending' : 'synced';
        const scopeLabel = decodeURIComponent(INSTALL_SCOPE || '/');
        const expiredBanner = sessionExpired
          ? '<div class="drive-queue-pill" role="status"><span class="drive-dot pending"></span><span>Sesión expirada · Reconectar para reanudar la sincronización con Google Drive. Tus cambios locales están seguros.</span></div>'
          : '';
        const primaryBtnLabel = syncing ? 'Sincronizando…' : sessionExpired ? 'Reconectar sesión' : 'Sincronizar con Google Drive';
        card.innerHTML =
          '<div class="drive-card-head">' +
            '<div><h3>Sincronizar con Google Drive · Espacio privado</h3>' +
            `<div class="drive-account-line"><strong>${escapeHtml(meta.accountEmail || 'Cuenta de Google')}</strong><span class="muted"> · Documentos y notas en <code>appDataFolder</code> (${escapeHtml(scopeLabel)})</span></div></div>` +
            `<span class="drive-state-chip ${stateClass}">${stateLabel}</span>` +
          '</div>' +
          '<div class="drive-meta-grid section">' +
            `<div class="drive-meta-item"><span>Última sincronización</span><strong>${escapeHtml(formatSyncTime(meta.lastSyncAt))}</strong></div>` +
            `<div class="drive-meta-item"><span>Documentos respaldados</span><strong>${meta.backedUpCount}</strong></div>` +
          '</div>' +
          expiredBanner +
          pendingBanner +
          errorBanner +
          '<div class="drive-actions section">' +
            `<button class="btn primary" id="driveSyncNowBtn" type="button"${syncing || !online ? ' disabled' : ''}>${primaryBtnLabel}</button>` +
            '<div class="drive-secondary-actions">' +
              '<button class="btn drive-subtle-btn" id="driveBackupLocalBtn" type="button">Descargar copia local (.json)</button>' +
            '<label class="btn drive-subtle-btn" style="cursor:pointer">Importar copia (.json)<input id="driveImportLocalInput" type="file" accept=".json,application/json" hidden></label>' +
              '<button class="btn drive-subtle-btn danger" id="driveDisconnectBtn" type="button">Desconectar cuenta</button>' +
            '</div>' +
          '</div>';
      }

      const connectBtn = $('#driveConnectBtn');
      if (connectBtn) connectBtn.onclick = () => connectDrive();
      const syncBtn = $('#driveSyncNowBtn');
      if (syncBtn) syncBtn.onclick = () => syncNow({ interactive: true, reason: 'manual' }).then(r => {
        if (r.ok) toast(`Sincronización completa: ${r.pushed} subido(s), ${r.pulled} recibido(s).`);
        else if (r.error) toast('Drive: ' + r.error);
      });
      const disconnectBtn = $('#driveDisconnectBtn');
      if (disconnectBtn) disconnectBtn.onclick = () => {
        if (confirm('¿Desconectar tu cuenta de Google Drive? Tus documentos locales permanecerán guardados en este dispositivo.')) {
          disconnectDrive();
        }
      };
      const backupBtn = $('#driveBackupLocalBtn');
      if (backupBtn) backupBtn.onclick = () => downloadLocalBackupJson().catch(e => toast('No se pudo exportar: ' + e.message));
      const importInput = $('#driveImportLocalInput');
      if (importInput) {
        importInput.onchange = async e => {
          const file = e.target?.files?.[0];
          if (!file) return;
          try {
            const text = await file.text();
            await importLocalBackupJson(text);
          } catch (err) {
            toast('No se pudo importar: ' + (err?.message || err));
          } finally {
            e.target.value = '';
          }
        };
      }
    }

    function initDriveSyncUI() {
      const cloudBtn = $('#driveCloudIndicator');
      if (cloudBtn) {
        cloudBtn.onclick = () => {
          ctx.setView?.('documents');
          const el = $('#driveSyncCard');
          if (el?.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        };
      }
      renderDriveSyncUI().catch(() => {});
    }

    return {
      connectDrive,
      disconnectDrive,
      syncNow,
      downloadLocalBackupJson,
      importLocalBackupJson,
      scheduleBackgroundSync,
      handleConnectivityRestored,
      renderDriveSyncUI,
      initDriveSyncUI,
      getSyncMeta: () => ({ ...meta, syncing, sessionExpired, hasToken: hasValidToken() }),
      // Hook de prueba para inyectar token en tests sin popup OAuth
      _setAccessTokenForTest: (token, ttlMs = 3600000) => {
        accessToken = String(token || '');
        tokenExpiresAt = accessToken ? Date.now() + ttlMs : 0;
        if (accessToken) sessionExpired = false;
      }
    };
  }

  root.NexusSyncDrive = Object.freeze({
    GIS_SCRIPT_URL,
    DRIVE_SCOPES,
    MAX_SYNC_BLOB_BYTES,
    docIdForPath,
    manifestFileName,
    driveDocFileName,
    notesFileName,
    mergeNotesState,
    normalizeSyncDocMeta,
    buildConflictCopy,
    mergeDocumentState,
    serializeDocForDrive,
    createDriveSyncModule
  });
})(globalThis);
