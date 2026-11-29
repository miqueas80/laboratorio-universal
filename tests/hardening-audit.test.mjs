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
    Event,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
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

function makeStorage() {
  const map = new Map();
  return {
    map,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k)
  };
}

test('1 y 2) Prevención de falsos positivos en voz: red/foco y notas/movimiento físico de inventario', async () => {
  const env = loadEnv([
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'offline/voice-language.js',
    'hardware/bridge.js',
    'core/agent-calendar.js'
  ]);

  const storage = makeStorage();
  const state = {
    view: 'ai',
    web: true,
    inventory: [],
    docs: [],
    activity: [],
    agentHistory: [],
    agentAudit: [],
    docIndexReady: true
  };
  const ctx = {
    $: () => ({ textContent: '', innerHTML: '', value: '', hidden: true, classList: { toggle() {}, add() {}, remove() {} }, focus() {}, setAttribute() {} }),
    $$: () => [],
    navigator: { onLine: true },
    state,
    health: { documents: 'disponible', errors: [] },
    externalRequests: new Set(),
    writeStorage: (k, v) => storage.setItem(k, v),
    readJsonStorage: (k, d) => (storage.map.has(k) ? JSON.parse(storage.map.get(k)) : d),
    toast() {},
    showModal() {},
    saveActivity() {},
    setView(v) { state.view = v; },
    updateNetworkStatus() {},
    speakText() {},
    searchLocal: () => [],
    documentSearch: () => [],
    renderDocuments() {},
    documentSummary: () => '',
    openDocumentViewer: async () => {},
    runIntegrity: () => ({ ok: true, recordCount: 0, uniqueIds: 0 })
  };

  const agent = env.NexusAgentCalendar.createAgentCalendarModule(ctx);

  // 1) "Nexus, apagá el foco" / "Nexus, apagá foco 1" NO desactiva Internet
  state.web = true;
  const focoPlan = agent.fastAgentPlan('Nexus, apagá el foco');
  assert.notEqual(focoPlan?.action, 'toggle_web');
  const foco1Plan = agent.fastAgentPlan('Nexus, apagá foco 1');
  assert.equal(foco1Plan?.action, 'set_hardware_led');
  assert.equal(state.web, true);

  // "Nexus, apagá internet" y "Nexus, apagá la red" SÍ desactivan Internet
  await agent.nexusAgentTurn('Nexus, apagá internet', { speak: false, localOnly: true });
  assert.equal(state.web, false);
  state.web = true;
  await agent.nexusAgentTurn('Nexus, apagá la red', { speak: false, localOnly: true });
  assert.equal(state.web, false);

  // 2) "Nexus, guardá el ácido en el armario" NO se clasifica como nota
  assert.equal(agent.parseVoiceReminderOrNote('Nexus, guardá el ácido en el armario'), null);

  // "Nexus, guardá que el ácido está en el armario" y "Nexus, anotá comprar pan" SÍ crean nota
  const n1 = await agent.nexusAgentTurn('Nexus, guardá que el ácido está en el armario', { speak: false, localOnly: true });
  assert.equal(n1.actions[0]?.name, 'create_note');
  assert.equal(n1.actions[0]?.result?.ok, true);

  const n2 = await agent.nexusAgentTurn('Nexus, anotá comprar pan', { speak: false, localOnly: true });
  assert.equal(n2.actions[0]?.name, 'create_note');
  assert.equal(agent.localNotes().length, 2);
});

test('3) nexus_x_notes_v1: exportación JSON, importación con fusión por updatedAt/deleted y Drive con INSTALL_SCOPE', async () => {
  const driveFiles = new Map();
  let nextId = 1;
  const mockFetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('/oauth2/v3/userinfo')) return new Response(JSON.stringify({ email: 'lab@escuela.edu.ar' }), { status: 200 });
    if (u.includes('/changes/startPageToken')) return new Response(JSON.stringify({ startPageToken: '1' }), { status: 200 });
    if (u.includes('/drive/v3/changes?')) return new Response(JSON.stringify({ changes: [], newStartPageToken: '2' }), { status: 200 });
    if (u.includes('/upload/drive/v3/files')) {
      const bodyStr = String(options.body || '');
      const parts = bodyStr.split(/(?:^|\r\n)--nexus_drive_[a-z0-9]+(?:--)?(?:\r\n|$)/).filter(p => p.includes('\r\n\r\n'));
      const parsePart = p => JSON.parse(p.split('\r\n\r\n').slice(1).join('\r\n\r\n').trim());
      const metaPart = parsePart(parts[0]);
      const dataPart = parsePart(parts[1]);
      const patchMatch = u.match(/\/files\/([^?]+)/);
      const id = options.method === 'PATCH' && patchMatch ? decodeURIComponent(patchMatch[1]) : 'f_' + (nextId++);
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
    return new Response('not found', { status: 404 });
  };

  const env = loadEnv([
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'core/agent-calendar.js',
    'core/sync-drive.js'
  ], { fetch: mockFetch });

  const storageA = makeStorage();
  const storageB = makeStorage();

  function makeScopeCtx(scopeId, storage) {
    const state = { view: 'documents', web: true, inventory: [], docs: [], activity: [], agentHistory: [], agentAudit: [] };
    const ctx = {
      DOM: { querySelector: () => null, querySelectorAll: () => [], createElement: () => ({}) },
      $: () => null,
      $$: () => [],
      location: env.location,
      navigator: { onLine: true },
      state,
      health: { documents: 'disponible', errors: [] },
      INSTALL_SCOPE: scopeId,
      externalRequests: new Set(),
      writeStorage: (k, v) => storage.setItem(scopeId + ':' + k, v),
      readJsonStorage: (k, d) => (storage.map.has(scopeId + ':' + k) ? JSON.parse(storage.map.get(scopeId + ':' + k)) : d),
      removeStorage: k => storage.removeItem(scopeId + ':' + k),
      toast() {},
      showModal() {},
      saveActivity() {},
      download() {},
      setView() {},
      updateNetworkStatus() {},
      speakText() {},
      searchLocal: () => [],
      documentSearch: () => [],
      renderDocuments() {},
      documentSummary: () => '',
      openDocumentViewer: async () => {},
      runIntegrity: () => ({ ok: true, recordCount: 0, uniqueIds: 0 }),
      getAllDocsWithTombstones: async () => [],
      applyRemoteDocument: async () => {},
      loadCachedDocumentIndex: async () => {},
      syncOutbox: { listDue: async () => [], countPending: async () => 0, acknowledge: async () => 0 },
      fetch: mockFetch
    };
    Object.assign(ctx, env.NexusAgentCalendar.createAgentCalendarModule(ctx));
    Object.assign(ctx, env.NexusSyncDrive.createDriveSyncModule(ctx));
    ctx._setAccessTokenForTest('tok-notes');
    return ctx;
  }

  const ctxA = makeScopeCtx('%2Flab-a%2F', storageA);
  const ctxB = makeScopeCtx('%2Flab-b%2F', storageB);

  ctxA.saveLocalNotes([
    { id: 'n1', texto: 'Nota vieja', createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T10:00:00Z', deleted: false },
    { id: 'n2', texto: 'Nota a borrar', createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T10:00:00Z', deleted: false }
  ]);

  // Exportación JSON incluye notas con esquema versionado
  const exported = await ctxA.downloadLocalBackupJson();
  assert.equal(exported.format, 'nexus-x-local-backup-v2');
  assert.equal(exported.notes.length, 2);

  // Importación fusiona por updatedAt más reciente y propaga deleted: true
  const importRes = await ctxA.importLocalBackupJson({
    format: 'nexus-x-local-backup-v2',
    notes: [
      { id: 'n1', texto: 'Nota actualizada', createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T12:00:00Z', deleted: false },
      { id: 'n2', texto: 'Nota a borrar', createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T13:00:00Z', deleted: true },
      { id: 'n3', texto: 'Nota nueva importada', createdAt: '2026-11-28T11:00:00Z', updatedAt: '2026-11-28T11:00:00Z', deleted: false }
    ]
  });
  assert.equal(importRes.ok, true);
  assert.equal(importRes.activeNotes, 2);
  assert.equal(ctxA.localNotes().find(n => n.id === 'n1').texto, 'Nota actualizada');
  assert.equal(ctxA.localNotes().find(n => n.id === 'n2'), undefined);
  assert.equal(ctxA.allLocalNotesWithTombstones().find(n => n.id === 'n2').deleted, true);

  // Sincronización en Drive crea notes_<scopeA>.json sin contaminar scopeB
  const syncA = await ctxA.syncNow({ interactive: false, reason: 'manual' });
  assert.equal(syncA.ok, true);
  assert.equal(syncA.notesSynced, 2);
  const syncB = await ctxB.syncNow({ interactive: false, reason: 'manual' });
  assert.equal(syncB.ok, true);
  assert.equal(ctxB.localNotes().length, 0);
});

test('4) Escape/sanitización XSS en salidas de IA, OCR/Lens, actividad y documentos', () => {
  const env = loadEnv(['core/security-ids.js']);
  const { escapeHtml } = env.NexusSecurityIds;
  const payloads = [
    '<img src=x onerror=alert(1)>',
    '<script>alert("xss")</script>',
    '" onclick="alert(1)" data-x=\''
  ];
  for (const p of payloads) {
    const out = escapeHtml(p);
    assert.ok(!out.includes('<script'), 'No debe contener <script sin escapar');
    assert.ok(!out.includes('<img'), 'No debe contener <img sin escapar');
    assert.ok(!out.includes('"'), 'No debe contener comillas dobles sin escapar en atributos');
    assert.ok(!out.includes("'"), 'No debe contener comillas simples sin escapar en atributos');
  }
});

test('5) Aviso modal de privacidad de voz con Internet OFF y persistencia solo por sesión', async () => {
  const sessionStorage = makeStorage();
  const env = loadEnv(['core/security-ids.js', 'core/inventory-domain.js', 'core/calendar-domain.js', 'core/lens-voice.js'], { sessionStorage });

  let modalOpen = false;
  const continueBtn = { onclick: null, focus() {} };
  const textBtn = { onclick: null, focus() {} };
  const closeBtn = { onclick: null };
  const aiInput = { focused: false, focus() { this.focused = true; } };
  const state = { view: 'dashboard', web: false, inventory: [], catalog: [], docs: [], activity: [] };

  const ctx = {
    DOM: { addEventListener() {}, removeEventListener() {}, createElement: () => ({}) },
    $: sel => ({
      '#voicePrivacyModal': {},
      '#voicePrivacyContinueBtn': continueBtn,
      '#voicePrivacyTextBtn': textBtn,
      '#voicePrivacyCloseBtn': closeBtn,
      '#aiInput': aiInput
    }[sel] || null),
    $$: () => [],
    location: env.location,
    navigator: { onLine: false },
    state,
    health: { errors: [] },
    readJsonStorage: (_k, d) => d,
    writeStorage() {},
    toast() {},
    showModal() { modalOpen = true; },
    hideModal() { modalOpen = false; },
    saveActivity() {},
    fetchTimeout: async () => {},
    setView(v) { state.view = v; }
  };

  const lv = env.NexusLensVoice.createLensVoiceModule(ctx);

  // Internet OFF -> abre modal; usuario elige "Usar texto 100 % local"
  const p1 = lv.confirmNativeVoicePrivacy();
  assert.equal(modalOpen, true);
  textBtn.onclick();
  assert.equal(await p1, false);
  assert.equal(modalOpen, false);
  assert.equal(aiInput.focused, true);
  assert.equal(sessionStorage.getItem('nexus_voice_native_consent_session'), 'text-only');

  // En la misma sesión no vuelve a abrir el modal
  const r2 = await lv.confirmNativeVoicePrivacy();
  assert.equal(r2, false);
  assert.equal(modalOpen, false);
});

test('6) Service Worker: existencia física en disco de todo CORE, navegación offline y NetworkOnly', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const m = swSrc.match(/const CORE=\[([\s\S]*?)\];/);
  assert.ok(m, 'sw.js debe declarar CORE');
  const core = [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]);
  assert.ok(core.length >= 45);

  for (const rel of core) {
    if (rel === './') continue;
    const diskPath = path.join(ROOT, rel.replace(/^\.\//, ''));
    assert.equal(fs.existsSync(diskPath), true, `Falta en disco recurso precacheado: ${rel}`);
  }

  // NetworkOnly explícito para Google Drive / OAuth y OpenRouter
  assert.ok(swSrc.includes("url.hostname==='openrouter.ai'"));
  assert.ok(swSrc.includes("url.hostname==='www.googleapis.com'"));
  assert.ok(swSrc.includes("url.hostname==='accounts.google.com'"));
  // Navegación offline soporta privacidad.html e index.html
  assert.ok(swSrc.includes("clean.pathname.endsWith('.html')"));
});
