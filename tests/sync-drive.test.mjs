import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');

function loadEnv(files, extra = {}) {
  const ctx = {
    console,
    URL,
    Headers,
    Response,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    Date,
    Intl,
    performance: { now: () => Date.now() },
    location: { href: 'https://escuela.edu.ar/laboratorio-universal/index.html', hostname: 'escuela.edu.ar', pathname: '/laboratorio-universal/index.html' },
    navigator: { onLine: true },
    ...extra
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  for (const rel of files) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    vm.runInContext(code, ctx, { filename: rel });
  }
  return ctx;
}

function createFakeIndexedDB() {
  const dbs = new Map();

  function getOrCreateStores(name) {
    if (!dbs.has(name)) {
      dbs.set(name, new Map());
    }
    return dbs.get(name);
  }

  return {
    open(name, version) {
      const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      const storeMap = getOrCreateStores(name);
      const db = {
        name,
        version,
        objectStoreNames: {
          contains: s => storeMap.has(s)
        },
        createObjectStore(storeName, { keyPath }) {
          if (!storeMap.has(storeName)) storeMap.set(storeName, { keyPath, rows: new Map() });
        },
        transaction(storeNames) {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          const tx = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore(sName) {
              if (!names.includes(sName) || !storeMap.has(sName)) {
                throw new Error('Store no disponible en tx: ' + sName);
              }
              const s = storeMap.get(sName);
              return {
                put(val) {
                  s.rows.set(val[s.keyPath], structuredClone(val));
                  const r = { result: val[s.keyPath], onsuccess: null };
                  queueMicrotask(() => r.onsuccess?.());
                  return r;
                },
                add(val) {
                  if (s.rows.has(val[s.keyPath])) throw new Error('ConstraintError');
                  return this.put(val);
                },
                get(key) {
                  const r = { result: s.rows.has(key) ? structuredClone(s.rows.get(key)) : undefined, onsuccess: null };
                  queueMicrotask(() => r.onsuccess?.());
                  return r;
                },
                getAll() {
                  const r = { result: [...s.rows.values()].map(v => structuredClone(v)), onsuccess: null };
                  queueMicrotask(() => r.onsuccess?.());
                  return r;
                },
                delete(key) {
                  s.rows.delete(key);
                  const r = { result: undefined, onsuccess: null };
                  queueMicrotask(() => r.onsuccess?.());
                  return r;
                },
                clear() {
                  s.rows.clear();
                  const r = { result: undefined, onsuccess: null };
                  queueMicrotask(() => r.onsuccess?.());
                  return r;
                }
              };
            }
          };
          setTimeout(() => tx.oncomplete?.(), 0);
          return tx;
        },
        close() {}
      };
      queueMicrotask(() => {
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    }
  };
}

test('core/sync-outbox.js: backoff exponencial, coalescing UPSERT/DELETE y reintentos aislados por scope', async () => {
  const indexedDB = createFakeIndexedDB();
  const env = loadEnv(['core/security-ids.js', 'core/sync-outbox.js'], { indexedDB });
  const { computeBackoffMs, createOutboxEntry, coalesceOutboxOp, createSyncOutboxModule } = env.NexusSyncOutbox;

  assert.equal(computeBackoffMs(1), 2000);
  assert.equal(computeBackoffMs(2), 4000);
  assert.equal(computeBackoffMs(3), 8000);
  assert.equal(computeBackoffMs(20), 5 * 60 * 1000);

  const up = createOutboxEntry({ docId: 'doc_1', path: 'local:guia.pdf', op: 'UPSERT', scopeId: '/lab/', version: 1, now: 1000 });
  const del = createOutboxEntry({ docId: 'doc_1', path: 'local:guia.pdf', op: 'DELETE', scopeId: '/lab/', version: 2, now: 2000 });
  const merged = coalesceOutboxOp(up, del);
  assert.equal(merged.op, 'DELETE');
  assert.equal(merged.version, 2);
  assert.equal(merged.queuedAt, 1000);

  const openDocDB = () => new Promise((resolve, reject) => {
    const req = indexedDB.open('TEST_DB', 4);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('documents', { keyPath: 'path' });
      req.result.createObjectStore('sync_outbox', { keyPath: 'docId' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  const outboxA = createSyncOutboxModule({ INSTALL_SCOPE: '/lab-a/', OUTBOX_STORE: 'sync_outbox', openDocDB });
  const outboxB = createSyncOutboxModule({ INSTALL_SCOPE: '/lab-b/', OUTBOX_STORE: 'sync_outbox', openDocDB });

  await outboxA.enqueue({ docId: 'd1', path: 'local:a.pdf', op: 'UPSERT', version: 1 });
  await outboxB.enqueue({ docId: 'd2', path: 'local:b.pdf', op: 'UPSERT', version: 1 });

  assert.equal(await outboxA.countPending(), 1);
  assert.equal(await outboxB.countPending(), 1);

  const now = 100000;
  const failed = await outboxA.markAttemptFailed('d1', new Error('Network error'), now);
  assert.equal(failed.attempts, 1);
  assert.equal(failed.nextRetryAt, now + 2000);
  assert.equal((await outboxA.listDue(now + 1000)).length, 0);
  assert.equal((await outboxA.listDue(now + 2500)).length, 1);

  await outboxA.resetBackoff();
  assert.equal((await outboxA.listDue(now)).length, 1);

  await outboxA.acknowledge(['d1']);
  assert.equal(await outboxA.countPending(), 0);
  assert.equal(await outboxB.countPending(), 1);
});

test('core/sync-drive.js: mergeDocumentState respeta tombstones y crea copia de conflicto en edición concurrente', () => {
  const env = loadEnv(['core/security-ids.js', 'core/sync-merge.js', 'core/sync-drive.js']);
  const { mergeDocumentState } = env.NexusSyncDrive;

  // 1) Remoto más nuevo por versión
  const r1 = mergeDocumentState(
    { docId: 'd1', path: 'local:tp.pdf', name: 'tp.pdf', version: 1, updatedAt: '2026-11-28T10:00:00Z', deletedAt: null, text: 'v1' },
    { docId: 'd1', path: 'local:tp.pdf', name: 'tp.pdf', version: 2, updatedAt: '2026-11-28T10:05:00Z', deletedAt: null, text: 'v2' }
  );
  assert.equal(r1.winner, 'remote');
  assert.equal(r1.doc.text, 'v2');
  assert.equal(r1.conflictCopy, null);

  // 2) Tombstone remoto (deletedAt) evita que el documento reviva
  const r2 = mergeDocumentState(
    { docId: 'd1', path: 'local:tp.pdf', name: 'tp.pdf', version: 2, updatedAt: '2026-11-28T10:05:00Z', deletedAt: null, text: 'v2' },
    { docId: 'd1', path: 'local:tp.pdf', name: 'tp.pdf', version: 3, updatedAt: '2026-11-28T10:10:00Z', deletedAt: '2026-11-28T10:10:00Z', text: '' }
  );
  assert.equal(r2.winner, 'remote');
  assert.ok(r2.doc.deletedAt);

  // 3) Tombstone local con versión mayor no revive ante versión remota vieja
  const r3 = mergeDocumentState(
    { docId: 'd1', path: 'local:tp.pdf', name: 'tp.pdf', version: 4, updatedAt: '2026-11-28T10:12:00Z', deletedAt: '2026-11-28T10:12:00Z', text: '' },
    { docId: 'd1', path: 'local:tp.pdf', name: 'tp.pdf', version: 2, updatedAt: '2026-11-28T10:05:00Z', deletedAt: null, text: 'v2' }
  );
  assert.equal(r3.winner, 'local');
  assert.ok(r3.doc.deletedAt);

  // 4) Conflicto concurrente (misma versión, distinto contenido): gana el más reciente y se preserva copia de conflicto
  const r4 = mergeDocumentState(
    { docId: 'd1', path: 'local:tp.pdf', name: 'tp.pdf', version: 2, updatedAt: '2026-11-28T10:05:00Z', deletedAt: null, text: 'edicion local' },
    { docId: 'd1', path: 'local:tp.pdf', name: 'tp.pdf', version: 2, updatedAt: '2026-11-28T10:06:00Z', deletedAt: null, text: 'edicion remota' },
    { now: '2026-11-28T10:07:00.000Z' }
  );
  assert.equal(r4.winner, 'remote');
  assert.equal(r4.doc.version, 3);
  assert.equal(r4.doc.text, 'edicion remota');
  assert.ok(r4.conflictCopy);
  assert.equal(r4.conflictCopy.text, 'edicion local');
  assert.match(r4.conflictCopy.name, /conflicto/i);
  assert.notEqual(r4.conflictCopy.docId, r4.doc.docId);
});

test('Integración: cola atómica en documents-qr + syncNow con Drive appDataFolder, tombstones y changes.list', async () => {
  const indexedDB = createFakeIndexedDB();
  const storageMap = new Map();
  const driveFiles = new Map(); // id -> { id, name, content }
  let nextDriveId = 1;
  let changeCounter = 1;
  const changesLog = [];

  const mockFetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('/oauth2/v3/userinfo')) {
      return new Response(JSON.stringify({ email: 'docente@escuela.edu.ar', name: 'Docente Lab' }), { status: 200 });
    }
    if (u.includes('/changes/startPageToken')) {
      return new Response(JSON.stringify({ startPageToken: String(changeCounter) }), { status: 200 });
    }
    if (u.includes('/drive/v3/changes?')) {
      return new Response(JSON.stringify({ changes: changesLog.splice(0), newStartPageToken: String(++changeCounter) }), { status: 200 });
    }
    if (u.includes('/upload/drive/v3/files')) {
      const bodyStr = String(options.body || '');
      const parts = bodyStr.split(/(?:^|\r\n)--nexus_drive_[a-z0-9]+(?:--)?(?:\r\n|$)/).filter(p => p.includes('\r\n\r\n'));
      const parsePart = p => JSON.parse(p.split('\r\n\r\n').slice(1).join('\r\n\r\n').trim());
      const metaPart = parsePart(parts[0]);
      const dataPart = parsePart(parts[1]);
      const patchMatch = u.match(/\/files\/([^?]+)/);
      const id = options.method === 'PATCH' && patchMatch ? decodeURIComponent(patchMatch[1]) : 'file_' + (nextDriveId++);
      driveFiles.set(id, { id, name: metaPart.name, content: dataPart });
      return new Response(JSON.stringify({ id, name: metaPart.name, modifiedTime: new Date().toISOString() }), { status: 200 });
    }
    if (u.includes('/drive/v3/files?')) {
      const m = u.match(/q=([^&]+)/);
      const q = m ? decodeURIComponent(m[1]) : '';
      const nameMatch = q.match(/name = '([^']+)'/);
      const targetName = nameMatch ? nameMatch[1] : '';
      const found = [...driveFiles.values()].filter(f => f.name === targetName).map(f => ({ id: f.id, name: f.name }));
      return new Response(JSON.stringify({ files: found }), { status: 200 });
    }
    if (options.method === 'DELETE' && u.includes('/drive/v3/files/')) {
      const m = u.match(/\/files\/([^?]+)/);
      const id = decodeURIComponent(m[1]);
      if (!driveFiles.has(id)) return new Response('Not found', { status: 404 });
      driveFiles.delete(id);
      return new Response(null, { status: 204 });
    }
    if (u.includes('/drive/v3/files/') && u.includes('alt=media')) {
      const m = u.match(/\/files\/([^?]+)/);
      const id = decodeURIComponent(m[1]);
      const f = driveFiles.get(id);
      if (!f) return new Response('Not found', { status: 404 });
      return new Response(JSON.stringify(f.content), { status: 200 });
    }
    return new Response('Unhandled: ' + u, { status: 404 });
  };

  const env = loadEnv(
    ['core/security-ids.js', 'core/sync-outbox.js', 'core/sync-merge.js', 'core/sync-drive.js', 'core/qr.js', 'core/documents-qr.js'],
    { indexedDB, fetch: mockFetch }
  );

  const state = { docs: [], inventory: [], docIndexReady: false, docSyncing: false };
  const health = { documents: 'disponible', errors: [] };
  const ctx = {
    DOM: { querySelector: () => null, querySelectorAll: () => [], createElement: () => ({}) },
    $: () => null,
    $$: () => [],
    location: env.location,
    navigator: env.navigator,
    state,
    health,
    INSTALL_SCOPE: '%2Flaboratorio-universal%2F',
    DOC_DB: 'NEXUS_TEST_DOCS',
    DOC_STORE: 'documents',
    OUTBOX_STORE: 'sync_outbox',
    DOC_CACHE_VERSION: 4,
    DOC_MAX_BYTES: 16 * 1024 * 1024,
    DOC_MANIFEST_URL: './documents-manifest.json',
    DOC_FETCH_TIMEOUT: 5000,
    WEB_TIMEOUT: 5000,
    GOOGLE_DRIVE_CLIENT_ID: 'test-client-id.apps.googleusercontent.com',
    readJsonStorage: (k, fb) => (storageMap.has(k) ? JSON.parse(storageMap.get(k)) : fb),
    writeStorage: (k, v) => storageMap.set(k, String(v)),
    removeStorage: k => storageMap.delete(k),
    toast() {},
    showModal() {},
    hideModal() {},
    saveActivity() {},
    download() {},
    loadScript: async () => {},
    fetchTimeout: mockFetch,
    fetch: mockFetch,
    searchTerms: q => String(q || '').toLowerCase().split(/\s+/).filter(Boolean),
    termScore: () => 10
  };

  const docsMod = env.NexusDocumentsQr.createDocumentsQrModule(ctx);
  Object.assign(ctx, docsMod);
  ctx.syncOutbox = env.NexusSyncOutbox.createSyncOutboxModule(ctx);
  const driveMod = env.NexusSyncDrive.createDriveSyncModule(ctx);
  Object.assign(ctx, driveMod);

  // 1) Alta local: guarda en IndexedDB y encola UPSERT atómicamente en sync_outbox
  const doc = await ctx.indexDocument({
    name: 'protocolo-acidos.pdf',
    path: 'local:protocolo-acidos.pdf',
    type: 'PDF',
    size: 512,
    text: 'Protocolo de seguridad para ácido sulfúrico H2SO4'
  });
  assert.equal(doc.version, 1);
  assert.equal(doc.deletedAt, null);
  assert.equal(await ctx.syncOutbox.countPending(), 1);

  // 2) Sincronización con Drive: sube doc + manifest y vacía la cola
  driveMod._setAccessTokenForTest('fake-access-token');
  const sync1 = await driveMod.syncNow({ interactive: false, reason: 'manual' });
  assert.equal(sync1.ok, true);
  assert.equal(sync1.pushed, 1);
  assert.equal(sync1.backedUpCount, 1);
  assert.equal(await ctx.syncOutbox.countPending(), 0);

  // 3) Borrado local: escribe tombstone (version 2, deletedAt) y encola DELETE
  await ctx.deleteDocument('local:protocolo-acidos.pdf');
  assert.equal(state.docs.length, 0);
  assert.equal(await ctx.syncOutbox.countPending(), 1);

  const sync2 = await driveMod.syncNow({ interactive: false, reason: 'manual' });
  assert.equal(sync2.ok, true);
  assert.equal(sync2.pushed, 1);
  assert.equal(sync2.backedUpCount, 0);
  assert.equal(await ctx.syncOutbox.countPending(), 0);

  // 4) Al recargar índice local, el tombstone no aparece como documento activo
  await ctx.loadCachedDocumentIndex();
  assert.equal(state.docs.length, 0);

  // 5) Desconexión limpia mantiene documentos locales intactos
  await ctx.indexDocument({
    name: 'guia-balanza.pdf',
    path: 'local:guia-balanza.pdf',
    type: 'PDF',
    size: 200,
    text: 'Calibración de balanza analítica'
  });
  await driveMod.disconnectDrive();
  assert.equal(driveMod.getSyncMeta().connected, false);
  assert.equal(driveMod.getSyncMeta().hasToken, false);
  assert.equal(state.docs.length, 1);
});

test('CSP y Service Worker: permisos de Google Drive/GIS y regla NetworkOnly', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(cspMatch);
  const csp = cspMatch[1];
  assert.ok(csp.includes('https://accounts.google.com/gsi/client'));
  assert.ok(csp.includes('https://accounts.google.com'));
  assert.ok(csp.includes('https://www.googleapis.com'));
  assert.ok(csp.includes('https://oauth2.googleapis.com'));
  assert.ok(!/script-src[^;]*'unsafe-eval'/.test(csp));
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp));

  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert.ok(sw.includes('./core/sync-outbox.js'));
  assert.ok(sw.includes('./core/sync-drive.js'));
  assert.ok(sw.includes("url.hostname==='accounts.google.com'"));
  assert.ok(sw.includes("url.hostname==='oauth2.googleapis.com'"));
  assert.ok(sw.includes("url.hostname==='www.googleapis.com'"));

  // Validación de config.js: Client ID público válido de Google OAuth y sin Client Secret expuesto
  const cfgSrc = fs.readFileSync(path.join(ROOT, 'config.js'), 'utf8');
  const cfgEnv = loadEnv(['config.js']);
  assert.match(cfgEnv.NEXUS_CONFIG.googleDriveClientId, /^[0-9]+-[a-z0-9-]+\.apps\.googleusercontent\.com$/i);
  assert.doesNotMatch(cfgSrc, /GOCSPX-|client_secret|clientSecret/i);
});

test('HTTP 401 por token expirado: detiene reintento silencioso, no incrementa attempts y muestra Sesión expirada · Reconectar', async () => {
  const indexedDB = createFakeIndexedDB();
  const storageMap = new Map();
  const cardEl = { innerHTML: '' };
  const cloudEl = { dataset: {}, title: '', setAttribute() {} };

  const mockFetch = async () => new Response(JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }), { status: 401 });

  const env = loadEnv(
    ['core/security-ids.js', 'core/sync-outbox.js', 'core/sync-merge.js', 'core/sync-drive.js', 'core/qr.js', 'core/documents-qr.js'],
    { indexedDB, fetch: mockFetch }
  );

  const state = { docs: [], inventory: [], docIndexReady: false, docSyncing: false };
  const health = { documents: 'disponible', errors: [] };
  const ctx = {
    DOM: { querySelector: () => null, querySelectorAll: () => [], createElement: () => ({}) },
    $: sel => (sel === '#driveSyncBody' ? cardEl : sel === '#driveCloudIndicator' ? cloudEl : null),
    $$: () => [],
    location: env.location,
    navigator: env.navigator,
    state,
    health,
    INSTALL_SCOPE: '%2Flaboratorio-universal%2F',
    DOC_DB: 'NEXUS_TEST_401',
    DOC_STORE: 'documents',
    OUTBOX_STORE: 'sync_outbox',
    DOC_CACHE_VERSION: 4,
    DOC_MAX_BYTES: 16 * 1024 * 1024,
    DOC_MANIFEST_URL: './documents-manifest.json',
    DOC_FETCH_TIMEOUT: 5000,
    WEB_TIMEOUT: 5000,
    GOOGLE_DRIVE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
    readJsonStorage: (k, fb) => (storageMap.has(k) ? JSON.parse(storageMap.get(k)) : fb),
    writeStorage: (k, v) => storageMap.set(k, String(v)),
    removeStorage: k => storageMap.delete(k),
    toast() {},
    showModal() {},
    hideModal() {},
    saveActivity() {},
    download() {},
    loadScript: async () => {},
    fetchTimeout: mockFetch,
    fetch: mockFetch,
    searchTerms: q => String(q || '').toLowerCase().split(/\s+/).filter(Boolean),
    termScore: () => 10
  };

  Object.assign(ctx, env.NexusDocumentsQr.createDocumentsQrModule(ctx));
  ctx.syncOutbox = env.NexusSyncOutbox.createSyncOutboxModule(ctx);
  const driveMod = env.NexusSyncDrive.createDriveSyncModule(ctx);
  Object.assign(ctx, driveMod);

  // Encolamos un documento local
  await ctx.indexDocument({
    name: 'ensayo.pdf',
    path: 'local:ensayo.pdf',
    type: 'PDF',
    size: 120,
    text: 'Contenido local'
  });

  // Simulamos sesión previamente conectada cuyo token devuelve 401
  driveMod._setAccessTokenForTest('expired-token');
  storageMap.set('nexus_x_drive_sync_meta_v1', JSON.stringify({ connected: true, accountEmail: 'profe@escuela.edu.ar' }));

  const res = await driveMod.syncNow({ interactive: false, reason: 'auto' });
  assert.equal(res.ok, false);
  assert.equal(res.needsAuth, true);
  assert.equal(res.sessionExpired, true);
  assert.equal(driveMod.getSyncMeta().sessionExpired, true);
  assert.equal(driveMod.getSyncMeta().hasToken, false);

  // El intento en sync_outbox NO debe haberse incrementado como error de red
  const pending = await ctx.syncOutbox.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempts, 0);
  assert.equal(pending[0].nextRetryAt, 0);

  // La UI refleja claramente "Sesión expirada · Reconectar"
  assert.match(cardEl.innerHTML, /Sesión expirada · Reconectar/);
  assert.match(cardEl.innerHTML, /Reconectar sesión/);
  assert.match(cloudEl.title, /Sesión expirada · Reconectar/);
});

test('DELETE remoto en appDataFolder: elimina doc_<scope>_<docId>.json (ignorando 404), conserva tombstone en manifest y bloquea resurrección', async () => {
  const indexedDB = createFakeIndexedDB();
  const storageMap = new Map();
  const driveFiles = new Map();
  const deleteCalls = [];
  let nextDriveId = 1;

  const mockFetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('/oauth2/v3/userinfo')) {
      return new Response(JSON.stringify({ email: 'lab@escuela.edu.ar' }), { status: 200 });
    }
    if (u.includes('/changes/startPageToken')) {
      return new Response(JSON.stringify({ startPageToken: '1' }), { status: 200 });
    }
    if (u.includes('/drive/v3/changes?')) {
      return new Response(JSON.stringify({ changes: [], newStartPageToken: '2' }), { status: 200 });
    }
    if (options.method === 'DELETE' && u.includes('/drive/v3/files/')) {
      const m = u.match(/\/files\/([^?]+)/);
      const id = decodeURIComponent(m[1]);
      deleteCalls.push(id);
      if (!driveFiles.has(id)) return new Response('Not found', { status: 404 });
      driveFiles.delete(id);
      return new Response(null, { status: 204 });
    }
    if (u.includes('/upload/drive/v3/files')) {
      const bodyStr = String(options.body || '');
      const parts = bodyStr.split(/(?:^|\r\n)--nexus_drive_[a-z0-9]+(?:--)?(?:\r\n|$)/).filter(p => p.includes('\r\n\r\n'));
      const parsePart = p => JSON.parse(p.split('\r\n\r\n').slice(1).join('\r\n\r\n').trim());
      const metaPart = parsePart(parts[0]);
      const dataPart = parsePart(parts[1]);
      const patchMatch = u.match(/\/files\/([^?]+)/);
      const id = options.method === 'PATCH' && patchMatch ? decodeURIComponent(patchMatch[1]) : 'file_' + (nextDriveId++);
      driveFiles.set(id, { id, name: metaPart.name, content: dataPart });
      return new Response(JSON.stringify({ id, name: metaPart.name, modifiedTime: new Date().toISOString() }), { status: 200 });
    }
    if (u.includes('/drive/v3/files?')) {
      const m = u.match(/q=([^&]+)/);
      const q = m ? decodeURIComponent(m[1]) : '';
      const nameMatch = q.match(/name = '([^']+)'/);
      const targetName = nameMatch ? nameMatch[1] : '';
      const found = [...driveFiles.values()].filter(f => f.name === targetName).map(f => ({ id: f.id, name: f.name }));
      return new Response(JSON.stringify({ files: found }), { status: 200 });
    }
    if (u.includes('/drive/v3/files/') && u.includes('alt=media')) {
      const m = u.match(/\/files\/([^?]+)/);
      const id = decodeURIComponent(m[1]);
      const f = driveFiles.get(id);
      if (!f) return new Response('Not found', { status: 404 });
      return new Response(JSON.stringify(f.content), { status: 200 });
    }
    return new Response('Unhandled: ' + u, { status: 404 });
  };

  function makeDevice(dbName) {
    const devStorage = new Map();
    const env = loadEnv(
      ['core/security-ids.js', 'core/sync-outbox.js', 'core/sync-merge.js', 'core/sync-drive.js', 'core/qr.js', 'core/documents-qr.js'],
      { indexedDB, fetch: mockFetch }
    );
    const state = { docs: [], inventory: [], docIndexReady: false, docSyncing: false };
    const health = { documents: 'disponible', errors: [] };
    const ctx = {
      DOM: { querySelector: () => null, querySelectorAll: () => [], createElement: () => ({}) },
      $: () => null,
      $$: () => [],
      location: env.location,
      navigator: env.navigator,
      state,
      health,
      INSTALL_SCOPE: '%2Flaboratorio-universal%2F',
      DOC_DB: dbName,
      DOC_STORE: 'documents',
      OUTBOX_STORE: 'sync_outbox',
      DOC_CACHE_VERSION: 4,
      DOC_MAX_BYTES: 16 * 1024 * 1024,
      DOC_MANIFEST_URL: './documents-manifest.json',
      DOC_FETCH_TIMEOUT: 5000,
      WEB_TIMEOUT: 5000,
      GOOGLE_DRIVE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
      readJsonStorage: (k, fb) => (devStorage.has(k) ? JSON.parse(devStorage.get(k)) : fb),
      writeStorage: (k, v) => devStorage.set(k, String(v)),
      removeStorage: k => devStorage.delete(k),
      toast() {},
      showModal() {},
      hideModal() {},
      saveActivity() {},
      download() {},
      loadScript: async () => {},
      fetchTimeout: mockFetch,
      fetch: mockFetch,
      searchTerms: q => String(q || '').toLowerCase().split(/\s+/).filter(Boolean),
      termScore: () => 10
    };
    Object.assign(ctx, env.NexusDocumentsQr.createDocumentsQrModule(ctx));
    ctx.syncOutbox = env.NexusSyncOutbox.createSyncOutboxModule(ctx);
    const drive = env.NexusSyncDrive.createDriveSyncModule(ctx);
    Object.assign(ctx, drive);
    drive._setAccessTokenForTest('valid-token');
    return { ctx, state, drive };
  }

  // Dispositivo A crea y sube el documento
  const devA = makeDevice('NEXUS_DEV_A');
  const created = await devA.ctx.indexDocument({
    name: 'ficha-sodio.pdf',
    path: 'local:ficha-sodio.pdf',
    type: 'PDF',
    size: 300,
    text: 'Sodio metálico Na'
  });
  await devA.drive.syncNow({ interactive: false, reason: 'manual' });

  // Verificar que existe el archivo físico doc_<scope>_<docId>.json en appDataFolder
  const docFileEntry = [...driveFiles.values()].find(f => f.name.startsWith('doc_'));
  assert.ok(docFileEntry, 'El archivo físico del documento debe haberse subido a appDataFolder');
  const uploadedDocFileId = docFileEntry.id;

  // Dispositivo B (atrasado) sincroniza y recibe el documento (version 1)
  const devB = makeDevice('NEXUS_DEV_B');
  await devB.drive.syncNow({ interactive: false, reason: 'manual' });
  assert.equal(devB.state.docs.length, 1);

  // Dispositivo A elimina el documento y sincroniza
  await devA.ctx.deleteDocument('local:ficha-sodio.pdf');
  const delSync = await devA.drive.syncNow({ interactive: false, reason: 'manual' });
  assert.equal(delSync.ok, true);
  assert.equal(delSync.deletedRemote, 1);
  assert.deepEqual(deleteCalls, [uploadedDocFileId]);
  assert.equal(driveFiles.has(uploadedDocFileId), false, 'El archivo físico doc_*.json debe haberse eliminado de Drive');

  // El manifiesto conserva el tombstone (deletedAt != null y fileId: '')
  const manifestEntry = [...driveFiles.values()].find(f => f.name.startsWith('manifest_'));
  assert.ok(manifestEntry);
  const tombstoneMeta = manifestEntry.content.docs[created.docId];
  assert.ok(tombstoneMeta.deletedAt);
  assert.equal(tombstoneMeta.fileId, '');

  // Dispositivo B sincroniza después: recibe el tombstone desde manifest.json y NO revive el documento
  const syncB2 = await devB.drive.syncNow({ interactive: false, reason: 'manual' });
  assert.equal(syncB2.ok, true);
  assert.equal(devB.state.docs.length, 0);
  assert.equal(driveFiles.has(uploadedDocFileId), false);
});
