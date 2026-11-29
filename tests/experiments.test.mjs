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
    setTimeout,
    clearTimeout,
    Date,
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

test('Generador de Experimentos abierto (sin login ni roles): cruce con inventario real + OpenRouter y fallback offline', async () => {
  const env = loadEnv([
    'core/security-ids.js',
    'core/experiments-teacher.js'
  ]);

  const openRouterCalls = [];
  const state = {
    web: true,
    inventory: [
      { id: 'NEXUS-X-0001', name: 'Ácido clorhídrico', formula: 'HCl', physicalState: 'Líquido', location: 'Armario A', notes: 'Solución diluida' },
      { id: 'NEXUS-X-0002', name: 'Hidróxido de sodio', formula: 'NaOH', physicalState: 'Sólido', location: 'Armario B', notes: 'Base fuerte' },
      { id: 'NEXUS-X-0003', name: 'Fenolftaleína', formula: 'C20H14O4', physicalState: 'Líquido', location: 'Armario C', notes: 'Indicador ácido-base' }
    ],
    docs: [
      { name: 'protocolo-acido-base.pdf', chunks: ['Guía de seguridad para neutralización ácido-base en secundaria.'] }
    ]
  };
  let openRouterConnected = true;

  const outputEl = { innerHTML: '' };
  const actionsBarEl = { hidden: true };
  const ctx = {
    $: sel => (sel === '#experimentOutput' ? outputEl : sel === '#experimentActionsBar' ? actionsBarEl : null),
    state,
    navigator: { onLine: true },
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

  // 1) Funciona directamente sin login/roles: cruza inventario real y envía prompt estructurado a OpenRouter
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

  // 2) Sin OpenRouter conectado -> fallback offline limpio con materiales coincidentes
  openRouterConnected = false;
  const offlineRes = await expMod.generateExperiment({ topic: 'reacciones ácido-base' });
  assert.equal(offlineRes.ok, true);
  assert.equal(offlineRes.offlineFallback, true);
  assert.match(offlineRes.proposal.text, /NEXUS-X-0001/);
  assert.match(offlineRes.proposal.text, /OpenRouter/i);
  assert.match(outputEl.innerHTML, /Modo sin conexión/);

  // 3) Verificar ausencia total de roles-auth en el repositorio
  assert.equal(fs.existsSync(path.join(ROOT, 'core/roles-auth.js')), false);
});
