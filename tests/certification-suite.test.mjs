import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function bootCertificationApp({ confirmResult = true, quotaExceeded = false } = {}) {
  const source = readFileSync(resolve(root, 'app.js'), 'utf8');
  const exportHook = `
globalThis.__NEXUS_CERT__ = {
  ctx,
  state,
  health,
  STORE_PREFIX,
  DB_KEY,
  INVENTORY_RECOVERY_KEY,
  saveInventory,
  restoreInventoryBackup,
  handleStorageChange,
  executeAssistantAction,
  calendarEvents,
  saveCalendarEvents,
  validateInventory
};
})();`;
  const instrumented = source.replace(/boot\(\);\s*\}\)\(\);\s*$/, exportHook);

  let throwQuota = Boolean(quotaExceeded);
  const storageMap = new Map();
  const localStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => {
      if (throwQuota) {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      storageMap.set(k, String(v));
    },
    removeItem: k => { storageMap.delete(k); }
  };

  const elements = new Map();
  const makeEl = (id = '') => {
    const classes = new Set();
    return {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      style: {},
      dataset: {},
      disabled: false,
      readOnly: false,
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: c => classes.has(c)
      },
      setAttribute() {},
      getAttribute() { return null; },
      querySelectorAll: () => [],
      addEventListener() {},
      focus() {},
      insertAdjacentHTML() {}
    };
  };

  const document = {
    querySelector: sel => {
      if (!elements.has(sel)) elements.set(sel, makeEl(sel));
      return elements.get(sel);
    },
    querySelectorAll: () => [],
    createElement: tag => makeEl(tag),
    addEventListener() {},
    activeElement: null
  };

  const sandbox = {
    console,
    Date,
    Math,
    Intl,
    URL,
    RegExp,
    Map,
    Set,
    WeakMap,
    Promise,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Error,
    Uint8Array,
    ArrayBuffer,
    TextDecoder,
    TextEncoder,
    setTimeout,
    clearTimeout,
    performance,
    document,
    location: { href: 'https://escuela.example/cert/', hostname: 'escuela.example', pathname: '/cert/' },
    localStorage,
    navigator: { onLine: false },
    confirm: () => (typeof confirmResult === 'function' ? confirmResult() : Boolean(confirmResult)),
    NEXUS_CONFIG: {}
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  for (const rel of [
    'offline/knowledge.js',
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'core/institutional-context.js',
    'core/research.js', 'core/inventory-catalog.js',
    'core/qr.js', 'core/documents-qr.js',
    'core/voice.js',
    'core/lens-voice.js',
    'core/calendar.js',
    'core/agent-calendar.js'
  ]) {
    vm.runInContext(readFileSync(resolve(root, rel), 'utf8'), context, { filename: rel });
  }
  vm.runInContext(instrumented, context, { filename: 'app.js' });
  return {
    ...context.__NEXUS_CERT__,
    NexusSecurityIds: context.NexusSecurityIds,
    NexusInventoryDomain: context.NexusInventoryDomain,
    NexusKnowledge: context.NexusKnowledge,
    elements,
    storageMap,
    setQuotaExceeded: v => { throwQuota = Boolean(v); }
  };
}

function makeFakeFile(name, bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  return {
    name,
    size: buf.byteLength,
    type: '',
    slice: (start = 0, end = buf.byteLength) => ({
      arrayBuffer: async () => buf.slice(start, end).buffer
    }),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    text: async () => new TextDecoder().decode(buf)
  };
}

describe('Certificación P4 · Ciclo completo de inventario e importación/exportación', () => {
  test('alta, edición, bloqueo de duplicados, IDs de 4 a 6 cifras y restauración con respaldo', async () => {
    const app = bootCertificationApp({ confirmResult: true });

    // Alta vía ActionRegistry
    const created = await app.executeAssistantAction(
      { action: 'create_inventory_item', name: 'Ácido sulfúrico', formula: 'H2SO4', location: 'Armario 1' },
      { speak: false, origin: 'local' }
    );
    assert.equal(created.ok, true);
    assert.equal(created.result.id, 'NEXUS-X-0001');

    // Duplicado por mismo nombre y fórmula debe rechazarse
    const dup = await app.executeAssistantAction(
      { action: 'create_inventory_item', name: 'Ácido sulfúrico', formula: 'H2SO4' },
      { speak: false, origin: 'local' }
    );
    assert.equal(dup.ok, false);
    assert.match(dup.error, /Ya existe un registro/);

    // Alta directa con IDs de 5 y 6 cifras + verificación de integridad
    const rec5 = app.NexusInventoryDomain.normalizeRecord({ id: '10000', name: 'Nitrato de plata', formula: 'AgNO3', location: 'Armario 2' }, 2);
    const rec6 = app.NexusInventoryDomain.normalizeRecord({ id: '100000', name: 'Cloruro de sodio', formula: 'NaCl', location: 'Armario 3' }, 3);
    assert.equal(app.saveInventory([...app.state.inventory, rec5, rec6], { backup: true }), true);
    assert.equal(app.ctx.runIntegrity().ok, true);
    assert.equal(app.ctx.nextId(), 'NEXUS-X-100001');

    // Edición con respaldo automático y restauración posterior
    const updated = await app.executeAssistantAction(
      { action: 'update_inventory_item', query: 'NEXUS-X-10000', location: 'Armario Seguridad' },
      { speak: false, origin: 'local' }
    );
    assert.equal(updated.ok, true);
    assert.equal(app.state.inventory.find(x => x.id === 'NEXUS-X-10000').location, 'Armario Seguridad');

    assert.equal(app.restoreInventoryBackup(), true);
    assert.equal(app.state.inventory.find(x => x.id === 'NEXUS-X-10000').location, 'Armario 2');
    assert.ok(app.ctx.readStorage('nexus_x_before_restore_v1'));
  });

  test('validación de archivos PDF/DOCX/XLSX (magic bytes, tamaño, nombre) y exportación CSV segura', async () => {
    const app = bootCertificationApp();

    // PDF válido por cabecera %PDF-
    const okPdf = makeFakeFile('ficha.pdf', '%PDF-1.7\nContenido');
    assert.equal(await app.ctx.validateDocumentFile(okPdf), 'PDF');

    // PDF falso sin cabecera %PDF-
    const badPdf = makeFakeFile('falso.pdf', '<html>no es pdf</html>');
    await assert.rejects(() => app.ctx.validateDocumentFile(badPdf), /cabecera PDF válida/);

    // DOCX/XLSX válido (cabecera ZIP PK) vs inválido
    const okDocx = makeFakeFile('maestro.docx', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));
    const okXlsx = makeFakeFile('inventario.xlsx', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));
    assert.equal(await app.ctx.validateDocumentFile(okDocx), 'DOCX');
    assert.equal(await app.ctx.validateDocumentFile(okXlsx), 'XLSX');

    const badDocx = makeFakeFile('corrupto.docx', 'texto plano');
    await assert.rejects(() => app.ctx.validateDocumentFile(badDocx), /contenedor Office válido/);

    // Extensión no permitida y caracteres de control en nombre
    await assert.rejects(() => app.ctx.validateDocumentFile(makeFakeFile('script.exe', 'MZ')), /Formato no admitido/);
    await assert.rejects(() => app.ctx.validateDocumentFile(makeFakeFile('malo\x00.pdf', '%PDF-1.4')), /Nombre de archivo inválido/);

    // Exportación CSV con mitigación de formula injection
    const csv = app.NexusSecurityIds.buildInventoryCsv([
      { id: 'NEXUS-X-10000', originalNumber: '10', name: '+CMD("calc")', formula: 'NaOH', physicalState: 'Sólido', presentation: '500 g', originalPackage: 'Frasco', expiry: '', location: '@Armario', notes: '=1+1' }
    ]);
    assert.ok(csv.includes('"\'+CMD(""calc"")"'));
    assert.ok(csv.includes('"\'@Armario"'));
    assert.ok(csv.includes('"\'=1+1"'));
  });
});

describe('Certificación P4 · Persistencia, cuota agotada y resiliencia', () => {
  test('cuota agotada (QuotaExceededError) protege estado en memoria y registra error en health', () => {
    const app = bootCertificationApp();
    const rec1 = app.NexusInventoryDomain.normalizeRecord({ id: '1', name: 'Etanol', formula: 'C2H5OH' }, 1);
    assert.equal(app.saveInventory([rec1]), true);

    app.setQuotaExceeded(true);
    const rec2 = app.NexusInventoryDomain.normalizeRecord({ id: '2', name: 'Acetona', formula: 'C3H6O' }, 2);
    assert.equal(app.saveInventory([rec1, rec2], { backup: true }), false);
    assert.equal(app.health.storage, 'error');
    assert.match(app.state.inventoryError, /Almacenamiento lleno/);
    // El inventario previo en memoria y storage permanece intacto
    assert.equal(app.state.inventory.length, 1);
    assert.equal(app.state.inventory[0].id, 'NEXUS-X-0001');
  });

  test('corrupción parcial en calendario y concurrencia entre pestañas con recuperación', () => {
    const app = bootCertificationApp({ confirmResult: true });

    // Calendario con mezcla de eventos válidos y corruptos
    app.ctx.writeStorage(app.ctx.CAL_KEY, JSON.stringify([
      { date: '2026-12-05', text: 'Revisión válida' },
      { date: '2026-02-30', text: 'Fecha imposible' },
      { date: '2026-12-06', text: 12345 },
      null
    ]));
    const cleanEvents = app.calendarEvents();
    assert.equal(cleanEvents.length, 1);
    assert.equal(cleanEvents[0].text, 'Revisión válida');

    // Concurrencia: si otra pestaña modifica localStorage, guardar en esta pestaña se bloquea
    const rec1 = app.NexusInventoryDomain.normalizeRecord({ id: '1', name: 'Sodio', formula: 'Na' }, 1);
    const rec2 = app.NexusInventoryDomain.normalizeRecord({ id: '2', name: 'Potasio', formula: 'K' }, 2);
    assert.equal(app.saveInventory([rec1]), true);
    app.storageMap.set(app.STORE_PREFIX + app.DB_KEY, JSON.stringify([rec1, rec2]));
    assert.equal(app.saveInventory([rec1], { backup: true }), false);
    assert.match(app.state.inventoryError, /cambió en otra pestaña/);
  });
});

describe('Certificación P4 · Índice invertido, NEXUS Lens conservador y seguridad de voz/agente', () => {
  test('cruce documental (índice invertido + entityRelations) y NexusKnowledge conservador', () => {
    const app = bootCertificationApp();
    app.state.inventory = [
      app.NexusInventoryDomain.normalizeRecord({ id: '1', name: 'Ácido nítrico', formula: 'HNO3', location: 'Armario A' }, 1),
      app.NexusInventoryDomain.normalizeRecord({ id: '2', name: 'Ácido sulfúrico', formula: 'H2SO4', location: 'Armario A' }, 2)
    ];
    const rels = app.ctx.entityRelations('Manipular HNO3 bajo campana de extracción.');
    assert.equal(rels.length, 1);
    assert.equal(rels[0].entityId, 'NEXUS-X-0001');

    app.state.docs = [{
      name: 'Protocolo campana.pdf',
      path: 'local:campana.pdf',
      type: 'PDF',
      source: 'local',
      chunks: ['Manipular HNO3 bajo campana de extracción con guantes de nitrilo.'],
      relations: rels,
      hasBlob: true
    }];
    app.ctx.rebuildDocTokenIndex(app.state.docs);

    const docHits = app.ctx.documentSearch('campana nitrilo');
    assert.equal(docHits.length, 1);
    const cross = app.ctx.crossRelations(docHits, []);
    assert.equal(cross[0]?.id, 'NEXUS-X-0001');

    // Ambigüedad en inventario sigue siendo rechazada por NexusKnowledge
    const amb = app.NexusKnowledge.find('ácido', { inventory: app.state.inventory, documents: [] });
    assert.equal(amb.supported, false);
    assert.equal(amb.reason, 'ambiguous-inventory');
  });

  test('NEXUS Lens detecta contradicción frente a QR local confirmado y prioriza evidencia local', () => {
    const app = bootCertificationApp();
    const rec1 = app.NexusInventoryDomain.normalizeRecord({ id: '10000', name: 'Etanol', formula: 'C2H5OH', location: 'Armario B' }, 1);
    const rec2 = app.NexusInventoryDomain.normalizeRecord({ id: '10001', name: 'Ácido sulfúrico', formula: 'H2SO4', location: 'Armario A' }, 2);
    app.state.inventory = [rec1, rec2];

    const ctx = app.ctx.buildNexusLensContext([
      { source: 'inventory', type: 'identity', value: { id: rec1.id, name: rec1.name }, confidence: 100, local: true, metadata: { match: 'exact-code', record: rec1 } },
      { source: 'external-vision', type: 'visual-hypothesis', value: { hypothesis: 'Ácido sulfúrico H2SO4', objects: ['frasco'] }, confidence: 70, local: false, metadata: {} }
    ]);
    assert.equal(ctx.status, 'confirmed');
    assert.equal(ctx.identity.record.id, 'NEXUS-X-10000');
    assert.equal(ctx.evidenceGroups.contradictions.length, 1);
    assert.equal(ctx.evidenceGroups.contradictions[0].id, 'NEXUS-X-10001');
  });

  test('voz local (localOnly) bloquea acciones destructivas/externas y atiende emergencias químicas localmente', async () => {
    const app = bootCertificationApp({ confirmResult: true });
    const rec = app.NexusInventoryDomain.normalizeRecord({ id: '1', name: 'Ácido nítrico', formula: 'HNO3', location: 'Armario A' }, 1);
    assert.equal(app.saveInventory([rec]), true);

    // Voz intenta eliminar registro -> bloqueado sin tocar inventario
    const blockedDelete = await app.ctx.nexusAgentTurn('confirmo eliminar ácido nítrico', { speak: false, localOnly: true });
    assert.match(blockedDelete.answer, /no se ejecuta por voz/i);
    assert.equal(app.state.inventory.length, 1);

    // Emergencia química -> respuesta inmediata local sin depender de red
    const emergency = await app.ctx.nexusAgentTurn('me salpicó ácido en la piel', { speak: false, localOnly: true });
    assert.equal(emergency.route, 'SEGURIDAD_LOCAL');
    assert.match(emergency.answer, /abundante agua corriente/i);

    // Consulta + seguimiento contextual local ("¿cuál es su fórmula?")
    const search = await app.ctx.nexusAgentTurn('buscá ácido nítrico', { speak: false, localOnly: true });
    assert.match(search.answer, /Ácido nítrico/);
    const followup = await app.ctx.nexusAgentTurn('¿cuál es su fórmula?', { speak: false, localOnly: true });
    assert.match(followup.answer, /HNO3/);
  });

  test('comandos de voz normalizados: cámaras Lens/QR, inicio, ajustes e investigación sobre índice invertido', async () => {
    const app = bootCertificationApp();

    // 1. Apagar cámara Lens y variantes (detiene MediaStream y oculta visor)
    let lensStopped = 0;
    app.state.lensStream = { getTracks: () => [{ stop: () => { lensStopped++; } }] };
    const offLens = await app.ctx.nexusAgentTurn('Nexus, apagar cámara lens.', { speak: false, localOnly: true });
    assert.equal(offLens.actions[0]?.name, 'stop_lens_camera');
    assert.equal(offLens.actions[0]?.result.ok, true);
    assert.equal(lensStopped, 1);
    assert.equal(app.state.lensStream, null);
    assert.equal(app.elements.get('#lensStage').classList.contains('black'), true);

    let lensStopped2 = 0;
    app.state.lensStream = { getTracks: () => [{ stop: () => { lensStopped2++; } }] };
    const closeLens = await app.ctx.nexusAgentTurn('¡Nexus! Cerrar cámara lens', { speak: false, localOnly: true });
    assert.equal(closeLens.actions[0]?.name, 'stop_lens_camera');
    assert.equal(lensStopped2, 1);

    // 2. Iniciar cámara QR (abre vista QR) y apagar cámara QR (detiene MediaStream y oculta visor)
    const planStartQr = app.ctx.fastAgentPlan('Nexus, iniciar cámara qr');
    assert.equal(planStartQr?.action, 'start_camera');
    await app.ctx.nexusAgentTurn('Nexus, iniciar cámara qr', { speak: false, localOnly: true });
    assert.equal(app.state.view, 'qr');

    let qrStopped = 0;
    app.state.stream = { getTracks: () => [{ stop: () => { qrStopped++; } }] };
    const offQr = await app.ctx.nexusAgentTurn('Nexus, apagar cámara qr', { speak: false, localOnly: true });
    assert.equal(offQr.actions[0]?.name, 'stop_camera');
    assert.equal(offQr.actions[0]?.result.ok, true);
    assert.equal(qrStopped, 1);
    assert.equal(app.state.stream, null);
    assert.equal(app.elements.get('#qrStage').classList.contains('black'), true);

    const detQr = app.ctx.fastAgentPlan('Nexus, detener cámara qr');
    assert.equal(detQr?.action, 'stop_camera');

    // 3. Ir a inicio / volver a inicio / abrir inicio
    for (const phrase of ['Nexus, ir a inicio', 'Nexus, volver a inicio', 'Nexus, abrir inicio']) {
      app.state.view = 'inventory';
      const nav = await app.ctx.nexusAgentTurn(phrase, { speak: false, localOnly: true });
      assert.equal(nav.actions[0]?.name, 'open_view');
      assert.equal(app.state.view, 'dashboard');
    }

    // 4. Abrir ajustes / ir a ajustes / configuración
    for (const phrase of ['Nexus, abrir ajustes', 'Nexus, ir a ajustes', 'Nexus, abrir configuración']) {
      app.state.view = 'dashboard';
      const nav = await app.ctx.nexusAgentTurn(phrase, { speak: false, localOnly: true });
      assert.equal(nav.actions[0]?.name, 'open_view');
      assert.equal(app.state.view, 'settings');
    }

    // 5. Investigar sobre <palabras clave> -> navega a Documentos y busca en el índice invertido
    app.state.docs = [
      {
        name: 'Protocolo de titulación.pdf',
        path: 'local:titulacion.pdf',
        type: 'PDF',
        source: 'archivo local',
        chunks: ['Titulación ácido-base con fenolftaleína y bureta calibrada.'],
        relations: [],
        hasBlob: true
      },
      {
        name: 'Normas generales.pdf',
        path: 'local:normas.pdf',
        type: 'PDF',
        source: 'archivo local',
        chunks: ['Uso obligatorio de guardapolvo y antiparras.'],
        relations: [],
        hasBlob: true
      }
    ];
    app.ctx.rebuildDocTokenIndex(app.state.docs);

    for (const phrase of [
      'Nexus, investiga sobre fenolftaleína bureta',
      'Nexus, investigá sobre fenolftaleína bureta!',
      'Nexus, busca sobre fenolftaleína bureta',
      'Nexus, buscá sobre fenolftaleína bureta',
      'Nexus, investiga fenolftaleína bureta'
    ]) {
      app.state.view = 'dashboard';
      const res = await app.ctx.nexusAgentTurn(phrase, { speak: false, localOnly: true });
      assert.equal(res.actions[0]?.name, 'search_documents');
      assert.equal(app.state.view, 'documents');
      assert.equal(res.actions[0]?.result.data.count, 1);
      assert.equal(res.actions[0]?.result.data.results[0].path, 'local:titulacion.pdf');
    }

    // 6. Conserva comandos previos que ya funcionaban
    assert.equal(app.ctx.fastAgentPlan('Nexus, iniciar cámara lens')?.action, 'start_lens_camera');
    assert.equal(app.ctx.fastAgentPlan('Nexus, abrir documentos')?.action, 'open_view');
    assert.equal(app.ctx.fastAgentPlan('Nexus, abrir documentos')?.query, 'documents');
  });
});
