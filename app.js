(() => {
'use strict';
const DOM = globalThis.document;
if (!DOM || typeof DOM.querySelector !== 'function') throw new Error('NEXUS-X requiere un entorno de navegador con DOM.');

const INSTALL_SCOPE = encodeURIComponent(new URL('./', location.href).pathname);
const STORE_PREFIX = 'nexus-x-institutional:' + INSTALL_SCOPE + ':';
const APP_VERSION = '2026.12.17-internet-openrouter-v16';

const { canonicalId, validId, qrExtractId, normalizeLensNexusCode } = globalThis.NexusSecurityIds || (() => { throw new Error('Falta core/security-ids.js'); })();
const { validateInventory, normalizeRecord, commitInventorySnapshot, restoreInventorySnapshot } = globalThis.NexusInventoryDomain || (() => { throw new Error('Falta core/inventory-domain.js'); })();
const { resolveNaturalCalendarDate, parseNaturalCalendarDraft } = globalThis.NexusCalendarDomain || (() => { throw new Error('Falta core/calendar-domain.js'); })();

const ctx = globalThis.NexusInstitutionalContext.createInstitutionalContext({
 DOM,
 location,
 localStorage,
 navigator,
 config: globalThis.NEXUS_CONFIG || {},
 installScope: INSTALL_SCOPE,
 storePrefix: STORE_PREFIX,
 appVersion: APP_VERSION
});

const {
 $, $$, state, health, installationStore, DB_KEY, DOC_DB, DOC_STORE,
 INVENTORY_RECOVERY_KEY, MASTER_URL,
 readStorage, readStorageStrict, writeStorage, readJsonStorage, toast, hideModal,
 initAccessibility, updateNetworkStatus, saveActivity, download,
 fetchTimeout, setView, renderRepoLabel, bindCrossTabSync
} = ctx;

function saveInventory(records = state.inventory, { backup = false } = {}) {
 try {
  validateInventory(records,null);
  const committed = commitInventorySnapshot({
   records,
   expectedRaw: state.inventoryRaw ?? null,
   readOnly: state.inventoryReadOnly,
   backup,
   readStorage: readStorageStrict,
   writeStorage,
   dbKey: DB_KEY,
   recoveryKey: INVENTORY_RECOVERY_KEY
  });
  state.inventory = committed.records;
  state.inventoryRaw = committed.raw;
  state.inventoryError = '';
  return true;
 } catch (e) {
  state.inventoryError = e.message;
  toast('No se guardó: ' + e.message);
  return false;
 }
}

async function loadMaster({ restore = false } = {}) {
 let raw;
 try {
  raw = readStorageStrict(DB_KEY);
 } catch (e) {
  // Sin lectura confiable no se instala una base vacía ni se pisa nada.
  state.inventoryReadOnly = true;
  state.inventoryError = 'No se pudo leer el inventario local; no se modificó ningún dato. ' + e.message;
  health.errors.push({ domain: 'Inventory', message: state.inventoryError });
  toast(state.inventoryError);
  renderAll();
  return false;
 }
 state.inventoryRaw = raw;
 state.inventoryReadOnly = health.storage === 'error';
 if (raw !== null && !restore) {
  try {
   const cached = JSON.parse(raw);
   validateInventory(cached,null);
   state.inventory = cached;
   saveActivity('Inventario local recuperado y validado');
   renderAll();
   return true;
  } catch (e) {
   state.inventoryReadOnly = true;
   state.inventoryError = 'Datos locales no válidos; se preservaron sin sobrescribir. ' + e.message;
   toast(state.inventoryError);
  }
 }
 try {
  const res = await fetchTimeout(MASTER_URL, { cache: 'no-store' }, 8000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data.records)) throw new Error('Base maestra inválida');
  const recs = data.records.map(normalizeRecord);
  validateInventory(recs,null);
  if (restore) {
   state.inventoryReadOnly = false;
   if (!saveInventory(recs, { backup: true })) return false;
   saveActivity('Base maestra restaurada; copia anterior disponible');
  } else if (raw === null && !state.inventoryReadOnly) {
   if (!saveInventory(recs)) { state.inventory = recs; state.inventoryReadOnly = true; }
   saveActivity(state.inventoryReadOnly ? 'Base maestra en lectura: guardado no disponible' : 'Base maestra instalada por primera vez');
  } else {
   state.inventory = recs;
   saveActivity('Base maestra en lectura; datos locales preservados para recuperación');
  }
  renderAll();
  return true;
 } catch (e) {
  state.inventoryError = 'No se pudo abrir el inventario. ' + e.message;
  health.errors.push({ domain: 'Inventory', message: state.inventoryError });
  toast(state.inventoryError);
  renderAll();
  return false;
 }
}

async function restoreMaster() {
 if (!confirm('¿Reemplazar el inventario local por la base maestra? Se conservará una copia recuperable del inventario anterior.')) return false;
 return loadMaster({ restore: true });
}

function restoreInventoryBackup() {
 let raw;
 try { raw = readStorageStrict(INVENTORY_RECOVERY_KEY); } catch (e) { return toast('No se pudo leer la copia anterior: ' + e.message); }
 if (raw === null) return toast('No hay una copia anterior disponible.');
 try {
  const records = JSON.parse(raw);
  validateInventory(records,null);
  if (!confirm('¿Recuperar la copia anterior del inventario?')) return false;
  const restored = restoreInventorySnapshot({
   rawBackup: raw,
   expectedRaw: state.inventoryRaw,
   readStorage: readStorageStrict,
   writeStorage,
   dbKey: DB_KEY,
   recoveryKey: INVENTORY_RECOVERY_KEY,
   beforeRestoreKey: 'nexus_x_before_restore_v1',
   onRecoveryWarning: message => health.errors.push({ domain: 'Recovery', message })
  });
  state.inventoryReadOnly = false;
  state.inventoryRaw = restored.raw;
  state.inventory = restored.records;
  state.inventoryError = '';
  renderAll();
  toast('Inventario recuperado. La versión previa permanece respaldada.');
  return true;
 } catch (e) {
  toast('No se pudo recuperar: ' + e.message);
  return false;
 }
}

ctx.saveInventory = saveInventory;
ctx.loadMaster = loadMaster;
ctx.restoreMaster = restoreMaster;
ctx.restoreInventoryBackup = restoreInventoryBackup;

const inventoryMod = globalThis.NexusInventoryCatalog.createInventoryCatalogModule(ctx);
Object.assign(ctx, inventoryMod);

const docsQrMod = globalThis.NexusDocumentsQr.createDocumentsQrModule(ctx);
Object.assign(ctx, docsQrMod);

const syncOutboxMod = globalThis.NexusSyncOutbox?.createSyncOutboxModule(ctx) || null;
ctx.syncOutbox = syncOutboxMod;

const syncDriveMod = globalThis.NexusSyncDrive?.createDriveSyncModule(ctx) || {
 initDriveSyncUI: () => {},
 renderDriveSyncUI: async () => {},
 scheduleBackgroundSync: () => {},
 handleConnectivityRestored: async () => {}
};
Object.assign(ctx, syncDriveMod);

const openRouterMod = globalThis.NexusOpenRouter?.createOpenRouterModule(ctx) || {
 initOpenRouterUI: () => {},
 handleOpenRouterCallback: async () => ({ handled: false })
};
ctx.openRouter = openRouterMod;
Object.assign(ctx, openRouterMod);

const experimentsMod = globalThis.NexusExperimentsTeacher?.createExperimentsTeacherModule(ctx) || {
 initExperimentsUI: () => {}
};
ctx.experiments = experimentsMod;
Object.assign(ctx, experimentsMod);

const lensVoiceMod = globalThis.NexusLensVoice.createLensVoiceModule(ctx);
Object.assign(ctx, lensVoiceMod);

const hardwarePanelMod = globalThis.NexusHardwarePanel?.createHardwarePanelModule(ctx) || { initHardwarePanel: () => {} };
Object.assign(ctx, hardwarePanelMod);

const agentMod = globalThis.NexusAgentCalendar.createAgentCalendarModule(ctx);
Object.assign(ctx, agentMod);

const { ActionRegistry, validateAction, executeAssistantAction, calendarEvents, saveCalendarEvents } = agentMod;
const { nextId } = inventoryMod;

let diagnosticSnapshot = null;
let diagnosticJob = null;

async function collectDiagnostics() {
 if (diagnosticJob) return diagnosticJob;
 diagnosticJob = (async () => {
  const checks = {
   version: APP_VERSION,
   checkedAt: new Date().toISOString(),
   boot: health.boot,
   voice: ctx.voiceRuntimeStatus(),
   network: { onlineHint: navigator.onLine, meaning: 'Estado informado por el navegador; no prueba acceso a Internet' },
   inventory: ctx.runIntegrity(),
   documents: { loaded: state.docs.length },
   nexus: { actions: ActionRegistry.size, local: true },
   openrouter: { connected: Boolean(ctx.isOpenRouterConnected?.()) }
  };
  const probe = 'nexus_x_storage_probe_' + Date.now();
  try {
   installationStore.setItem(probe, 'ok');
   checks.storage = { writable: installationStore.getItem(probe) === 'ok' };
   installationStore.removeItem(probe);
  } catch (e) { checks.storage = { writable: false, error: e.name }; }
  try {
   if (navigator.storage?.estimate) checks.storage.estimate = await navigator.storage.estimate();
   if (navigator.storage?.persisted) checks.storage.persistent = await navigator.storage.persisted();
  } catch (e) { checks.storage.estimateError = e.message; }
  try {
   const db = await ctx.openDocDB();
   try {
    checks.indexedDB = {
     status: 'disponible',
     database: DOC_DB,
     version: db.version,
     count: await new Promise((resolve, reject) => {
      const tx = db.transaction(DOC_STORE, 'readonly');
      const req = tx.objectStore(DOC_STORE).count();
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Lectura cancelada'));
     })
    };
   } finally { db.close(); }
  } catch (e) { checks.indexedDB = { status: 'error', error: e.message }; }
  let registration;
  try {
   registration = await navigator.serviceWorker?.getRegistration('./');
   checks.serviceWorker = { supported: 'serviceWorker' in navigator, controlled: Boolean(navigator.serviceWorker?.controller), state: registration?.active?.state || 'sin activo', updateWaiting: Boolean(registration?.waiting) };
  } catch (e) { checks.serviceWorker = { error: e.message }; }
  try {
   if (!globalThis.caches) checks.offlineCache = { supported: false, complete: false };
   else {
    const scope = new URL(registration?.scope || './', location.href);
    const name = 'nexus-x-shell:' + encodeURIComponent(scope.pathname) + ':' + APP_VERSION;
    const required=['./','index.html','styles.css','privacidad.html','app.js','config.js','manifest.webmanifest','icon.svg','icon-192.png','icon-512.png','inventory.json','catalogo_maestro.json','documents-manifest.json','document-worker.js','jszip.min.js','xlsx.full.min.js','jsQR.js','pdf.mjs','pdf.worker.mjs','core/security-ids.js','core/inventory-domain.js','core/calendar-domain.js','core/institutional-context.js','core/research.js','core/inventory-catalog.js','core/qr.js','core/documents-qr.js','core/sync-outbox.js','core/sync-merge.js','core/sync-drive.js','core/ai-openrouter.js','core/experiments-teacher.js','core/voice.js','core/lens-voice.js','core/hardware-panel.js','core/calendar.js','core/agent-calendar.js','offline/assets.js','offline/core.js','offline/knowledge.js','offline/voice-language.js','hardware/bridge.js','hardware/monitor.js','hardware/monitor-ui.js','offline/vision-worker.js','offline/ocr-worker.js','offline/audio-worklet.js','mascot/nexus-mascot.js','mascot/nexus-mascot.css','mascot/nexus-boot.js','mascot/nexus-boot-fallback.js','mascot/nexus-mascot.svg','mascot/nexus-mascota-3d.webp'];
    const exists = (await caches.keys()).includes(name);
    const missing = [];
    if (exists) {
     const cache = await caches.open(name);
     for (const path of required) if (!await cache.match(new URL(path, scope).href)) missing.push(path);
    } else missing.push(...required);
    checks.offlineCache = { supported: true, cache: name, complete: exists && !missing.length, missing };
   }
  } catch (e) { checks.offlineCache = { complete: false, error: e.message }; }
  checks.offlineEngines = globalThis.NexusOffline
   ? { ...globalThis.NexusOffline.diagnostics, voiceCache: await globalThis.NexusOffline.cacheStatus('voice'), visionCache: await globalThis.NexusOffline.cacheStatus('vision') }
   : { error: 'Motor local no cargado' };
  checks.errors = health.errors.slice(-10);
  diagnosticSnapshot = checks;
  renderDiagnostics();
  return checks;
 })();
 try { return await diagnosticJob; } finally { diagnosticJob = null; }
}

function renderDiagnostics() {
 const snapshot = diagnosticSnapshot || {
  version: APP_VERSION,
  boot: health.boot,
  storage: health.storage,
  indexedDB: health.documents,
  inventory: ctx.runIntegrity(),
  documents: state.docs.length,
  nexus: { actions: ActionRegistry.size },
  openrouter: { connected: Boolean(ctx.isOpenRouterConnected?.()) },
  note: 'Ejecutá Comprobar para verificar almacenamiento, Service Worker y caché.'
 };
 $('#settingsDiag').textContent = JSON.stringify(snapshot, null, 2);
 ctx.renderStorageBreakdown?.().catch(() => {});
 const status = $('#pwaStatus');
 if (status) {
  status.textContent = diagnosticSnapshot?.serviceWorker?.updateWaiting
   ? 'Actualización lista. Cerrá todas las pestañas de NEXUS-X y volvé a abrir.'
   : diagnosticSnapshot?.offlineCache?.complete
    ? 'Recursos locales comprobados en caché. Los documentos deben haberse guardado en este dispositivo.'
    : 'Instalación offline todavía sin comprobar.';
 }
}

function renderAll() {
 ctx.renderDashboard();
 ctx.renderActivity();
 ctx.renderInventory();
 renderDiagnostics();
}

ctx.renderDiagnostics = renderDiagnostics;
ctx.renderAll = renderAll;

async function setupServiceWorker() {
 if (!('serviceWorker' in navigator)) { health.errors.push({ domain: 'Service Worker', message: 'API no disponible' }); return; }
 try {
  const registration = await navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
  registration.addEventListener('updatefound', () => {
   const worker = registration.installing;
   worker?.addEventListener('statechange', () => {
    if (['installed', 'activated', 'redundant'].includes(worker.state)) collectDiagnostics().catch(e => toast(e.message));
   });
  });
  await collectDiagnostics();
 } catch (e) {
  health.errors.push({ domain: 'Service Worker', message: e.message });
  renderDiagnostics();
 }
}

async function checkAppUpdate() {
 try {
  const registration = await navigator.serviceWorker?.getRegistration('./');
  if (!registration) return toast('Service Worker aún no registrado.');
  if (!navigator.onLine) return toast('Sin conexión: no se puede comprobar una versión nueva.');
  await registration.update();
  await collectDiagnostics();
  toast(registration.waiting ? 'Actualización lista: cerrá todas las pestañas y volvé a abrir.' : 'Comprobación de actualización completada.');
 } catch (e) { toast('No se pudo comprobar: ' + e.message); }
}

async function requestPersistentStorage() {
 try {
  if (!navigator.storage?.persist) return toast('Este navegador no permite solicitar almacenamiento persistente.');
  const granted = await navigator.storage.persist();
  await collectDiagnostics();
  toast(granted ? 'El navegador concedió persistencia. Conservá también respaldos externos.' : 'El navegador no concedió persistencia; los datos actuales se conservan.');
 } catch (e) { toast(e.message); }
}

function handleStorageChange(event) {
 if (event.key === STORE_PREFIX + DB_KEY && event.newValue !== state.inventoryRaw) {
  if ($('#itemModal').classList.contains('open')) {
   state.inventoryError = 'El inventario cambió en otra pestaña. Conservá el formulario y recargá antes de guardar.';
   ctx.renderDashboard();
   toast(state.inventoryError);
   return;
  }
  try {
   if (event.newValue === null) throw new Error('Se retiró el inventario del almacenamiento.');
   const rows = JSON.parse(event.newValue);
   validateInventory(rows,null);
   state.inventory = rows;
   state.inventoryRaw = event.newValue;
   state.inventoryReadOnly = false;
   state.inventoryError = '';
   renderAll();
  } catch (e) {
   state.inventoryReadOnly = true;
   state.inventoryError = 'Cambio externo no válido; se conserva la vista local. ' + e.message;
   ctx.renderDashboard();
   toast(state.inventoryError);
  }
 }
 if (event.key === STORE_PREFIX + agentMod.CAL_KEY) {
  ctx.renderMiniCalendar();
  if ($('#calendarModal').classList.contains('open')) ctx.renderCalendar();
 }
 if (event.key === STORE_PREFIX + 'nexus_x_favorites_v1') {
  const rows = readJsonStorage('nexus_x_favorites_v1', []);
  if (Array.isArray(rows)) { state.favorites = new Set(rows); ctx.renderInventory(); }
 }
}

let bound = false;
function bind() {
 if (bound) return;
 bound = true;
 initAccessibility();
 bindCrossTabSync({ handleStorageChange, onDocumentsChanged: () => ctx.loadCachedDocumentIndex() });
 $('#diagnosticBtn').onclick = () => collectDiagnostics().catch(e => toast(e.message));
 $('#refreshStorageBreakdownBtn').onclick = () => ctx.renderStorageBreakdown?.().catch(e => toast(e.message));
 $('#updateAppBtn').onclick = checkAppUpdate;
 $('#persistStorageBtn').onclick = requestPersistentStorage;
 $('#cancelDocumentBtn').onclick = ctx.cancelDocuments;
 $('#restoreInventoryBtn').onclick = restoreInventoryBackup;
 renderRepoLabel();
 updateNetworkStatus();
 ctx.renderInternetToggle();
 window.addEventListener('online', () => { ctx.handleNetworkChange().catch(() => {}); ctx.handleConnectivityRestored?.().catch(() => {}); });
 window.addEventListener('offline', () => { ctx.handleNetworkChange().catch(() => {}); ctx.renderDriveSyncUI?.().catch(() => {}); });
 $('#commandBtn').onclick = ctx.openCommandPalette;
 window.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); ctx.openCommandPalette(); } });
 ctx.renderQueryHistory();
 $$('.nav-btn').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
 $$('.research-tab').forEach(b => b.addEventListener('click', () => ctx.setResearchTab(b.dataset.tab)));
 $('#syncRepoBtn').onclick = ctx.syncRepository;
 $('#globalSearchBtn').onclick = () => { const q = $('#globalSearch').value.trim(); if (q) { setView('research'); $('#researchInput').value = q; ctx.runResearch(); } };
 $('#globalSearch').addEventListener('keydown', e => { if (e.key === 'Enter') $('#globalSearchBtn').click(); });
 $('#webToggle').onclick = () => ctx.setInternetMode(!state.web).catch(e => toast(e.message));
 let inventorySearchTimer = null;
 $('#inventorySearch').oninput = () => {
  clearTimeout(inventorySearchTimer);
  inventorySearchTimer = setTimeout(() => ctx.renderInventory(), 180);
 };
 $('#locationFilter').onchange = ctx.renderInventory;
 $('#statusFilter').onchange = ctx.renderInventory;
 $('#newItemBtn').onclick = ctx.newItem;
 $('#saveItemBtn').onclick = ctx.saveItem;
 $('#deleteItemBtn').onclick = ctx.deleteItem;
 $('#exportExcelBtn').onclick = ctx.exportCsv;
 $('#importExcelBtn').onclick = () => $('#excelInput').click();
 $('#excelInput').onchange = e => { const f = e.target.files[0]; if (f) ctx.importExcel(f); e.target.value = ''; };
 $('#researchBtn').onclick = ctx.runResearch;
 $('#researchInput').addEventListener('keydown', e => { if (e.key === 'Enter') ctx.runResearch(); });
 $('#aiBtn').onclick = ctx.aiQuery;
 $('#aiInput').addEventListener('keydown', e => { if (e.key === 'Enter') ctx.aiQuery(); });
 $('#startQrBtn').onclick = ctx.startQr;
 $('#stopQrBtn').onclick = ctx.stopQr;
 $('#qrCameraSelect').onchange = e => { if (e.target.value) ctx.switchQrCamera(e.target.value); };
 $('#qrImage').onchange = e => { const f = e.target.files[0]; if (f) ctx.decodeQrImage(f); e.target.value = ''; };
 $('#manualQrBtn').onclick = () => { if ($('#manualQr').value.trim()) ctx.processQr($('#manualQr').value); };
 $('#loadWordBtn').onclick = () => $('#wordInput').click();
 $('#wordInput').onchange = e => { const f = e.target.files[0]; if (f) ctx.importWord(f); e.target.value = ''; };
 $('#loadPdfBtn').onclick = () => $('#pdfInput').click();
 $('#pdfInput').onchange = e => { const f = e.target.files[0]; if (f) ctx.importPdf(f); e.target.value = ''; };
 $('#loadDocumentBtn').onclick = () => $('#documentInput').click();
 $('#documentInput').onchange = e => { const f = e.target.files[0]; if (f) ctx.importDocumentFile(f); e.target.value = ''; };
 $('#resetMasterBtn').onclick = restoreMaster;
 $('#exportReportBtn').onclick = ctx.exportReport;
 $('#settingsBtn').onclick = () => setView('settings');
 $('#clearLocalBtn').onclick = restoreMaster;
 $$('[data-close]').forEach(b => { b.onclick = () => hideModal(b.dataset.close); });
 $('#calendarBtn').onclick = ctx.openCalendar;
 $('#calPrev').onclick = () => ctx.shiftCalendarMonth(-1);
 $('#calNext').onclick = () => ctx.shiftCalendarMonth(1);
 $('#calToday').onclick = ctx.resetCalendarToday;
 $('#calAdd').onclick = ctx.addCalendarEvent;
 $('#calEvent').addEventListener('keydown', e => { if (e.key === 'Enter') ctx.addCalendarEvent(); });
 $('#downloadDocumentBtn').onclick = () => { const doc = ctx.getActiveDocument(); if (doc?.blob) download(doc.name, doc.blob); };
 $('#documentViewerClose').onclick = ctx.closeDocumentViewer;
 $('#documentViewerAIButton').onclick = () => $('#documentViewerAI').classList.toggle('open');
 $('#documentAIAsk').onclick = ctx.askDocumentAI;
 $('#documentAIInput').addEventListener('keydown', e => { if (e.key === 'Enter') ctx.askDocumentAI(); });
 $('#lensImageBtn').onclick = () => $('#lensImageInput').click();
 $('#lensImageInput').onchange = async e => { const f = e.target.files[0]; if (f) await ctx.analyzeLensImageFile(f); e.target.value = ''; };
 $('#lensPermissionBtn').onclick = async () => { const ok = await ctx.requestLensCameraPermission(); if (ok) await ctx.startLensCamera(); };
 $('#lensStartBtn').onclick = async () => { const ok = await ctx.requestLensCameraPermission(); if (ok) await ctx.startLensCamera(); };
 $('#lensCameraSelect').onchange = () => { if (state.lensStream) ctx.startLensCamera(); };
 $('#lensStopBtn').onclick = ctx.stopLensCamera;
 $('#lensAnalyzeBtn').onclick = () => ctx.analyzeCurrentLensCamera();
 $('#lensSearchBtn').onclick = ctx.lensSearchInNexus;
 $('#lensInventoryBtn').onclick = () => ctx.lensOpenInventory();
 $('#lensDocumentsBtn').onclick = () => ctx.lensOpenDocuments();
 $('#lensInternetBtn').onclick = () => ctx.lensInvestigateInternet();
 $('#lensFichaBtn').onclick = ctx.lensOpenFicha;
 ctx.lensSetContextActions(state.lensLastContext);
 ctx.initVoice();
 ctx.initHardwarePanel();
 ctx.initDriveSyncUI();
 ctx.initOpenRouterUI();
 ctx.initExperimentsUI();
 document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
   ctx.stopQr();
   ctx.stopLensCamera();
  }
 });
 window.addEventListener('pagehide', () => {
  ctx.stopQr();
  ctx.stopLensCamera();
 });
 window.addEventListener('beforeunload', () => {
  ctx.stopQr();
  ctx.stopLensCamera();
  ctx.stopVoiceRecognition();
  globalThis.NexusHardware?.disconnect();
  globalThis.NexusOffline?.releaseVision();
  if (globalThis.speechSynthesis) globalThis.speechSynthesis.cancel();
 });
}

let bootPromise = null;
function boot() {
 if (bootPromise) return bootPromise;
 bootPromise = (async () => {
  try {
   bind();
   ctx.handleOpenRouterCallback?.().catch(() => {});
   health.boot = 'STORAGE';
   ctx.renderActivity();
   await loadMaster();
   await ctx.loadCatalogMaster();
   health.boot = 'DOCUMENTS';
   await ctx.loadCachedDocumentIndex();
   health.boot = state.inventoryError || !state.docIndexReady ? 'DEGRADED' : 'READY';
   renderDiagnostics();
   setupServiceWorker();
   if (state.docIndexReady) $('#repoStatus').textContent = navigator.onLine ? 'Documentos locales listos' : 'Sin conexión · documentos locales';
   if (navigator.onLine) await ctx.syncRepository().catch(e => { health.errors.push({ domain: 'GitHub', message: e.message }); });
  } catch (e) {
   health.boot = 'ERROR';
   health.errors.push({ domain: 'Boot', message: e.message });
   toast('No se pudo completar el arranque: ' + e.message);
  }
 })();
 return bootPromise;
}

boot();
})();
