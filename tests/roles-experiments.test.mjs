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
    TextEncoder,
    TextDecoder,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    Date,
    performance: { now: () => Date.now() },
    location: { href: 'https://escuela.edu.ar/laboratorio-universal/', hostname: 'escuela.edu.ar', pathname: '/laboratorio-universal/' },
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

test('Roles y autenticación PBKDF2: hash seguro, login/cambio de sesión, CRUD admin y bloqueo UI + código', async () => {
  const env = loadEnv([
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'core/roles-auth.js',
    'core/agent-calendar.js'
  ]);

  const storage = makeStorage();
  const navButtons = ['dashboard', 'inventory', 'research', 'experiments', 'ai', 'qr', 'lens', 'documents', 'reports', 'settings'].map(v => ({
    dataset: { view: v },
    hidden: false
  }));
  const uiEls = {
    '#settingsBtn': { hidden: false },
    '#newItemBtn': { hidden: false },
    '#usersAdminCard': { hidden: false },
    '#driveSyncCard': { hidden: false },
    '#authUserName': { textContent: '' },
    '#authUserRole': { textContent: '' },
    '#authUserAvatar': { textContent: '' }
  };

  const state = {
    view: 'dashboard',
    web: false,
    inventory: [],
    docs: [],
    activity: [],
    agentHistory: [],
    agentAudit: [],
    docIndexReady: true
  };
  const health = { documents: 'disponible', errors: [] };

  const ctx = {
    $: sel => uiEls[sel] || null,
    $$: sel => (sel === '.nav-btn' ? navButtons : []),
    navigator: { onLine: true },
    state,
    health,
    externalRequests: new Set(),
    pbkdf2Iterations: 1000,
    readJsonStorage: (k, d) => (storage.map.has(k) ? JSON.parse(storage.map.get(k)) : d),
    writeStorage: (k, v) => storage.setItem(k, v),
    toast() {},
    showModal() {},
    hideModal() {},
    saveActivity() {},
    setView(v) {
      if (ctx.canAccessView && !ctx.canAccessView(v)) return false;
      state.view = v;
      return true;
    },
    updateNetworkStatus() {},
    speakText() {},
    searchLocal: () => [],
    documentSearch: () => [],
    renderDocuments() {},
    documentSummary: () => '',
    openDocumentViewer: async () => {},
    runIntegrity: () => ({ ok: true, recordCount: 0, uniqueIds: 0 })
  };

  const auth = env.NexusRolesAuth.createRolesAuthModule(ctx);
  Object.assign(ctx, auth);
  const agent = env.NexusAgentCalendar.createAgentCalendarModule(ctx);

  await auth.ensureUsersInitialized();

  // Verificar que nunca se guardan contraseñas en texto plano en localStorage
  const rawUsers = storage.getItem('nexus_x_users_v1');
  assert.ok(rawUsers);
  assert.doesNotMatch(rawUsers, /admin123|docente123|alumno123/);
  assert.match(rawUsers, /PBKDF2-SHA256/);

  // Login fallido rechazado
  const badLogin = await auth.login('alumno', 'clave-incorrecta');
  assert.equal(badLogin.ok, false);

  // 1) Rol ALUMNO: oculta Experimentos/Ajustes y bloquea ejecución directa en código/agente
  const alumnoLogin = await auth.login('alumno', 'alumno123');
  assert.equal(alumnoLogin.ok, true);
  assert.equal(auth.getCurrentRole(), 'alumno');
  assert.equal(navButtons.find(b => b.dataset.view === 'experiments').hidden, true);
  assert.equal(navButtons.find(b => b.dataset.view === 'settings').hidden, true);
  assert.equal(navButtons.find(b => b.dataset.view === 'documents').hidden, false);
  assert.equal(uiEls['#settingsBtn'].hidden, true);
  assert.equal(uiEls['#usersAdminCard'].hidden, true);

  // Bloqueo en código/comandos para alumno
  assert.equal(ctx.setView('experiments'), false);
  assert.equal(ctx.setView('settings'), false);
  const blockedExp = await agent.executeAssistantAction({ action: 'generate_experiment', topic: 'ácidos' }, { speak: false, origin: 'local' });
  assert.equal(blockedExp.ok, false);
  assert.match(blockedExp.error, /Permiso denegado/i);
  const blockedCreateUser = await auth.createUser({ username: 'hacker', role: 'administrador', password: 'secret' });
  assert.equal(blockedCreateUser.ok, false);

  // 2) Rol DOCENTE: accede a Experimentos, pero sigue bloqueado de Ajustes y borrado de inventario
  const docLogin = await auth.login('docente', 'docente123');
  assert.equal(docLogin.ok, true);
  assert.equal(auth.getCurrentRole(), 'docente');
  assert.equal(navButtons.find(b => b.dataset.view === 'experiments').hidden, false);
  assert.equal(navButtons.find(b => b.dataset.view === 'settings').hidden, true);
  assert.equal(ctx.setView('experiments'), true);
  assert.equal(ctx.setView('settings'), false);
  const blockedDelete = await agent.executeAssistantAction({ action: 'delete_inventory_item', query: 'NEXUS-X-0001', confirm: true }, { speak: false, origin: 'local' });
  assert.equal(blockedDelete.ok, false);
  assert.match(blockedDelete.error, /Permiso denegado/i);

  // 3) Rol ADMINISTRADOR: acceso completo + creación/desactivación de usuarios y protección del último admin
  const adminLogin = await auth.login('admin', 'admin123');
  assert.equal(adminLogin.ok, true);
  assert.equal(navButtons.find(b => b.dataset.view === 'settings').hidden, false);
  assert.equal(uiEls['#usersAdminCard'].hidden, false);

  const created = await auth.createUser({ username: 'profe.fisica', displayName: 'Prof. Física', role: 'docente', password: 'fisica2026' });
  assert.equal(created.ok, true);
  const newLogin = await auth.login('profe.fisica', 'fisica2026');
  assert.equal(newLogin.ok, true);
  assert.equal(auth.getCurrentRole(), 'docente');

  // Volver a admin y comprobar que no se puede desactivar el último administrador
  await auth.login('admin', 'admin123');
  const cannotDisableLastAdmin = await auth.updateUser('admin', { active: false });
  assert.equal(cannotDisableLastAdmin.ok, false);
  assert.match(cannotDisableLastAdmin.error, /al menos un administrador activo/i);
});

test('Generador de Experimentos docente: cruce con inventario real + OpenRouter y fallback offline limpio', async () => {
  const env = loadEnv([
    'core/security-ids.js',
    'core/roles-auth.js',
    'core/experiments-teacher.js'
  ]);

  const openRouterCalls = [];
  const state = {
    web: true,
    inventory: [
      { id: 'NEXUS-X-0001', name: 'Ácido clorhídrico', formula: 'HCl', physicalState: 'Líquido', location: 'Armario A', notes: 'Solución diluida' },
      { id: 'NEXUS-X-0002', name: 'Hidróxido de sodio', formula: 'NaOH', physicalState: 'Sólido', location: 'Armario B', notes: 'Base fuerte' },
      { id: 'NEXUS-X-0003', name: 'Fenolftaleína', formula: 'C20H14O4', physicalState: 'Líquido', location: 'Armario C', notes: 'Indicador ácido-base' },
      { id: 'NEXUS-X-0004', name: 'Balanza analítica', formula: '', physicalState: 'Equipo', location: 'Mesada 1', notes: 'Precisión 0.01 g' }
    ],
    docs: [
      { name: 'protocolo-acido-base.pdf', chunks: ['Guía de seguridad para neutralización ácido-base en secundaria.'] }
    ]
  };
  let currentRole = 'docente';
  let openRouterConnected = true;
  let online = true;

  const outputEl = { innerHTML: '' };
  const actionsBarEl = { hidden: true };
  const ctx = {
    $: sel => (sel === '#experimentOutput' ? outputEl : sel === '#experimentActionsBar' ? actionsBarEl : null),
    state,
    navigator: { get onLine() { return online; } },
    canExecuteAction: (action) => env.NexusRolesAuth.canRoleExecuteAction(currentRole, action),
    isOpenRouterConnected: () => openRouterConnected,
    askOpenRouter: async (prompt, opts) => {
      openRouterCalls.push({ prompt, opts });
      return {
        ok: true,
        model: 'openrouter/free',
        answer: '1. Objetivo: Observar neutralización ácido-base.\n2. Disponibles: NEXUS-X-0001 (HCl), NEXUS-X-0002 (NaOH), NEXUS-X-0003 (Fenolftaleína).'
      };
    },
    toast() {},
    saveActivity() {},
    download() {}
  };

  const expMod = env.NexusExperimentsTeacher.createExperimentsTeacherModule(ctx);

  // 1) Bloqueado para alumno
  currentRole = 'alumno';
  const denied = await expMod.generateExperiment({ topic: 'reacciones ácido-base' });
  assert.equal(denied.ok, false);
  assert.equal(denied.forbidden, true);
  assert.equal(openRouterCalls.length, 0);

  // 2) Permitido para docente: cruza inventario real y envía prompt estructurado a OpenRouter
  currentRole = 'docente';
  const res = await expMod.generateExperiment({
    topic: 'reacciones ácido-base',
    level: '4° año',
    duration: '80 minutos'
  });
  assert.equal(res.ok, true);
  assert.equal(res.offlineFallback, false);
  assert.equal(openRouterCalls.length, 1);
  assert.match(openRouterCalls[0].prompt, /NEXUS-X-0001/);
  assert.match(openRouterCalls[0].prompt, /Fenolftaleína/);
  assert.match(openRouterCalls[0].prompt, /protocolo-acido-base\.pdf/);
  assert.match(outputEl.innerHTML, /OpenRouter/);
  assert.equal(actionsBarEl.hidden, false);

  // 3) Sin conexión / sin clave OpenRouter -> fallback offline claro listando materiales coincidentes
  openRouterConnected = false;
  const offlineRes = await expMod.generateExperiment({ topic: 'reacciones ácido-base' });
  assert.equal(offlineRes.ok, true);
  assert.equal(offlineRes.offlineFallback, true);
  assert.match(offlineRes.proposal.text, /NEXUS-X-0001/);
  assert.match(offlineRes.proposal.text, /OpenRouter/i);
  assert.match(outputEl.innerHTML, /Modo sin conexión/);
});
