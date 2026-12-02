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

  // 4) Tema amplio («reacciones quimicas») encuentra reactivos del inventario y usa timeout extendido (60s)
  openRouterConnected = true;
  const broadRes = await expMod.generateExperiment({
    topic: 'reacciones quimicas',
    level: '4 año',
    duration: '15 minutos'
  });
  assert.equal(broadRes.ok, true);
  assert.ok(broadRes.proposal.matchedInventory.length >= 2, 'Debe encontrar reactivos químicos para «reacciones quimicas»');
  assert.equal(openRouterCalls.at(-1).opts.timeoutMs, 60000);
  assert.ok(openRouterCalls.at(-1).opts.maxTokens <= 1500, 'Debe mantener presupuesto de tokens acotado');
});

test('Generador de Experimentos: cruce de 3 fuentes (Inventario + Documentos + OpenRouter) online y fallback offline enriquecido', async () => {
  const env = loadEnv([
    'core/security-ids.js',
    'core/experiments-teacher.js'
  ]);

  const longChunk = 'Marco teórico de laboratorio escolar: '.repeat(8) +
    'Al combinar bicarbonato de sodio con ácido acético o ácido clorhídrico diluido se produce efervescencia por liberación de dióxido de carbono (CO2), permitiendo observar una reacción química irreversible en 15 minutos con materiales seguros. ' +
    'Detalles adicionales de archivo extenso que no deben desbordar el presupuesto de tokens. '.repeat(12);

  const docs = [
    {
      name: 'guia-reacciones-4to.pdf',
      path: 'docs/guia-reacciones-4to.pdf',
      type: 'PDF',
      hasBlob: true,
      chunks: [longChunk, 'Segunda sección sobre neutralización con fenolftaleína e hidróxido de sodio.']
    },
    {
      name: 'manual-seguridad-quimica.docx',
      path: 'docs/manual-seguridad-quimica.docx',
      type: 'DOCX',
      hasBlob: true,
      chunks: ['Normas obligatorias para manipular ácido clorhídrico e hidróxido de sodio en tubos de ensayo y vasos de precipitados: usar gafas y guantes.']
    },
    {
      name: 'practica-bicarbonato-vinagre.txt',
      path: 'docs/practica-bicarbonato-vinagre.txt',
      type: 'TXT',
      chunks: ['Experiencia rápida de 15 minutos con bicarbonato de sodio y vinagre para registrar cambio de temperatura y gases.']
    },
    {
      name: 'apunte-historia.pdf',
      path: 'docs/apunte-historia.pdf',
      type: 'PDF',
      chunks: ['Resumen de geografía e historia contemporánea sin relación con química.']
    }
  ];

  // Simular índice invertido ligero ctx.documentSearch sin tocar blobs
  const docSearchQueries = [];
  const mockDocumentSearch = q => {
    docSearchQueries.push(q);
    const nq = env.NexusSecurityIds.norm(q);
    const hits = [];
    for (const d of docs) {
      d.chunks.forEach((chunk, index) => {
        if (env.NexusSecurityIds.norm(chunk).includes(nq)) {
          hits.push({ d, chunk, index, score: 40 });
        }
      });
    }
    return hits;
  };

  const state = {
    web: true,
    inventory: [
      { id: 'NEXUS-X-0010', name: 'Bicarbonato de sodio', formula: 'NaHCO3', physicalState: 'Sólido', location: 'Armario A' },
      { id: 'NEXUS-X-0011', name: 'Ácido clorhídrico diluido', formula: 'HCl', physicalState: 'Líquido', location: 'Armario B' },
      { id: 'NEXUS-X-0012', name: 'Vaso de precipitados 250 ml', physicalState: 'Vidrio', location: 'Estante 1' }
    ],
    docs
  };

  const outputEl = { innerHTML: '' };
  const actionsBarEl = { hidden: true };
  const statusEl = { textContent: '' };
  const topicEl = { value: 'reacciones quimicas' };
  const levelEl = { value: '4 año' };
  const durationEl = { value: '15 minutos' };
  const genBtn = { disabled: false, onclick: null };

  const elMap = {
    '#experimentOutput': outputEl,
    '#experimentActionsBar': actionsBarEl,
    '#experimentStatus': statusEl,
    '#experimentTopic': topicEl,
    '#experimentLevel': levelEl,
    '#experimentDuration': durationEl,
    '#experimentGenerateBtn': genBtn
  };

  let openRouterConnected = true;
  let forceOpenRouterError = false;
  const openRouterCalls = [];

  const ctx = {
    $: sel => elMap[sel] || null,
    state,
    navigator: { onLine: true },
    documentSearch: mockDocumentSearch,
    isOpenRouterConnected: () => openRouterConnected,
    askOpenRouter: async (prompt, opts) => {
      openRouterCalls.push({ prompt, opts });
      if (forceOpenRouterError) {
        return { ok: false, timedOut: true, error: 'Tiempo de espera agotado al consultar OpenRouter.' };
      }
      return {
        ok: true,
        model: 'openrouter/free',
        answer: '1. Objetivo basado en «guia-reacciones-4to.pdf».\n2. Materiales: NEXUS-X-0010, NEXUS-X-0012.'
      };
    },
    toast() {},
    saveActivity() {},
    download() {}
  };

  const expMod = env.NexusExperimentsTeacher.createExperimentsTeacherModule(ctx);
  expMod.initExperimentsUI();

  // 1) Online: cruza Inventario + Documentos (usando documentSearch y TOPIC_SYNONYMS) + OpenRouter
  await genBtn.onclick();
  assert.ok(docSearchQueries.length >= 2, 'Debe aprovechar ctx.documentSearch con tema y sinónimos');
  assert.equal(openRouterCalls.length, 1);
  const sentPrompt = openRouterCalls[0].prompt;
  const sentSystem = openRouterCalls[0].opts.systemPrompt;
  assert.match(sentPrompt, /NEXUS-X-0010/);
  assert.match(sentPrompt, /FRAGMENTOS DE DOCUMENTOS LOCALES CARGADOS/);
  assert.match(sentPrompt, /guia-reacciones-4to\.pdf/);
  assert.match(sentPrompt, /manual-seguridad-quimica\.docx/);
  assert.doesNotMatch(sentPrompt, /apunte-historia\.pdf/);
  assert.match(sentSystem, /EXCLUSIVAMENTE materiales disponibles/i);
  assert.match(sentSystem, /nombre del documento utilizado/i);

  const onlineProp = expMod.getLastExperiment();
  assert.equal(onlineProp.mode, 'openrouter');
  assert.ok(onlineProp.matchedDocs.length >= 2 && onlineProp.matchedDocs.length <= 5);
  assert.equal(onlineProp.matchedDocCount, 3);
  for (const frag of onlineProp.matchedDocs) {
    assert.ok(frag.excerpt.length <= 500, `Fragmento excede 500 caracteres (${frag.excerpt.length})`);
    assert.ok(frag.name, 'Cada fragmento debe conservar el nombre del documento');
  }
  assert.match(outputEl.innerHTML, /Inventario \+ 3 documento\(s\) \+ OpenRouter/);
  assert.match(statusEl.textContent, /Inventario \+ 3 documento\(s\) \+ OpenRouter/);

  // 2) Fallback offline (Internet OFF): muestra tanto inventario coincidente como fragmentos de documentos
  state.web = false;
  await genBtn.onclick();
  const offProp = expMod.getLastExperiment();
  assert.equal(offProp.mode, 'offline-fallback');
  assert.match(offProp.text, /NEXUS-X-0010/);
  assert.match(offProp.text, /Referencias encontradas en documentos cargados/);
  assert.match(offProp.text, /guia-reacciones-4to\.pdf/);
  assert.match(offProp.text, /manual-seguridad-quimica\.docx/);
  assert.match(outputEl.innerHTML, /Inventario \+ 3 documento\(s\) · Modo local/);
  assert.match(statusEl.textContent, /Inventario \+ 3 documento\(s\) · Modo local/);

  // 3) Fallback ante error/timeout de OpenRouter: conserva fragmentos documentales y reporta el error real en estado
  state.web = true;
  forceOpenRouterError = true;
  await genBtn.onclick();
  const errProp = expMod.getLastExperiment();
  assert.equal(errProp.mode, 'offline-fallback');
  assert.match(errProp.text, /guia-reacciones-4to\.pdf/);
  assert.match(statusEl.textContent, /Tiempo de espera agotado/);
});
