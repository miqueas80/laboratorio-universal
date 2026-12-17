import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function bootIntegratedApp({ confirmResult = true, caches = undefined, indexedDB = undefined } = {}) {
  const source = readFileSync(resolve(root, 'app.js'), 'utf8');
  const exportHook = `
globalThis.__NEXUS_INT__ = {
  ctx,
  state,
  STORE_PREFIX,
  DB_KEY,
  saveInventory,
  restoreInventoryBackup,
  handleStorageChange,
  executeAssistantAction,
  calendarEvents
};
})();`;
  const instrumented = source.replace(/boot\(\);\s*\}\)\(\);\s*$/, exportHook);

  const storageMap = new Map();
  const localStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: k => { storageMap.delete(k); }
  };

  const elements = new Map();
  const makeEl = (id = '') => {
    const listeners = new Map();
    const classes = new Set();
    return {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      style: {},
      dataset: {},
      disabled: false,
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: c => classes.has(c)
      },
      setAttribute() {},
      getAttribute() { return null; },
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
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
    setTimeout,
    clearTimeout,
    performance,
    document,
    location: { href: 'https://escuela.example/tecnica-7/', hostname: 'escuela.example', pathname: '/tecnica-7/' },
    localStorage,
    caches,
    indexedDB,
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
  return { ...context.__NEXUS_INT__, NexusKnowledge: context.NexusKnowledge, elements, storageMap };
}

describe('Integración y escalabilidad offline', () => {
  test('pagina progresivamente un inventario de 600 registros y mantiene búsqueda rápida', () => {
    const app = bootIntegratedApp();
    const records = [];
    for (let i = 1; i <= 600; i++) {
      records.push({
        id: `NEXUS-X-${String(i).padStart(4, '0')}`,
        record: i,
        originalNumber: String(i),
        name: i === 450 ? 'Permanganato de potasio' : `Reactivo técnico ${i}`,
        formula: i === 450 ? 'KMnO4' : `R${i}O2`,
        physicalState: 'Sólido',
        presentation: '500 g',
        originalPackage: 'Frasco',
        expiry: '',
        location: `Armario ${(i % 6) + 1}`,
        notes: '',
        source: 'local'
      });
    }
    assert.equal(app.saveInventory(records), true);

    const t0 = performance.now();
    app.ctx.renderInventory();
    const renderMs = performance.now() - t0;

    const tableHtml = app.elements.get('#inventoryTable').innerHTML;
    const trCount = (tableHtml.match(/<tr>/g) || []).length - 1; // descontar thead
    assert.equal(trCount, 100);
    assert.match(tableHtml, /data-inv-more="1"/);
    assert.match(app.elements.get('#inventorySummary').textContent, /Mostrando 100 de 600/);
    assert.ok(renderMs < 500, `renderInventory tardó demasiado: ${renderMs} ms`);

    // Al hacer clic en "Mostrar más", se suman 100 registros más vía delegación de eventos
    app.elements.get('#inventoryTable').dispatch('click', {
      target: { closest: () => ({ dataset: { invMore: '1' } }) }
    });
    const trCountAfter = (app.elements.get('#inventoryTable').innerHTML.match(/<tr>/g) || []).length - 1;
    assert.equal(trCountAfter, 200);

    // La búsqueda sigue encontrando el registro 450 fuera de la primera página
    const hits = app.ctx.searchLocal('KMnO4');
    assert.equal(hits[0]?.r.id, 'NEXUS-X-0450');
  });

  test('toLightDocMeta libera blobs pesados de RAM manteniendo hasBlob para carga bajo demanda', () => {
    const app = bootIntegratedApp();
    const heavyDoc = {
      name: 'Manual de seguridad.pdf',
      path: 'local:Manual de seguridad.pdf',
      type: 'PDF',
      size: 4_500_000,
      text: 'Protocolo de laboratorio...',
      chunks: ['Protocolo de laboratorio...'],
      relations: [],
      blob: { size: 4_500_000, type: 'application/pdf' }
    };
    const light = app.ctx.toLightDocMeta(heavyDoc);
    assert.equal(light.blob, undefined);
    assert.equal(light.hasBlob, true);
    assert.equal(light.path, heavyDoc.path);
  });

  test('sincronización entre pestañas (storage) actualiza inventario válido y protege ante datos corruptos', () => {
    const app = bootIntegratedApp({ confirmResult: true });
    const rec1 = {
      id: 'NEXUS-X-0001', record: 1, originalNumber: '1', name: 'Ácido sulfúrico',
      formula: 'H2SO4', physicalState: 'Líquido', presentation: '1 L', originalPackage: 'Botella',
      expiry: '', location: 'Armario A', notes: '', source: 'local'
    };
    assert.equal(app.saveInventory([rec1]), true);

    // Otra pestaña agrega un segundo registro válido
    const rec2 = { ...rec1, id: 'NEXUS-X-0002', record: 2, name: 'Etanol', formula: 'C2H5OH' };
    const nextRaw = JSON.stringify([rec1, rec2]);
    app.handleStorageChange({ key: app.STORE_PREFIX + app.DB_KEY, newValue: nextRaw });
    assert.equal(app.state.inventory.length, 2);
    assert.equal(app.state.inventoryReadOnly, false);

    // Otra pestaña escribe un payload corrupto -> pasa a solo lectura sin perder la vista local
    app.handleStorageChange({ key: app.STORE_PREFIX + app.DB_KEY, newValue: '{corrupt-json' });
    assert.equal(app.state.inventoryReadOnly, true);
    assert.equal(app.state.inventory.length, 2);
    assert.match(app.state.inventoryError, /Cambio externo no válido/);
  });

  test('flujo integrado de secuencia en ActionRegistry crea ítem, agenda evento y registra auditoría', async () => {
    const app = bootIntegratedApp();
    const res = await app.executeAssistantAction({
      action: 'sequence',
      steps: [
        { action: 'create_inventory_item', name: 'Sulfato de cobre', formula: 'CuSO4', location: 'Estante 2' },
        { action: 'create_calendar_event', date: '2026-12-10', text: 'Preparar solución CuSO4' },
        { action: 'status' }
      ]
    }, { speak: false, origin: 'local' });

    assert.equal(res.ok, true);
    assert.equal(res.results.length, 3);
    assert.equal(app.state.inventory.length, 1);
    assert.equal(app.state.inventory[0].id, 'NEXUS-X-0001');
    assert.equal(app.calendarEvents().length, 1);
    assert.equal(app.calendarEvents()[0].text, 'Preparar solución CuSO4');
    assert.ok(app.state.agentAudit.length >= 3);
  });

  test('índice invertido ligero acelera documentSearch, actualiza/elimina tokens y conserva NexusKnowledge conservador', () => {
    const app = bootIntegratedApp();
    const docs = [];
    for (let i = 1; i <= 150; i++) {
      docs.push({
        name: i === 117 ? 'Guía de espectrofotometría UV-Vis.pdf' : `Documento técnico ${i}.pdf`,
        path: `local:doc-${i}.pdf`,
        type: 'PDF',
        source: 'archivo local',
        chunks: [
          i === 117
            ? 'Calibración de espectrofotómetro con cubetas de cuarzo y dicromato de potasio.'
            : `Contenido general de laboratorio número ${i} sobre seguridad y orden.`
        ],
        relations: [],
        hasBlob: true
      });
    }
    app.state.docs = docs;
    app.ctx.rebuildDocTokenIndex(app.state.docs);

    const statsBefore = app.ctx.getDocTokenIndexStats();
    assert.equal(statsBefore.documents, 150);
    assert.ok(statsBefore.tokens > 20);

    // Búsqueda exacta y por prefijo/subcadena
    const exactHits = app.ctx.documentSearch('dicromato cuarzo');
    assert.equal(exactHits.length, 1);
    assert.equal(exactHits[0].d.path, 'local:doc-117.pdf');

    const prefixHits = app.ctx.documentSearch('espectrofot');
    assert.equal(prefixHits.length, 1);
    assert.equal(prefixHits[0].d.path, 'local:doc-117.pdf');

    // Re-indexar documento reemplaza tokens viejos por nuevos
    app.state.docs[116] = {
      ...app.state.docs[116],
      chunks: ['Procedimiento actualizado de cromatografía en capa fina.']
    };
    app.ctx.indexDocTokens(app.state.docs[116]);
    assert.equal(app.ctx.documentSearch('dicromato').length, 0);
    assert.equal(app.ctx.documentSearch('cromatografía').length, 1);

    // Eliminar documento limpia sus tokens del índice invertido
    app.state.docs = app.state.docs.filter(d => d.path !== 'local:doc-117.pdf');
    app.ctx.removeDocTokens('local:doc-117.pdf');
    assert.equal(app.ctx.documentSearch('cromatografía').length, 0);
    assert.equal(app.ctx.getDocTokenIndexStats().documents, 149);

    // NexusKnowledge mantiene su criterio conservador (sin inventar evidencia inexistente)
    const missingEvidence = app.NexusKnowledge.find('cromatografía capa fina', { inventory: [], documents: app.state.docs });
    assert.equal(missingEvidence.supported, false);
    assert.equal(missingEvidence.reason, 'no-strong-match');
  });

  test('desglose de almacenamiento por INSTALL_SCOPE y borrado individual con confirmación segura', async () => {
    const scopeA = encodeURIComponent('/tecnica-7/');
    const scopeB = encodeURIComponent('/otra-escuela/');
    const fakeCachesData = new Map([
      [`nexus-x-models:${scopeA}:v1`, new Map([
        ['vosk', { headers: { get: h => (h === 'Content-Length' ? '1048576' : null) } }],
        ['clip', { headers: { get: h => (h === 'Content-Length' ? '2097152' : null) } }]
      ])],
      [`nexus-x-models:${scopeB}:v1`, new Map([
        ['ajeno', { headers: { get: h => (h === 'Content-Length' ? '99999999' : null) } }]
      ])]
    ]);
    const fakeCaches = {
      keys: async () => [...fakeCachesData.keys()],
      open: async name => {
        const entries = fakeCachesData.get(name) || new Map();
        return {
          keys: async () => [...entries.keys()],
          match: async k => entries.get(k) || null
        };
      }
    };

    const deletedPaths = [];
    const fakeIndexedDB = {
      open: () => {
        const req = {};
        setTimeout(() => {
          req.result = {
            close() {},
            transaction: () => {
              const tx = {
                objectStore: () => ({
                  delete: p => {
                    deletedPaths.push(p);
                    setTimeout(() => tx.oncomplete?.(), 0);
                  }
                })
              };
              return tx;
            }
          };
          req.onsuccess?.();
        }, 0);
        return req;
      }
    };

    let allowConfirm = false;
    const app = bootIntegratedApp({
      confirmResult: () => allowConfirm,
      caches: fakeCaches,
      indexedDB: fakeIndexedDB
    });

    app.state.inventory = [{ id: 'NEXUS-X-0001', name: 'Ácido clorhídrico', formula: 'HCl', location: 'Armario 1' }];
    app.state.docs = [
      { name: 'Guía 1.pdf', path: 'local:guia-1.pdf', type: 'PDF', size: 512000, chunks: ['seguridad acido'], relations: [], hasBlob: true },
      { name: 'Guía 2.docx', path: 'local:guia-2.docx', type: 'DOCX', size: 256000, chunks: ['balanza analitica'], relations: [], hasBlob: true }
    ];
    app.ctx.rebuildDocTokenIndex(app.state.docs);

    const breakdown = await app.ctx.renderStorageBreakdown();
    assert.equal(breakdown.documents.count, 2);
    assert.equal(breakdown.documents.bytes, 768000);
    assert.equal(breakdown.offlineModels.count, 2);
    assert.equal(breakdown.offlineModels.bytes, 3145728); // ignora completamente scopeB
    assert.match(app.elements.get('#storageBreakdown').innerHTML, /Documentos \(IndexedDB\)/);
    assert.match(app.elements.get('#settingsDocManager').innerHTML, /Guía 1\.pdf/);

    // Cancelar confirmación conserva el documento
    allowConfirm = false;
    assert.equal(await app.ctx.confirmAndDeleteDocument('local:guia-1.pdf'), false);
    assert.equal(app.state.docs.length, 2);
    assert.equal(deletedPaths.length, 0);

    // Aceptar confirmación elimina solo ese documento sin tocar el inventario
    allowConfirm = true;
    assert.equal(await app.ctx.confirmAndDeleteDocument('local:guia-1.pdf'), true);
    assert.deepEqual(deletedPaths, ['local:guia-1.pdf']);
    assert.equal(app.state.docs.length, 1);
    assert.equal(app.ctx.documentSearch('seguridad').length, 0);
    assert.equal(app.state.inventory.length, 1);

    // Eliminar un path inexistente devuelve false sin error
    assert.equal(await app.ctx.confirmAndDeleteDocument('local:inexistente.pdf'), false);

    // Eliminar el último documento deja el índice invertido y el desglose en 0
    const broadcastEvents = [];
    app.state.dataChannel = { postMessage: msg => broadcastEvents.push(msg) };
    assert.equal(await app.ctx.confirmAndDeleteDocument('local:guia-2.docx'), true);
    assert.equal(app.state.docs.length, 0);
    assert.deepEqual({ ...app.ctx.getDocTokenIndexStats() }, { tokens: 0, documents: 0 });
    assert.equal(broadcastEvents.some(e => e?.type === 'documents-changed'), true);
    const afterBreakdown = await app.ctx.computeStorageBreakdown();
    assert.equal(afterBreakdown.documents.count, 0);
    assert.equal(afterBreakdown.documents.bytes, 0);
    assert.equal(app.state.inventory.length, 1);
  });

  test('índice invertido intersecta múltiples términos y se resincroniza automáticamente si cambia state.docs', () => {
    const app = bootIntegratedApp();
    // Mutación directa sin llamar rebuildDocTokenIndex: ensureDocTokenIndexSync debe reconstruir
    app.state.docs = [
      { name: 'A.pdf', path: 'local:a.pdf', type: 'PDF', source: 'local', chunks: ['titulacion con fenolftaleina'], relations: [] },
      { name: 'B.pdf', path: 'local:b.pdf', type: 'PDF', source: 'local', chunks: ['titulacion con naranja de metilo'], relations: [] },
      { name: 'C.pdf', path: 'local:c.pdf', type: 'PDF', source: 'local', chunks: ['almacenamiento de fenolftaleina'], relations: [] }
    ];
    // Solo A.pdf contiene ambos términos ("titulacion" y "fenolftaleina")
    const hits = app.ctx.documentSearch('titulación fenolftaleína');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].d.path, 'local:a.pdf');
    assert.equal(app.ctx.getDocTokenIndexStats().documents, 3);
  });

  test('paridad exacta de recursos precacheados entre sw.js (CORE) y app.js (collectDiagnostics)', () => {
    const swSrc = readFileSync(resolve(root, 'sw.js'), 'utf8');
    const appSrc = readFileSync(resolve(root, 'app.js'), 'utf8');
    const swMatch = swSrc.match(/const CORE=\[([\s\S]*?)\];/);
    const appMatch = appSrc.match(/const required=\[([\s\S]*?)\];/);
    assert.ok(swMatch && appMatch, 'Deben existir CORE en sw.js y required en app.js');
    const parseList = raw => [...vm.runInNewContext('[' + raw + ']')].map(p => new URL(p, 'https://example.com/app/').pathname).sort();
    const swList = parseList(swMatch[1]);
    const appList = parseList(appMatch[1]);
    assert.deepEqual(appList, swList);
  });
});
