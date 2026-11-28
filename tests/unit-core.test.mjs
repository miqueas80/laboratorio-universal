import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadNexusKnowledge() {
  const code = readFileSync(resolve(root, 'offline/knowledge.js'), 'utf8');
  const context = vm.createContext({ globalThis: null });
  context.globalThis = context;
  vm.runInContext(code, context, { filename: 'offline/knowledge.js' });
  return context.NexusKnowledge;
}

function loadAppInternals({ confirmResult = true } = {}) {
  const source = readFileSync(resolve(root, 'app.js'), 'utf8');
  const exportHook = `
globalThis.__NEXUS_TEST__ = {
  ctx,
  state,
  ActionRegistry,
  validateAction,
  executeAssistantAction,
  resolveNaturalCalendarDate,
  parseNaturalCalendarDraft,
  canonicalId,
  validId,
  qrExtractId,
  normalizeLensNexusCode,
  calendarEvents,
  saveCalendarEvents,
  saveInventory,
  nextId
};
})();`;
  assert.match(source, /boot\(\);\s*\}\)\(\);\s*$/, 'app.js debe terminar con boot(); })();');
  const instrumented = source.replace(/boot\(\);\s*\}\)\(\);\s*$/, exportHook);

  const storageMap = new Map();
  const localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); }
  };

  const makeEl = () => ({
    textContent: '',
    innerHTML: '',
    value: '',
    style: {},
    dataset: {},
    disabled: false,
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() { return false; }
    },
    setAttribute() {},
    getAttribute() { return null; },
    addEventListener() {},
    focus() {},
    insertAdjacentHTML() {}
  });

  const document = {
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    createElement: () => makeEl(),
    addEventListener() {},
    activeElement: null
  };

  let confirmCalls = [];
  const confirmFn = (msg) => {
    confirmCalls.push(String(msg));
    return typeof confirmResult === 'function' ? confirmResult(msg) : Boolean(confirmResult);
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
    location: { href: 'https://escuela.example/lab/', hostname: 'escuela.example', pathname: '/lab/' },
    localStorage,
    navigator: { onLine: false },
    confirm: confirmFn,
    NEXUS_CONFIG: { xkiroGatewayUrl: '' }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  for (const rel of [
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'core/institutional-context.js',
    'core/inventory-catalog.js',
    'core/documents-qr.js',
    'core/lens-voice.js',
    'core/agent-calendar-xkiro.js'
  ]) {
    vm.runInContext(readFileSync(resolve(root, rel), 'utf8'), context, { filename: rel });
  }
  vm.runInContext(instrumented, context, { filename: 'app.js' });
  return {
    ...context.__NEXUS_TEST__,
    ctx: context.__NEXUS_TEST__.ctx,
    NexusSecurityIds: context.NexusSecurityIds,
    NexusInventoryDomain: context.NexusInventoryDomain,
    NexusCalendarDomain: context.NexusCalendarDomain,
    NexusInstitutionalContext: context.NexusInstitutionalContext,
    localStorage,
    getConfirmCalls: () => confirmCalls,
    resetConfirmCalls: () => { confirmCalls = []; },
    setConfirmResult: (next) => { confirmResult = next; }
  };
}

describe('ActionRegistry y seguridad de acciones', () => {
  test('bloquea prototype pollution en validateAction (__proto__, constructor, prototype)', () => {
    const app = loadAppInternals();

    const withProto = JSON.parse('{"action":"status","__proto__":{"polluted":true}}');
    assert.throws(() => app.validateAction(withProto), /Parámetros no permitidos/);

    assert.throws(
      () => app.validateAction({ action: 'status', constructor: { prototype: { hacked: true } } }),
      /Parámetros no permitidos/
    );
    assert.throws(
      () => app.validateAction({ action: 'status', prototype: {} }),
      /Parámetros no permitidos/
    );
    assert.equal(({}).polluted, undefined);
  });

  test('rechaza acciones desconocidas, parámetros inválidos y secuencias demasiado anidadas', () => {
    const app = loadAppInternals();

    assert.throws(() => app.validateAction({ action: 'drop_database' }), /Acción no disponible/);
    assert.throws(() => app.validateAction({ action: 'open_view', view: 'admin' }), /Valor no disponible/);
    assert.throws(() => app.validateAction({ action: 'status', extra: 'x' }), /Parámetro no admitido/);
    assert.throws(
      () => app.validateAction({ action: 'create_calendar_event', date: '2026-02-30', text: 'Revisión' }),
      /Fecha de calendario inválida/
    );

    const deepSequence = {
      action: 'sequence',
      steps: [{
        action: 'sequence',
        steps: [{
          action: 'sequence',
          steps: [{
            action: 'sequence',
            steps: [{ action: 'status' }]
          }]
        }]
      }]
    };
    assert.throws(() => app.validateAction(deepSequence), /Secuencia demasiado anidada/);
  });

  test('impide ejecutar acciones locales desde orígenes externos', async () => {
    const app = loadAppInternals();
    const res = await app.executeAssistantAction({ action: 'status' }, { speak: false, origin: 'external' });
    assert.equal(res.ok, false);
    assert.match(res.error, /servicios externos no tienen permiso/);
  });

  test('exige confirm:true y confirmación explícita del usuario en delete_inventory_item', async () => {
    const app = loadAppInternals({ confirmResult: false });
    const record = {
      id: 'NEXUS-X-0001',
      record: 1,
      originalNumber: '1',
      name: 'Ácido nítrico',
      formula: 'HNO3',
      physicalState: 'Líquido',
      presentation: '1 L',
      originalPackage: 'Botella ámbar',
      expiry: '',
      location: 'Armario A',
      notes: '',
      source: 'local'
    };
    assert.equal(app.saveInventory([record]), true);

    // Sin confirm: true no debe pedir confirmación ni borrar
    const noFlag = await app.executeAssistantAction(
      { action: 'delete_inventory_item', query: 'NEXUS-X-0001' },
      { speak: false, origin: 'local' }
    );
    assert.equal(noFlag.ok, false);
    assert.match(noFlag.error, /confirmación antes de eliminar/i);
    assert.equal(app.getConfirmCalls().length, 0);
    assert.equal(app.state.inventory.length, 1);

    // Con confirm: true pero usuario cancela en confirm()
    const cancelled = await app.executeAssistantAction(
      { action: 'delete_inventory_item', query: 'NEXUS-X-0001', confirm: true },
      { speak: false, origin: 'local' }
    );
    assert.equal(cancelled.ok, false);
    assert.match(cancelled.error, /Eliminación cancelada/);
    assert.equal(app.getConfirmCalls().length, 1);
    assert.equal(app.state.inventory.length, 1);

    // Con confirm: true y usuario acepta en confirm()
    app.setConfirmResult(true);
    const deleted = await app.executeAssistantAction(
      { action: 'delete_inventory_item', query: 'NEXUS-X-0001', confirm: true },
      { speak: false, origin: 'local' }
    );
    assert.equal(deleted.ok, true);
    assert.equal(deleted.result, 'NEXUS-X-0001');
    assert.equal(app.state.inventory.length, 0);
  });

  test('exige confirm:true y confirmación explícita en delete_calendar_event', async () => {
    const app = loadAppInternals({ confirmResult: false });
    app.saveCalendarEvents([{ date: '2026-12-01', text: 'Revisar balanza' }]);

    const noFlag = await app.executeAssistantAction(
      { action: 'delete_calendar_event', date: '2026-12-01', text: 'Revisar balanza' },
      { speak: false, origin: 'local' }
    );
    assert.equal(noFlag.ok, false);
    assert.equal(app.calendarEvents().length, 1);

    app.setConfirmResult(true);
    const confirmed = await app.executeAssistantAction(
      { action: 'delete_calendar_event', date: '2026-12-01', text: 'Revisar balanza', confirm: true },
      { speak: false, origin: 'local' }
    );
    assert.equal(confirmed.ok, true);
    assert.equal(app.calendarEvents().length, 0);
  });
});

describe('Parser de fechas naturales del calendario', () => {
  // Viernes 2026-11-27 12:00 hora local
  const now = new Date(2026, 10, 27, 12, 0, 0, 0);

  test('resuelve fechas relativas, ISO, numéricas y textuales en español', () => {
    const { resolveNaturalCalendarDate } = loadAppInternals();

    assert.equal(resolveNaturalCalendarDate('hoy', now), '2026-11-27');
    assert.equal(resolveNaturalCalendarDate('mañana', now), '2026-11-28');
    assert.equal(resolveNaturalCalendarDate('pasado mañana', now), '2026-11-29');
    assert.equal(resolveNaturalCalendarDate('reunión el 2026-12-05', now), '2026-12-05');
    assert.equal(resolveNaturalCalendarDate('2026-02-30', now), null);
    assert.equal(resolveNaturalCalendarDate('el 15/12/2026', now), '2026-12-15');
    // Fecha pasada sin año avanza al año siguiente
    assert.equal(resolveNaturalCalendarDate('el 10/01', now), '2027-01-10');
    assert.equal(resolveNaturalCalendarDate('el 5 de diciembre', now), '2026-12-05');
    assert.equal(resolveNaturalCalendarDate('el 3 de setiembre de 2027', now), '2027-09-03');
  });

  test('resuelve días de la semana con y sin "próximo"', () => {
    const { resolveNaturalCalendarDate } = loadAppInternals();

    // 2026-11-27 es viernes
    assert.equal(resolveNaturalCalendarDate('lunes', now), '2026-11-30');
    assert.equal(resolveNaturalCalendarDate('viernes', now), '2026-11-27');
    assert.equal(resolveNaturalCalendarDate('próximo viernes', now), '2026-12-04');
  });

  test('extrae borradores completos y parciales con parseNaturalCalendarDraft', () => {
    const { parseNaturalCalendarDraft } = loadAppInternals();

    const full = parseNaturalCalendarDraft('Nexus recordame mañana preparar reactivos', now);
    assert.deepEqual({ ...full }, {
      kind: 'calendar-create',
      date: '2026-11-28',
      text: 'preparar reactivos'
    });

    const missingDate = parseNaturalCalendarDraft('agendá revisar el inventario', now);
    assert.deepEqual({ ...missingDate }, {
      kind: 'calendar-create',
      date: '',
      text: 'revisar el inventario'
    });

    const missingText = parseNaturalCalendarDraft('agendá mañana', now);
    assert.deepEqual({ ...missingText }, {
      kind: 'calendar-create',
      date: '2026-11-28',
      text: ''
    });

    assert.equal(parseNaturalCalendarDraft('agregá sodio', now), null);
  });
});

describe('NexusKnowledge (offline/knowledge.js)', () => {
  const inventory = [
    { id: 'NEXUS-X-0001', name: 'Ácido nítrico', formula: 'HNO3', location: 'Armario A' },
    { id: 'NEXUS-X-0002', name: 'Ácido sulfúrico', formula: 'H2SO4', location: 'Armario A' },
    { id: 'NEXUS-X-0003', name: 'Hidróxido de sodio', formula: 'NaOH', location: 'Armario B' }
  ];
  const documents = [
    {
      name: 'Protocolo de titulación.pdf',
      path: 'local:Protocolo de titulación.pdf',
      chunks: [
        'Procedimiento estándar de titulación ácido-base usando fenolftaleína como indicador visual.',
        'Almacenar los reactivos corrosivos en bandeja de contención.'
      ]
    }
  ];

  test('normaliza términos, aplica alias y descarta stopwords', () => {
    const kb = loadNexusKnowledge();
    assert.deepEqual([...kb.terms('¿Dónde tenemos los ácidos nítricos y las probetas?')], ['acido', 'nitrico', 'probeta']);
    assert.deepEqual([...kb.terms('el la los de')], []);
  });

  test('encuentra evidencia exacta en inventario y tolera un error tipográfico en el nombre', () => {
    const kb = loadNexusKnowledge();

    const byName = kb.find('ácido nítrico', { inventory, documents });
    assert.equal(byName.supported, true);
    assert.equal(byName.type, 'inventory');
    assert.equal(byName.source, 'NEXUS-X-0001');

    const byFormula = kb.find('NaOH', { inventory, documents });
    assert.equal(byFormula.supported, true);
    assert.equal(byFormula.source, 'NEXUS-X-0003');

    const byTypo = kb.find('acido nitrco', { inventory, documents });
    assert.equal(byTypo.supported, true);
    assert.equal(byTypo.source, 'NEXUS-X-0001');
  });

  test('es conservador ante ambigüedad en inventario y ante consultas sin evidencia suficiente', () => {
    const kb = loadNexusKnowledge();

    const ambiguous = kb.find('ácido', { inventory, documents: [] });
    assert.equal(ambiguous.supported, false);
    assert.equal(ambiguous.reason, 'ambiguous-inventory');

    const onlyLocation = kb.find('Armario A', { inventory, documents });
    assert.equal(onlyLocation.supported, false);
    assert.equal(onlyLocation.reason, 'no-strong-match');

    const empty = kb.find('qué hay de', { inventory, documents });
    assert.equal(empty.supported, false);
    assert.equal(empty.reason, 'empty-terms');
  });

  test('recupera extracto citado desde documentos locales cuando no hay registro directo', () => {
    const kb = loadNexusKnowledge();

    const docHit = kb.find('fenolftaleína titulación', { inventory, documents });
    assert.equal(docHit.supported, true);
    assert.equal(docHit.type, 'document');
    assert.equal(docHit.title, 'Protocolo de titulación.pdf');
    assert.match(docHit.excerpt, /fenolftaleína/i);
  });
});

describe('Normalización de IDs y códigos QR / OCR', () => {
  test('canonicalId y validId normalizan y validan consistentemente IDs de 4 a 6 dígitos', () => {
    const { canonicalId, validId } = loadAppInternals();

    // 4 dígitos
    assert.equal(canonicalId('1'), 'NEXUS-X-0001');
    assert.equal(canonicalId('42'), 'NEXUS-X-0042');
    assert.equal(canonicalId('nx-7'), 'NEXUS-X-0007');
    assert.equal(canonicalId('NEXUS_X:123'), 'NEXUS-X-0123');
    assert.equal(canonicalId('00001'), 'NEXUS-X-0001');

    // 5 y 6 dígitos
    assert.equal(canonicalId('10000'), 'NEXUS-X-10000');
    assert.equal(canonicalId('nx-10000'), 'NEXUS-X-10000');
    assert.equal(canonicalId('99999'), 'NEXUS-X-99999');
    assert.equal(canonicalId('100000'), 'NEXUS-X-100000');
    assert.equal(canonicalId('NEXUS-X-999999'), 'NEXUS-X-999999');
    assert.equal(canonicalId('etiqueta-libre'), 'etiqueta-libre');

    // Validación consistente en rango 4..6 dígitos
    assert.equal(validId('NEXUS-X-0001'), true);
    assert.equal(validId('NEXUS-X-9999'), true);
    assert.equal(validId('NEXUS-X-10000'), true);
    assert.equal(validId('NEXUS-X-99999'), true);
    assert.equal(validId('NEXUS-X-100000'), true);
    assert.equal(validId('NEXUS-X-999999'), true);

    // Invariante: todo ID normalizado de 1..6 dígitos pasa validId()
    for (const raw of ['1', '9999', '10000', '99999', '100000', '999999']) {
      assert.equal(validId(canonicalId(raw)), true);
    }

    // Casos inválidos
    assert.equal(validId('NEXUS-X-1'), false);
    assert.equal(validId('NEXUS-X-123'), false);
    assert.equal(validId('NEXUS-X-00001'), false);
    assert.equal(validId('NEXUS-X-1000000'), false);
    assert.equal(validId('NEXUS-X-ABCD'), false);
    assert.equal(validId('NX-0001'), false);
    assert.equal(validId(''), false);
  });

  test('nextId genera secuencialmente IDs de 4, 5 y 6 dígitos y rechaza desbordamiento', () => {
    const { NexusInventoryDomain, validId } = loadAppInternals();

    assert.equal(NexusInventoryDomain.nextId([]), 'NEXUS-X-0001');
    assert.equal(NexusInventoryDomain.nextId([{ id: 'NEXUS-X-9999' }]), 'NEXUS-X-10000');
    assert.equal(NexusInventoryDomain.nextId([{ id: 'NEXUS-X-10000' }]), 'NEXUS-X-10001');
    assert.equal(NexusInventoryDomain.nextId([{ id: 'NEXUS-X-99999' }]), 'NEXUS-X-100000');
    assert.equal(NexusInventoryDomain.nextId([{ id: 'NEXUS-X-100000' }]), 'NEXUS-X-100001');
    assert.equal(validId(NexusInventoryDomain.nextId([{ id: 'NEXUS-X-9999' }])), true);
    assert.equal(validId(NexusInventoryDomain.nextId([{ id: 'NEXUS-X-99999' }])), true);
    assert.throws(() => NexusInventoryDomain.nextId([{ id: 'NEXUS-X-999999' }]), /límite máximo/);
  });

  test('qrExtractId extrae IDs de 4 a 6 dígitos desde códigos directos y URLs con parámetros', () => {
    const { qrExtractId, validId } = loadAppInternals();

    assert.equal(qrExtractId('NEXUS-X-0015'), 'NEXUS-X-0015');
    assert.equal(qrExtractId('https://escuela.github.io/lab/?id=NEXUS-X-42'), 'NEXUS-X-0042');
    assert.equal(qrExtractId('https://escuela.github.io/lab/nx_9#ficha'), 'NEXUS-X-0009');
    assert.equal(qrExtractId('0025/?origen=qr'), 'NEXUS-X-0025');
    assert.equal(qrExtractId('https://escuela.github.io/lab/?id=NEXUS-X-10000'), 'NEXUS-X-10000');
    assert.equal(qrExtractId('NEXUS-X-123456'), 'NEXUS-X-123456');
    assert.equal(validId(qrExtractId('NEXUS-X-10000')), true);
  });

  test('normalizeLensNexusCode corrige confusiones OCR (O→0, I→1) en 4 a 6 dígitos y descarta ruido', () => {
    const { normalizeLensNexusCode, validId } = loadAppInternals();

    assert.equal(normalizeLensNexusCode('NEXUS-X-00O7'), 'NEXUS-X-0007');
    assert.equal(normalizeLensNexusCode('NX I2'), 'NEXUS-X-0012');
    assert.equal(normalizeLensNexusCode('etiqueta NEXUS X 5 laboratorio'), 'NEXUS-X-0005');
    assert.equal(normalizeLensNexusCode('NEXUS-X-1000O'), 'NEXUS-X-10000');
    assert.equal(normalizeLensNexusCode('NX I23456'), 'NEXUS-X-123456');
    assert.equal(validId(normalizeLensNexusCode('NEXUS-X-1000O')), true);
    assert.equal(normalizeLensNexusCode('H2SO4 98% p.a.'), '');
  });
});

describe('Seguridad HTML/URL/CSV y respaldos de inventario (módulos core/)', () => {
  test('escapeHtml, safeExternalUrl y mitigación de CSV formula injection', () => {
    const { NexusSecurityIds } = loadAppInternals();

    assert.equal(
      NexusSecurityIds.escapeHtml('<script>"x" & \'y\'</script>'),
      '&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;'
    );
    assert.equal(NexusSecurityIds.safeExternalUrl('https://example.org/ficha'), 'https://example.org/ficha');
    assert.equal(NexusSecurityIds.safeExternalUrl('javascript:alert(1)'), '');
    assert.equal(NexusSecurityIds.safeExternalUrl('data:text/html,hi'), '');

    assert.equal(NexusSecurityIds.csvCell('=CMD|"/C calc"!A0'), '\'=CMD|"/C calc"!A0');
    assert.equal(NexusSecurityIds.csvCell('+1+1'), "'+1+1");
    assert.equal(NexusSecurityIds.csvCell('-2+3'), "'-2+3");
    assert.equal(NexusSecurityIds.csvCell('@SUM(A1:A2)'), "'@SUM(A1:A2)");
    assert.equal(NexusSecurityIds.csvCell('Ácido nítrico'), 'Ácido nítrico');

    const csv = NexusSecurityIds.buildInventoryCsv([
      {
        id: 'NEXUS-X-0001',
        originalNumber: '1',
        name: '=HYPERLINK("http://evil")',
        formula: 'HNO3',
        physicalState: 'Líquido',
        presentation: '1 "L"',
        originalPackage: '',
        expiry: '',
        location: 'Armario A',
        notes: ''
      }
    ]);
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.includes('"\'=HYPERLINK(""http://evil"")"'));
    assert.ok(csv.includes('"1 ""L"""'));
  });

  test('commitInventorySnapshot y restoreInventorySnapshot crean respaldo y detectan conflictos entre pestañas', () => {
    const { NexusInventoryDomain } = loadAppInternals();
    const store = new Map();
    const readStorage = k => (store.has(k) ? store.get(k) : null);
    const writeStorage = (k, v) => { store.set(k, String(v)); };

    const rec1 = NexusInventoryDomain.normalizeRecord({ id: '1', name: 'Ácido nítrico', formula: 'HNO3' }, 1);
    const rec2 = NexusInventoryDomain.normalizeRecord({ id: '2', name: 'Hidróxido de sodio', formula: 'NaOH' }, 2);

    const first = NexusInventoryDomain.commitInventorySnapshot({
      records: [rec1],
      expectedRaw: null,
      backup: false,
      readStorage,
      writeStorage,
      dbKey: 'db',
      recoveryKey: 'rec'
    });
    assert.equal(readStorage('db'), first.raw);
    assert.equal(readStorage('rec'), null);

    // Guardar con backup:true preserva el estado anterior en recoveryKey
    const second = NexusInventoryDomain.commitInventorySnapshot({
      records: [rec1, rec2],
      expectedRaw: first.raw,
      backup: true,
      readStorage,
      writeStorage,
      dbKey: 'db',
      recoveryKey: 'rec'
    });
    assert.equal(readStorage('rec'), first.raw);

    // Simular cambio desde otra pestaña: debe rechazar sobrescritura
    assert.throws(
      () => NexusInventoryDomain.commitInventorySnapshot({
        records: [rec1],
        expectedRaw: first.raw,
        backup: true,
        readStorage,
        writeStorage,
        dbKey: 'db',
        recoveryKey: 'rec'
      }),
      /cambió en otra pestaña/
    );

    // Restaurar copia anterior guarda el estado actual en beforeRestoreKey y recoveryKey
    const restored = NexusInventoryDomain.restoreInventorySnapshot({
      rawBackup: readStorage('rec'),
      expectedRaw: second.raw,
      readStorage,
      writeStorage,
      dbKey: 'db',
      recoveryKey: 'rec',
      beforeRestoreKey: 'before'
    });
    assert.equal(restored.records.length, 1);
    assert.equal(readStorage('db'), first.raw);
    assert.equal(readStorage('before'), second.raw);
    assert.equal(readStorage('rec'), second.raw);
  });

  test('INSTALL_SCOPE separa localStorage y DOC_DB por ruta institucional', () => {
    const { NexusInstitutionalContext } = loadAppInternals();
    const sharedStorage = new Map();
    const fakeStorage = {
      getItem: k => (sharedStorage.has(k) ? sharedStorage.get(k) : null),
      setItem: (k, v) => { sharedStorage.set(k, String(v)); },
      removeItem: k => { sharedStorage.delete(k); }
    };
    const fakeDom = { querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };

    const escA = NexusInstitutionalContext.createInstitutionalContext({
      DOM: fakeDom,
      location: { href: 'https://escuelas.github.io/tecnica-1/', hostname: 'escuelas.github.io', pathname: '/tecnica-1/' },
      localStorage: fakeStorage,
      navigator: { onLine: false }
    });
    const escB = NexusInstitutionalContext.createInstitutionalContext({
      DOM: fakeDom,
      location: { href: 'https://escuelas.github.io/tecnica-2/', hostname: 'escuelas.github.io', pathname: '/tecnica-2/' },
      localStorage: fakeStorage,
      navigator: { onLine: false }
    });

    assert.notEqual(escA.INSTALL_SCOPE, escB.INSTALL_SCOPE);
    assert.notEqual(escA.STORE_PREFIX, escB.STORE_PREFIX);
    assert.notEqual(escA.DOC_DB, escB.DOC_DB);
    escA.writeStorage('clave', 'valorA');
    assert.equal(escA.readStorage('clave'), 'valorA');
    assert.equal(escB.readStorage('clave'), null);
  });

  test('NEXUS Lens conserva criterio conservador: no confirma identidad química por similitud visual', () => {
    const app = loadAppInternals();
    const sanitized = app.ctx.sanitizeLensProviderAnalysis({
      category: 'frasco',
      hypothesis: 'Ácido nítrico concentrado',
      confidence: 92,
      objects: ['Ácido nítrico', 'botella ámbar'],
      visibleText: [],
      formulaCandidates: [],
      limitations: []
    });
    assert.equal(sanitized.hypothesis, 'Frasco o recipiente de laboratorio');
    assert.ok(sanitized.confidence <= 49);
    assert.equal(sanitized.uncertain, true);
    assert.ok(sanitized.rejectedClaims.length >= 1);

    app.state.inventory = [{ id: 'NEXUS-X-0001', name: 'Frasco de reactivo', formula: 'HNO3', location: 'Armario A' }];
    const fused = app.ctx.fuseLensLocalVision(
      { evidences: [] },
      {
        accepted: true,
        backend: 'WASM',
        model: 'MobileCLIP-S0',
        durationMs: 12,
        margin: 0.05,
        rejectGap: 0.05,
        candidates: [{ id: 'bottle', label: 'Frasco de reactivo', group: 'frasco', similarity: 0.42, chemicalContainer: true }]
      }
    );
    assert.equal(fused.status, 'hypothesis');
    assert.equal(fused.identity, null);
  });

  test('CSP endurecida en index.html sin scripts inline y rechazo de gateway no-HTTPS', () => {
    const html = readFileSync(resolve(root, 'index.html'), 'utf8');
    const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
    assert.ok(cspMatch, 'index.html debe declarar meta Content-Security-Policy');
    const csp = cspMatch[1];

    for (const directive of [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "connect-src 'self' https: blob: data:",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'none'"
    ]) {
      assert.ok(csp.includes(directive), `Falta directiva CSP: ${directive}`);
    }
    assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), 'script-src no debe permitir unsafe-inline');
    assert.ok(!/script-src[^;]*'unsafe-eval'/.test(csp), 'script-src no debe permitir unsafe-eval');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'index.html no debe contener scripts inline');

    const { NexusInstitutionalContext } = loadAppInternals();
    const fakeDom = { querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
    const fakeStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    const httpCtx = NexusInstitutionalContext.createInstitutionalContext({
      DOM: fakeDom,
      location: { href: 'https://escuela.example/lab/', hostname: 'escuela.example', pathname: '/lab/' },
      localStorage: fakeStorage,
      navigator: { onLine: false },
      config: { xkiroGatewayUrl: 'http://inseguro.example/api' }
    });
    assert.equal(httpCtx.XKIRO_API, '');

    const httpsCtx = NexusInstitutionalContext.createInstitutionalContext({
      DOM: fakeDom,
      location: { href: 'https://escuela.example/lab/', hostname: 'escuela.example', pathname: '/lab/' },
      localStorage: fakeStorage,
      navigator: { onLine: false },
      config: { xkiroGatewayUrl: 'https://gateway.escuela.example/v1/' }
    });
    assert.equal(httpsCtx.XKIRO_API, 'https://gateway.escuela.example/v1');
  });

  test('offline/v1/voice/vosk.js y su worker embebido no usan eval ni new Function (compatible con CSP estricta)', () => {
    const voskSrc = readFileSync(resolve(root, 'offline/v1/voice/vosk.js'), 'utf8');
    const match = voskSrc.match(/createBase64WorkerFactory\('([^']+)'/);
    assert.ok(match, 'vosk.js debe contener el worker Base64');
    const workerSrc = Buffer.from(match[1], 'base64').toString('utf8');
    assert.doesNotMatch(workerSrc, /\bnew\s+Function\s*\(|new_\s*\(\s*Function\b|\beval\s*\(/);
    assert.doesNotMatch(voskSrc, /\bnew\s+Function\s*\(|\beval\s*\(/);
  });
});
