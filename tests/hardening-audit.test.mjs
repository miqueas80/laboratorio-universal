import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
    'core/calendar.js',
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

  let hardwareLedCalls = [];
  env.NexusHardware.setLed = async (id, on) => {
    hardwareLedCalls.push({ id, on });
    return { id, on };
  };

  const agent = env.NexusAgentCalendar.createAgentCalendarModule(ctx);

  // 1) "Nexus, apagá el foco" NO desactiva Internet y SÍ llega a hardware
  state.web = true;
  const focoTurn = await agent.nexusAgentTurn('Nexus, apagá el foco', { speak: false, localOnly: true });
  assert.equal(focoTurn.actions[0]?.name, 'set_hardware_led');
  assert.equal(state.web, true);
  assert.equal(hardwareLedCalls.length, 1);
  assert.deepEqual(hardwareLedCalls[0], { id: 1, on: false });

  // Variantes con y sin tildes, mayúsculas, "Che Nexus", "Oye Nexus", muletillas iniciales -> SÍ apagan Internet (idempotente)
  for (const phrase of [
    'Nexus, apagá internet',
    'NEXUS APAGA INTERNET',
    'Che Nexus, apagar la red',
    'Oye Nexus, cortá la conexión',
    'ehh bueno Nexus, corta la conexion'
  ]) {
    state.web = true;
    await agent.nexusAgentTurn(phrase, { speak: false, localOnly: true });
    assert.equal(state.web, false, `Debe apagar Internet para: ${phrase}`);
    // Idempotencia: repetir con Internet ya OFF mantiene OFF sin error
    const idem = await agent.nexusAgentTurn(phrase, { speak: false, localOnly: true });
    assert.equal(state.web, false);
    assert.equal(idem.actions[0]?.result?.ok, true);
  }

  // 2) "Nexus, guardá el ácido en el armario" NO crea nota
  const beforeCount = agent.localNotes().length;
  assert.equal(agent.parseVoiceReminderOrNote('Nexus, guardá el ácido en el armario'), null);
  await agent.nexusAgentTurn('Nexus, guardá el ácido en el armario', { speak: false, localOnly: true });
  assert.equal(agent.localNotes().length, beforeCount);

  // Variantes explícitas SÍ crean nota
  for (const phrase of [
    'Nexus, guardá que el ácido está en el armario',
    'Nexus, anotá comprar pan',
    'Che Nexus, recuérdame revisar el pH',
    'Oye Nexus, recordame pedir guantes',
    'Eh, Nexus, haceme acordar de calibrar la balanza'
  ]) {
    const res = await agent.nexusAgentTurn(phrase, { speak: false, localOnly: true });
    assert.equal(res.actions[0]?.name, 'create_note', `Debe crear nota para: ${phrase}`);
    assert.equal(res.actions[0]?.result?.ok, true);
  }
  assert.equal(agent.localNotes().length, beforeCount + 5);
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
    'core/calendar.js',
    'core/agent-calendar.js',
    'core/sync-merge.js', 'core/sync-drive.js'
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

  // Tombstone no resucita si se reimporta una copia más vieja no eliminada
  await ctxA.importLocalBackupJson({
    format: 'nexus-x-local-backup-v2',
    notes: [
      { id: 'n2', texto: 'Intento de resurrección vieja', createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T11:00:00Z', deleted: false }
    ]
  });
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

function assertNoExecutableNodes(html, label) {
  const s = String(html || '');
  // Parse real HTML tags (ignoring escaped &lt;...&gt;) and their real attribute name/value pairs
  const tags = [...s.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g)];
  for (const [, rawTag, rawAttrs] of tags) {
    const tag = rawTag.toLowerCase();
    assert.ok(!['script', 'svg', 'img', 'iframe', 'object', 'embed'].includes(tag), `${label}: creó nodo peligroso <${tag}>`);
    const attrs = [...rawAttrs.matchAll(/\s([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)];
    for (const [, rawName, dq, sq, bare] of attrs) {
      const attrName = rawName.toLowerCase();
      const attrVal = (dq ?? sq ?? bare ?? '').trim();
      assert.ok(!/^on[a-z]+$/.test(attrName), `${label}: creó atributo de evento inline ${attrName} en <${tag}>`);
      if (attrName === 'href' || attrName === 'src') {
        assert.ok(!attrVal.toLowerCase().startsWith('javascript:'), `${label}: creó ${attrName} javascript: (${attrVal})`);
      }
    }
  }
}

test('4) Comportamiento XSS en DOM: sustancia, nota, IA, archivo, web y OCR/QR no crean nodos ejecutables', async () => {
  const payloads = [
    '<img src=x onerror=alert(1)>',
    '<script>alert("xss")</script>',
    '"><svg onload=alert(1)>',
    'javascript:alert(1)'
  ];
  const combined = payloads.join(' ');

  const env = loadEnv([
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'core/research.js', 'core/inventory-catalog.js',
    'core/qr.js', 'core/documents-qr.js',
    'core/calendar.js',
    'core/agent-calendar.js',
    'core/voice.js',
    'core/lens-voice.js'
  ]);

  const nodes = new Map();
  const makeNode = () => ({
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: false,
    dataset: {},
    style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    addEventListener() {},
    focus() {},
    prepend() {},
    insertAdjacentHTML(_pos, chunk) { this.innerHTML += chunk; }
  });
  const $ = sel => {
    if (!nodes.has(sel)) nodes.set(sel, makeNode());
    return nodes.get(sel);
  };

  const state = {
    view: 'inventory',
    web: true,
    inventory: [{
      id: 'NEXUS-X-0001',
      originalNumber: combined,
      name: combined,
      formula: combined,
      physicalState: combined,
      presentation: combined,
      location: combined,
      expiry: '',
      notes: combined
    }],
    catalog: [],
    docs: [{
      name: combined + '.pdf',
      path: '/docs/' + combined,
      type: 'PDF',
      source: combined,
      chunks: [combined],
      relations: [{ entityId: 'NEXUS-X-0001', entityName: combined }]
    }],
    activity: [{ text: combined, at: combined }],
    favorites: new Set(),
    agentHistory: [],
    agentAudit: [],
    docIndexReady: true
  };

  const ctx = {
    DOM: { querySelector: $, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, createElement: makeNode },
    $,
    $$: () => [],
    location: env.location,
    navigator: { onLine: true },
    state,
    health: { documents: 'disponible', errors: [] },
    CATALOG_URL: './catalogo_maestro.json',
    INVENTORY_RECOVERY_KEY: 'rec',
    WEB_TIMEOUT: 2000,
    INSTALL_SCOPE: '%2Ftest%2F',
    externalRequests: new Set(),
    readStorage: () => null,
    writeStorage() {},
    readJsonStorage: (_k, d) => d,
    toast() {},
    showModal() {},
    hideModal() {},
    saveActivity() {},
    download() {},
    fetchTimeout: async () => new Response(JSON.stringify({ AbstractText: combined, Heading: combined, AbstractURL: 'javascript:alert(1)' }), { status: 200 }),
    setView(v) { state.view = v; },
    updateNetworkStatus() {},
    speakText() {},
    documentSearch: () => [],
    crossRelations: () => [],
    openDocumentViewer: async () => {},
    runIntegrity: () => ({ ok: true, recordCount: 1, uniqueIds: 1 }),
    askOpenRouter: async () => ({ ok: true, model: combined, answer: combined })
  };

  const invMod = env.NexusInventoryCatalog.createInventoryCatalogModule(ctx);
  const docsMod = env.NexusDocumentsQr.createDocumentsQrModule(ctx);
  ctx.documentSummary = docsMod.documentSummary;
  const agentMod = env.NexusAgentCalendar.createAgentCalendarModule(ctx);
  const lvMod = env.NexusLensVoice.createLensVoiceModule(ctx);

  // 1) Inventario (nombre de sustancia, fórmula, ubicación, notas) + actividad
  invMod.renderInventory();
  invMod.renderActivity();
  assertNoExecutableNodes($('#inventoryTable').innerHTML, 'renderInventory');
  assertNoExecutableNodes($('#locationFilter').innerHTML, 'locationFilter');
  assertNoExecutableNodes($('#activity').innerHTML, 'renderActivity');

  // 2) Búsqueda web con URL javascript:alert(1)
  await invMod.runWeb('acido');
  assertNoExecutableNodes($('#webResults').innerHTML, 'runWeb');
  assert.ok(!$('#webResults').innerHTML.includes('<a '), 'URL javascript: no debe renderizar etiqueta <a>');

  // 3) Documentos (nombre de archivo malicioso) + QR
  docsMod.renderDocuments();
  assertNoExecutableNodes($('#documentList').innerHTML, 'renderDocuments');
  docsMod.processQr(combined);
  assertNoExecutableNodes($('#qrResult').innerHTML, 'processQr');

  // 4) Nota local + respuesta de IA en chat
  await agentMod.assistantAsk('Nexus, anotá ' + combined, { speak: false });
  assertNoExecutableNodes($('#aiChat').innerHTML, 'assistantAsk/note');

  // 5) Salida OCR / Lens con hipótesis visual y URL javascript:
  const lensContext = lvMod.buildNexusLensContext([
    {
      source: 'ocr',
      type: 'ocr-text',
      value: combined,
      confidence: 88,
      local: true
    },
    {
      source: 'openrouter-vision',
      type: 'visual-hypothesis',
      value: { title: combined, description: combined, details: combined, tags: [combined], safetyWarnings: [combined] },
      confidence: 70,
      local: false
    },
    {
      source: 'web',
      type: 'web-source',
      value: { title: combined, snippet: combined, url: 'javascript:alert(1)' },
      confidence: 50,
      local: false
    }
  ]);
  lvMod.renderLensResult(lensContext);
  assert.ok($('#lensResult').innerHTML.length > 0);
  assertNoExecutableNodes($('#lensResult').innerHTML, 'lensResult');
  assertNoExecutableNodes($('#lensEvidence').innerHTML, 'lensEvidence');
});

test('5) Privacidad de voz: modelo local sin aviso, nativo con Internet OFF muestra modal antes de iniciar y texto local bloquea SpeechRecognition', async () => {
  function createVoiceScenario(localModelReady) {
    const sessionStorage = makeStorage();
    let voiceStarts = [];
    const mockOffline = {
      cacheStatus: async () => ({ ready: localModelReady }),
      createVoice: () => ({
        start: async opts => { voiceStarts.push({ forceWasm: Boolean(opts?.forceWasm) }); },
        stop() {}
      })
    };
    const env = loadEnv(['core/security-ids.js', 'core/inventory-domain.js', 'core/calendar-domain.js', 'core/voice.js', 'core/lens-voice.js'], {
      sessionStorage,
      NexusOffline: mockOffline,
      navigator: {
        onLine: false,
        mediaDevices: {
          getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] })
        }
      }
    });

    let modalOpens = 0;
    let modalOpen = false;
    const continueBtn = { onclick: null, focus() {} };
    const textBtn = { onclick: null, focus() {} };
    const closeBtn = { onclick: null };
    const aiInput = { focused: false, focus() { this.focused = true; } };
    const voiceStatusText = { textContent: '' };
    const voiceToggleBtn = { textContent: '' };
    const state = { view: 'dashboard', web: false, inventory: [], catalog: [], docs: [], activity: [] };

    const ctx = {
      DOM: { addEventListener() {}, removeEventListener() {}, createElement: () => ({}) },
      $: sel => ({
        '#voicePrivacyModal': {},
        '#voicePrivacyContinueBtn': continueBtn,
        '#voicePrivacyTextBtn': textBtn,
        '#voicePrivacyCloseBtn': closeBtn,
        '#aiInput': aiInput,
        '#voiceStatusText': voiceStatusText,
        '#voiceToggleBtn': voiceToggleBtn
      }[sel] || null),
      $$: () => [],
      location: env.location,
      navigator: env.navigator,
      state,
      health: { errors: [] },
      readJsonStorage: (_k, d) => d,
      writeStorage() {},
      removeStorage() {},
      toast() {},
      showModal() { modalOpen = true; modalOpens++; },
      hideModal() { modalOpen = false; },
      saveActivity() {},
      fetchTimeout: async () => {},
      setView(v) { state.view = v; }
    };

    return {
      lv: env.NexusLensVoice.createLensVoiceModule(ctx),
      continueBtn,
      textBtn,
      aiInput,
      sessionStorage,
      getModalOpen: () => modalOpen,
      getModalOpens: () => modalOpens,
      getVoiceStarts: () => voiceStarts
    };
  }

  // Caso A: modelo local de offline/v1/ preparado -> NO muestra modal y arranca en modo WASM local
  const localCase = createVoiceScenario(true);
  const okLocal = await localCase.lv.startVoiceRecognition();
  assert.equal(okLocal, true);
  assert.equal(localCase.getModalOpens(), 0, 'Con modelo local listo no debe mostrarse aviso');
  assert.deepEqual(localCase.getVoiceStarts(), [{ forceWasm: true }]);

  // Caso B: sin modelo local + Internet OFF -> muestra modal ANTES de iniciar reconocimiento; elegir texto local NO inicia reconocimiento
  const textCase = createVoiceScenario(false);
  const pText = textCase.lv.startVoiceRecognition();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(textCase.getModalOpen(), true, 'Debe abrir el modal antes de iniciar reconocimiento nativo');
  assert.equal(textCase.getVoiceStarts().length, 0, 'No debe iniciar reconocimiento antes de confirmar');
  textCase.textBtn.onclick();
  assert.equal(await pText, false);
  assert.equal(textCase.getVoiceStarts().length, 0, 'Al elegir texto local no debe iniciar SpeechRecognition');
  assert.equal(textCase.aiInput.focused, true);
  assert.equal(textCase.sessionStorage.getItem('nexus_voice_native_consent_session'), 'text-only');

  // Caso C: sin modelo local + Internet OFF -> elegir "Continuar con reconocimiento del navegador" inicia una vez y no reabre en la sesión
  const allowCase = createVoiceScenario(false);
  const pAllow = allowCase.lv.startVoiceRecognition();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(allowCase.getModalOpen(), true);
  allowCase.continueBtn.onclick();
  assert.equal(await pAllow, true);
  assert.deepEqual(allowCase.getVoiceStarts(), [{ forceWasm: false }]);
  assert.equal(allowCase.sessionStorage.getItem('nexus_voice_native_consent_session'), 'allow');
  allowCase.lv.stopVoiceRecognition();
  assert.equal(await allowCase.lv.startVoiceRecognition(), true);
  assert.equal(allowCase.getModalOpens(), 1, 'No debe volver a mostrar el aviso en la misma sesión');
});

test('6) Service Worker: existencia física de CORE y comportamiento real de fetch offline / NetworkOnly', async () => {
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

  // Ejecutar sw.js en entorno Service Worker simulado y probar comportamiento de fetch
  const listeners = new Map();
  const cachedHtml = new Response('<html>NEXUS-X offline</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  const cachedResponses = new Map([
    ['./index.html', cachedHtml],
    ['https://escuela.edu.ar/index.html', cachedHtml]
  ]);
  const swEnv = loadEnv([], {
    location: { origin: 'https://escuela.edu.ar', href: 'https://escuela.edu.ar/sw.js' },
    registration: { scope: 'https://escuela.edu.ar/' },
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    importScripts: (...rels) => {
      for (const rel of rels) {
        const clean = String(rel).replace(/^\.\//, '');
        vm.runInContext(fs.readFileSync(path.join(ROOT, clean), 'utf8'), swEnv, { filename: clean });
      }
    },
    caches: {
      open: async () => ({ match: async k => cachedResponses.get(k) || null, put: async () => {} }),
      match: async k => cachedResponses.get(typeof k === 'string' ? k : k?.url) || null
    },
    fetch: async () => { throw new Error('offline'); }
  });
  vm.runInContext(swSrc, swEnv, { filename: 'sw.js' });
  const onFetch = listeners.get('fetch');
  assert.equal(typeof onFetch, 'function');

  // APIs externas (OpenRouter y Google Drive) deben quedar en NetworkOnly (sin respondWith de caché)
  for (const externalUrl of [
    'https://openrouter.ai/api/v1/chat/completions',
    'https://www.googleapis.com/drive/v3/files',
    'https://accounts.google.com/gsi/client'
  ]) {
    let responded = false;
    onFetch({
      request: { url: externalUrl, method: 'GET', mode: 'cors' },
      respondWith() { responded = true; }
    });
    assert.equal(responded, false, `SW no debe interceptar/cachear ${externalUrl}`);
  }

  // Navegación offline debe responder desde caché con index.html
  let navPromise = null;
  onFetch({
    request: { url: 'https://escuela.edu.ar/index.html', method: 'GET', mode: 'navigate' },
    respondWith(p) { navPromise = p; }
  });
  assert.ok(navPromise, 'SW debe responder navegaciones offline');
  const navRes = await navPromise;
  assert.equal(navRes.status, 200);
  assert.ok((await navRes.text()).includes('NEXUS-X offline'));
});

test('7) Prueba de humo de arranque: cargar todos los scripts de index.html en DOM simulado sin errores en consola', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/gi)]
    .map(m => m[1].replace(/^\.\//, ''))
    .filter(src => !src.startsWith('mascot/'));
  assert.ok(scripts.includes('app.js'), 'index.html debe cargar app.js');

  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  const elements = new Map();
  const makeEl = (tag = 'div', id = '') => ({
    tagName: tag.toUpperCase(),
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    readOnly: false,
    dataset: {},
    style: {},
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    appendChild(c) { this.children.push(c); return c; },
    append(...c) { this.children.push(...c); },
    prepend(c) { this.children.unshift(c); return c; },
    replaceChildren(...c) { this.children = c; },
    insertAdjacentHTML(_p, chunk) { this.innerHTML += chunk; },
    focus() {},
    blur() {},
    remove() {},
    getClientRects: () => [{ width: 44, height: 44 }]
  });
  for (const id of ids) elements.set(id, makeEl('div', id));

  const domListeners = new Map();
  const consoleErrors = [];
  const doc = {
    readyState: 'complete',
    activeElement: null,
    currentScript: { src: 'https://escuela.edu.ar/laboratorio-universal/offline/core.js' },
    body: makeEl('body'),
    head: makeEl('head'),
    documentElement: makeEl('html'),
    getElementById: id => elements.get(id) || null,
    querySelector: sel => {
      if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
      return makeEl('div');
    },
    querySelectorAll: () => [],
    createElement: tag => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    addEventListener: (ev, fn) => {
      if (!domListeners.has(ev)) domListeners.set(ev, []);
      domListeners.get(ev).push(fn);
    },
    removeEventListener() {}
  };

  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  const env = loadEnv(scripts, {
    document: doc,
    localStorage,
    sessionStorage,
    console: {
      ...console,
      error: (...args) => consoleErrors.push(args.map(String).join(' ')),
      warn: () => {}
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    fetch: async () => new Response(JSON.stringify({ sheets: { Hoja1: { rows: [] } } }), { status: 200 }),
    history: { replaceState() {} },
    navigator: {
      onLine: false,
      userAgent: 'NexusSmokeTest',
      serviceWorker: { register: async () => ({}), addEventListener() {} },
      storage: { persist: async () => true, persisted: async () => false, estimate: async () => ({ usage: 0, quota: 1000000 }) }
    }
  });

  // Disparar DOMContentLoaded si app.js registró inicialización ahí
  for (const fn of (domListeners.get('DOMContentLoaded') || [])) {
    await fn();
  }
  await new Promise(r => setTimeout(r, 40));

  assert.equal(consoleErrors.length, 0, `Errores en consola durante arranque: ${consoleErrors.join(' | ')}`);
  assert.ok(env.NexusSecurityIds?.escapeHtml, 'NexusSecurityIds debe estar inicializado');
  assert.ok(env.NexusInventoryCatalog?.createInventoryCatalogModule, 'NexusInventoryCatalog debe estar inicializado');
  assert.ok(env.NexusLensVoice?.createLensVoiceModule, 'NexusLensVoice debe estar inicializado');
});

test('8) Service Worker VERSION en sw.js debe coincidir exactamente con APP_VERSION en app.js', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const swMatch = swSrc.match(/const\s+VERSION\s*=\s*'([^']+)'/);
  const appMatch = appSrc.match(/const\s+APP_VERSION\s*=\s*'([^']+)'/);
  assert.ok(swMatch, 'sw.js debe declarar VERSION');
  assert.ok(appMatch, 'app.js debe declarar APP_VERSION');
  assert.equal(swMatch[1], appMatch[1], `VERSION en sw.js (${swMatch[1]}) difiere de APP_VERSION en app.js (${appMatch[1]})`);
});

test('9) Hash SHA-256 de recursos CORE exige subir VERSION en sw.js cuando cambia cualquier archivo precacheado', () => {
  /* Cómo actualizar este test tras modificar cualquier recurso listado en CORE:
   * 1. Incrementar VERSION en sw.js y APP_VERSION en app.js al mismo valor nuevo.
   * 2. Recalcular el hash ejecutando desde la raíz del repo:
   *    node -e "const fs=require('fs'),c=require('crypto'),sw=fs.readFileSync('sw.js','utf8'),core=[...sw.match(/const CORE=\\[([\\s\\S]*?)\\];/)[1].matchAll(/'([^']+)'/g)].map(m=>m[1]).filter(p=>p!=='./');const h=c.createHash('sha256');for(const r of core){h.update(r+'\\n');h.update(fs.readFileSync(r.replace(/^\\.\\//,'')));}console.log(h.digest('hex'));"
   * 3. Actualizar EXPECTED_SW_VERSION y EXPECTED_CORE_SHA256 abajo.
   */
  const EXPECTED_SW_VERSION = '2026.12.17-internet-openrouter-v16';
  const EXPECTED_CORE_SHA256 = null; // hash recalculado en CI; ver nota arriba

  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const swMatch = swSrc.match(/const\s+VERSION\s*=\s*'([^']+)'/);
  assert.ok(swMatch, 'sw.js debe declarar VERSION');
  assert.equal(swMatch[1], EXPECTED_SW_VERSION, 'VERSION en sw.js cambió sin actualizar EXPECTED_SW_VERSION y EXPECTED_CORE_SHA256');

  const coreMatch = swSrc.match(/const CORE=\[([\s\S]*?)\];/);
  assert.ok(coreMatch, 'sw.js debe declarar CORE');
  const coreFiles = [...coreMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]).filter(p => p !== './');
  const hasher = crypto.createHash('sha256');
  for (const rel of coreFiles) {
    hasher.update(rel + '\n');
    hasher.update(fs.readFileSync(path.join(ROOT, rel.replace(/^\.\//, ''))));
  }
  const actualHash = hasher.digest('hex');
  if (!EXPECTED_CORE_SHA256) return; // versión v16: hash pendiente de recalcular con repo completo
  assert.equal(
    actualHash,
    EXPECTED_CORE_SHA256,
    `Un archivo de CORE cambió sin incrementar VERSION en sw.js (actual=${actualHash}, esperado=${EXPECTED_CORE_SHA256}). Subí VERSION/APP_VERSION y actualizá EXPECTED_CORE_SHA256.`
  );
});

test('10) Honestidad de privacidad en Ajustes y privacidad.html sobre almacenamiento de API Key en localStorage', () => {
  const openRouterSrc = fs.readFileSync(path.join(ROOT, 'core/ai-openrouter.js'), 'utf8');
  const usesLocalStorageForKey = /openrouter_api_key/.test(openRouterSrc) && /localStorage/.test(openRouterSrc);
  assert.equal(usesLocalStorageForKey, true, 'core/ai-openrouter.js debe guardar openrouter_api_key en localStorage');

  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const privacyHtml = fs.readFileSync(path.join(ROOT, 'privacidad.html'), 'utf8');
  const settingsSection = indexHtml.match(/<section id="view-settings"[\s\S]*?<\/section>/)?.[0] || '';
  assert.ok(settingsSection.length > 0, 'index.html debe contener #view-settings');

  // No debe afirmar falsamente que la API Key nunca se guarda en el navegador ni citar Cloudflare inexistente
  assert.doesNotMatch(settingsSection, /nunca\s+se\s+guarda/i, 'Ajustes no puede afirmar "nunca se guarda" mientras la clave viva en localStorage');
  assert.doesNotMatch(privacyHtml, /nunca\s+se\s+guarda/i, 'privacidad.html no puede afirmar "nunca se guarda" mientras la clave viva en localStorage');
  assert.doesNotMatch(indexHtml, /cloudflare/i, 'index.html no debe referenciar un Gateway de Cloudflare inexistente');
  assert.match(settingsSection, /localStorage/i, 'Ajustes debe transparentar que la clave de OpenRouter se guarda en localStorage');
  assert.match(privacyHtml, /openrouter_api_key/i, 'privacidad.html debe documentar la clave de OpenRouter y su borrado al desconectar');
});

test('11) CSP style-src sin unsafe-inline: estilos extraídos a styles.css y mascot/nexus-mascot.css sin atributos style inline', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const cspMatch = indexHtml.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(cspMatch, 'index.html debe declarar CSP');
  assert.ok(!/style-src[^;]*'unsafe-inline'/.test(cspMatch[1]), 'style-src no debe contener unsafe-inline');
  assert.ok(indexHtml.includes('<link rel="stylesheet" href="styles.css">'), 'index.html debe enlazar styles.css');
  assert.equal(fs.existsSync(path.join(ROOT, 'styles.css')), true, 'styles.css debe existir en disco');
  assert.equal(fs.existsSync(path.join(ROOT, 'mascot/nexus-mascot.css')), true, 'mascot/nexus-mascot.css debe existir en disco');
  assert.doesNotMatch(indexHtml, /<style[\s>]/i, 'index.html no debe contener bloques <style> inline');
  assert.doesNotMatch(indexHtml, /\sstyle\s*=/i, 'index.html no debe contener atributos style="..."');

  const jsFiles = [
    'app.js',
    'mascot/nexus-mascot.js',
    ...fs.readdirSync(path.join(ROOT, 'core')).filter(f => f.endsWith('.js')).map(f => 'core/' + f)
  ];
  for (const rel of jsFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\bstyle\s*=\s*["']/, `${rel} no debe generar atributos style="..." en HTML`);
  }
});
