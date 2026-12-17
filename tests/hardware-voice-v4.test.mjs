import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');

function loadScripts(files, baseEnv = {}) {
  const ctx = {
    console,
    URL,
    Event,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    performance: { now: () => Date.now() },
    location: { href: 'https://escuela.edu.ar/laboratorio-universal/index.html', pathname: '/laboratorio-universal/index.html' },
    navigator: { onLine: false },
    ...baseEnv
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

function createFakeBle({ responses = {}, delayMs = 2 } = {}) {
  const listeners = { status: [], device: [] };
  const writes = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const statusChar = {
    addEventListener(type, fn) { if (type === 'characteristicvaluechanged') listeners.status.push(fn); },
    async startNotifications() {}
  };
  const txChar = {
    async writeValueWithResponse(bytes) {
      const cmd = decoder.decode(bytes);
      writes.push(cmd);
      const reply = typeof responses[cmd] === 'function' ? responses[cmd](cmd) : responses[cmd];
      if (reply !== undefined && reply !== null) {
        setTimeout(() => {
          const buf = encoder.encode(reply);
          for (const fn of listeners.status) fn({ target: { value: buf } });
        }, delayMs);
      }
    }
  };
  const device = {
    name: 'NEXUS-ESP32',
    gatt: {
      connected: false,
      async connect() {
        this.connected = true;
        return {
          async getPrimaryService() {
            return {
              async getCharacteristic(uuid) {
                return uuid.startsWith('beb5483e') ? statusChar : txChar;
              }
            };
          }
        };
      },
      disconnect() {
        if (!this.connected) return;
        this.connected = false;
        for (const fn of listeners.device) fn();
      }
    },
    addEventListener(type, fn) { if (type === 'gattserverdisconnected') listeners.device.push(fn); }
  };
  const bluetooth = {
    async requestDevice() { return device; }
  };
  return { bluetooth, device, writes };
}

test('NexusHardwareBridge: parseCommand, BLE connect, serialized queue, metrics, LEDs y timeout', async () => {
  const { bluetooth, writes } = createFakeBle({
    responses: {
      TEMP: 'TEMP:23.5',
      PRESS: 'PRES:1012.4',
      HUM: 'HUM:54.0',
      LED_ON: 'ACK:LED_ON',
      LED2_OFF: 'ACK:LED2_OFF',
      LED_STATUS: 'LED:ON'
    }
  });
  const env = loadScripts(['hardware/bridge.js']);
  const bridge = new env.NexusHardwareBridge({ bluetooth, timeoutMs: 80 });

  assert.deepEqual({ ...bridge.parseCommand('Nexus, revisá la temperatura') }, { action: 'read_hardware_sensor', metric: 'temperature' });
  assert.deepEqual({ ...bridge.parseCommand('prendé foco 2') }, { action: 'set_hardware_led', id: 2, state: 'on' });
  assert.equal(bridge.parseCommand('qué es la temperatura'), null);

  await assert.rejects(() => bridge.command('REBOOT', 'ACK'), /no autorizada/i);
  await assert.rejects(() => bridge.readMetric('temperature'), /no está conectada/i);

  const snap = await bridge.connect();
  assert.equal(snap.connected, true);

  const [t, p, h] = await Promise.all([
    bridge.readMetric('temperature'),
    bridge.readMetric('pressure'),
    bridge.readMetric('humidity')
  ]);
  assert.deepEqual({ ...t }, { metric: 'temperature', value: 23.5, unit: '°C' });
  assert.deepEqual({ ...p }, { metric: 'pressure', value: 1012.4, unit: 'hPa' });
  assert.deepEqual({ ...h }, { metric: 'humidity', value: 54, unit: '%' });
  assert.deepEqual(writes.slice(0, 3), ['TEMP', 'PRESS', 'HUM']);

  const led1 = await bridge.setLed(1, true);
  assert.deepEqual({ ...led1 }, { id: 1, on: true });
  const led2 = await bridge.setLed(2, false);
  assert.deepEqual({ ...led2 }, { id: 2, on: false });
  const status1 = await bridge.getLedStatus(1);
  assert.deepEqual({ ...status1 }, { id: 1, on: true });

  await assert.rejects(() => bridge.setLed(3, true), /focos 1 y 2/i);

  // Timeout disconnect test
  const slowBle = createFakeBle({ responses: {} });
  const slowBridge = new env.NexusHardwareBridge({ bluetooth: slowBle.bluetooth, timeoutMs: 30 });
  await slowBridge.connect();
  await assert.rejects(() => slowBridge.readMetric('temperature'), /Tiempo de espera agotado/i);
  assert.equal(slowBridge.connected, false);
});

test('NexusHardwareMonitor: validación de reglas, armado obligatorio, disparo único, CSV y aislamiento INSTALL_SCOPE', async () => {
  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: k => map.delete(k)
    };
  };

  // Scope normalization: /lab/ and /lab/index.html must match; /lab-b/ must differ
  const envA1 = loadScripts(['hardware/monitor.js'], { location: { href: 'https://x.edu/lab/' } });
  const envA2 = loadScripts(['hardware/monitor.js'], { location: { href: 'https://x.edu/lab/index.html' } });
  const envB = loadScripts(['hardware/monitor.js'], { location: { href: 'https://x.edu/lab-b/' } });
  const mA1 = new envA1.NexusHardwareMonitor({ bridge: null, storage: makeStorage() });
  const mA2 = new envA2.NexusHardwareMonitor({ bridge: null, storage: makeStorage() });
  const mB = new envB.NexusHardwareMonitor({ bridge: null, storage: makeStorage() });
  assert.equal(mA1.dbName, mA2.dbName);
  assert.equal(mA1.settingsKey, mA2.settingsKey);
  assert.notEqual(mA1.dbName, mB.dbName);

  const ledCalls = [];
  const fakeBridge = {
    connected: true,
    subscribe: () => () => {},
    async setLed(id, on) { ledCalls.push({ id, on }); return { id, on }; }
  };
  const mon = new envA1.NexusHardwareMonitor({ bridge: fakeBridge, storage: makeStorage() });

  // Unarmed LED rule must be rejected
  assert.throws(() => mon.addRule({ metric: 'temperature', comparison: 'above', threshold: 30, action: 'led1_on', armed: false }), /habilitar la regla explícitamente/i);
  // Out-of-range threshold must be rejected
  assert.throws(() => mon.addRule({ metric: 'humidity', comparison: 'above', threshold: 150, action: 'alert' }), /fuera de rango/i);

  const alertRule = mon.addRule({ metric: 'temperature', comparison: 'above', threshold: 30, action: 'alert' });
  const ledRule = mon.addRule({ metric: 'temperature', comparison: 'above', threshold: 35, action: 'led1_on', armed: true });
  assert.ok(alertRule.id && ledRule.id);

  // evaluateRules requires running=true
  mon.running = true;
  const first = await mon.evaluateRules({ at: '2026-11-28T10:00:00.000Z', temperature: 36, pressure: 1010, humidity: 50 });
  assert.equal(first.length, 2);
  assert.equal(ledCalls.length, 1);
  assert.deepEqual(ledCalls[0], { id: 1, on: true });

  // Staying above threshold must NOT re-trigger
  const second = await mon.evaluateRules({ at: '2026-11-28T10:01:00.000Z', temperature: 37, pressure: 1010, humidity: 50 });
  assert.equal(second.length, 0);
  assert.equal(ledCalls.length, 1);

  // Clearing and crossing again triggers once more
  await mon.evaluateRules({ at: '2026-11-28T10:02:00.000Z', temperature: 25, pressure: 1010, humidity: 50 });
  const third = await mon.evaluateRules({ at: '2026-11-28T10:03:00.000Z', temperature: 36, pressure: 1010, humidity: 50 });
  assert.equal(third.length, 2);
  assert.equal(ledCalls.length, 2);

  const csv = mon.toCSV([{ at: '2026-11-28T10:00:00.000Z', temperature: 24.1, pressure: 1012, humidity: 48 }]);
  assert.equal(csv, 'timestamp_iso,temperature_c,pressure_hpa,humidity_pct\n2026-11-28T10:00:00.000Z,24.1,1012,48\n');
});

test('NexusVoiceLanguage (es-AR-v4): sensores, LEDs, negaciones, plurales y exclusión científica', () => {
  const env = loadScripts(['offline/voice-language.js']);
  const v4 = env.NexusVoiceLanguage;
  assert.equal(v4.version, 'es-AR-v4');

  // Natural sensor queries
  assert.deepEqual({ ...v4.plan('che me podrias decir cuantos grados hace') }, { action: 'read_hardware_sensor', metric: 'temperature' });
  assert.deepEqual({ ...v4.plan('revisa la presion atmosferica por favor') }, { action: 'read_hardware_sensor', metric: 'pressure' });
  assert.deepEqual({ ...v4.plan('que humedad hay') }, { action: 'read_hardware_sensor', metric: 'humidity' });

  // Scientific definitions must NOT trigger sensor reads
  assert.equal(v4.plan('que es la temperatura'), null);
  assert.equal(v4.plan('explicame como funciona la presion'), null);

  // Natural LED 1 & 2
  assert.deepEqual({ ...v4.plan('prendeme el primer foco por favor') }, { action: 'set_hardware_led', id: 1, state: 'on' });
  assert.deepEqual({ ...v4.plan('apaga la segunda luz') }, { action: 'set_hardware_led', id: 2, state: 'off' });

  // Negations and plural LEDs must be rejected
  assert.equal(v4.plan('no prendas el foco uno'), null);
  assert.equal(v4.plan('nunca apagues foco 2'), null);
  assert.equal(v4.plan('prende todos los focos'), null);
  assert.equal(v4.plan('apaga los dos leds'), null);
});

test('Integración ActionRegistry + nexusAgentTurn: hardware ESP32, Voice V4 y comandos previos', async () => {
  const env = loadScripts([
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'offline/voice-language.js',
    'hardware/bridge.js',
    'core/calendar.js',
    'core/agent-calendar.js'
  ]);

  const spoken = [];
  const views = [];
  const docQueries = [];
  const calls = { startQr: 0, stopQr: 0, stopLens: 0 };

  // Mock connected ESP32 on globalThis.NexusHardware
  env.NexusHardware = {
    connected: true,
    parseCommand: env.NexusHardware.parseCommand.bind(env.NexusHardware),
    async readMetric(metric) {
      return { metric, value: metric === 'temperature' ? 22.4 : 60, unit: metric === 'temperature' ? '°C' : '%' };
    },
    async setLed(id, on) {
      return { id, on };
    }
  };

  const state = {
    view: 'ai',
    web: false,
    inventory: [],
    docs: [],
    activity: [],
    agentHistory: [],
    agentAudit: [],
    docIndexReady: true
  };
  const health = { documents: 'disponible', errors: [] };
  const el = () => ({ textContent: '', innerHTML: '', value: '', classList: { toggle() {}, add() {}, remove() {} }, focus() {}, setAttribute() {} });
  const ctx = {
    $: el,
    $$: () => [],
    navigator: { onLine: false },
    state,
    health,
    installationStore: { getItem: () => null, setItem() {} },
    externalRequests: new Set(),
    writeStorage() {},
    readJsonStorage: (_k, d) => d,
    toast() {},
    showModal() {},
    saveActivity() {},
    fetchTimeout: async () => { throw new Error('offline'); },
    retryDelay: () => 1000,
    setView: v => { state.view = v; views.push(v); },
    updateNetworkStatus() {},
    speakText: t => spoken.push(t),
    searchLocal: () => [],
    documentSearch: q => { docQueries.push(q); return []; },
    renderDocuments() {},
    documentSummary: () => '',
    openDocumentViewer: async () => {},
    runIntegrity: () => ({ ok: true, recordCount: 0, uniqueIds: 0 }),
    startQr: async () => { calls.startQr++; return true; },
    stopQr: () => { calls.stopQr++; },
    stopLensCamera: () => { calls.stopLens++; }
  };

  const agent = env.NexusAgentCalendar.createAgentCalendarModule(ctx);
  assert.ok(agent.ActionRegistry.has('read_hardware_sensor'));
  assert.ok(agent.ActionRegistry.has('set_hardware_led'));

  // Hardware sensor via natural Voice V4
  const tempTurn = await agent.nexusAgentTurn('Nexus, cuántos grados hace', { speak: true, localOnly: true });
  assert.equal(tempTurn.actions[0]?.name, 'read_hardware_sensor');
  assert.equal(tempTurn.actions[0]?.result?.ok, true);
  assert.match(tempTurn.answer, /22,4 °C/);

  // Hardware LED via natural Voice V4
  const ledTurn = await agent.nexusAgentTurn('Nexus, prendeme el segundo foco por favor', { speak: true, localOnly: true });
  assert.equal(ledTurn.actions[0]?.name, 'set_hardware_led');
  assert.equal(ledTurn.actions[0]?.result?.ok, true);
  assert.match(ledTurn.answer, /Foco 2 encendido/);

  // Negated hardware command must NOT execute set_hardware_led
  const negTurn = await agent.nexusAgentTurn('Nexus, no prendas foco 1', { speak: false, localOnly: true });
  assert.equal(negTurn.actions.length, 0);

  // Scientific question must NOT execute read_hardware_sensor
  const sciTurn = await agent.nexusAgentTurn('Nexus, qué es la temperatura', { speak: false, localOnly: true });
  assert.equal(sciTurn.actions.length, 0);

  // Existing voice commands still work without regression
  await agent.nexusAgentTurn('Nexus, apagar cámara lens', { speak: false, localOnly: true });
  await agent.nexusAgentTurn('Nexus, iniciar cámara qr', { speak: false, localOnly: true });
  await agent.nexusAgentTurn('Nexus, apagar cámara qr', { speak: false, localOnly: true });
  await agent.nexusAgentTurn('Nexus, ir a inicio', { speak: false, localOnly: true });
  await agent.nexusAgentTurn('Nexus, abrir ajustes', { speak: false, localOnly: true });
  await agent.nexusAgentTurn('Nexus, investiga sobre ácidos fuertes', { speak: false, localOnly: true });

  assert.equal(calls.stopLens, 1);
  assert.equal(calls.startQr, 1);
  assert.equal(calls.stopQr, 1);
  assert.ok(views.includes('dashboard'));
  assert.ok(views.includes('settings'));
  assert.ok(docQueries.includes('acidos fuertes'));
});

test('Comandos de voz de modo internet (ON/OFF): variantes, disparo de handler UI e idempotencia', async () => {
  const env = loadScripts([
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'offline/voice-language.js',
    'hardware/bridge.js',
    'core/calendar.js',
    'core/agent-calendar.js'
  ]);

  const spoken = [];
  let clickCount = 0;
  let changeEvents = 0;
  let driveUiUpdates = 0;
  const webToggleBtn = {
    textContent: '🌐 Internet: OFF',
    title: '',
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    onclick: null,
    click() {
      clickCount++;
      this.onclick?.();
    },
    dispatchEvent(ev) {
      if (ev?.type === 'change') changeEvents++;
      return true;
    }
  };

  const state = {
    view: 'ai',
    web: false,
    inventory: [],
    docs: [],
    activity: [],
    agentHistory: [],
    agentAudit: [],
    docIndexReady: true
  };
  const health = { documents: 'disponible', errors: [] };
  const dummyEl = () => ({ textContent: '', innerHTML: '', value: '', classList: { toggle() {}, add() {}, remove() {} }, focus() {}, setAttribute() {} });

  const ctx = {
    $: sel => (sel === '#webToggle' ? webToggleBtn : dummyEl()),
    $$: () => [],
    navigator: { onLine: false },
    state,
    health,
    installationStore: { getItem: () => null, setItem() {} },
    externalRequests: new Set(),
    writeStorage() {},
    readJsonStorage: (_k, d) => d,
    toast() {},
    showModal() {},
    saveActivity() {},
    fetchTimeout: async () => { throw new Error('offline'); },
    retryDelay: () => 1000,
    setView(v) { state.view = v; },
    updateNetworkStatus() {},
    speakText: t => spoken.push(t),
    searchLocal: () => [],
    documentSearch: () => [],
    renderDocuments() {},
    documentSummary: () => '',
    openDocumentViewer: async () => {},
    runIntegrity: () => ({ ok: true, recordCount: 0, uniqueIds: 0 }),
    renderDriveSyncUI: async () => { driveUiUpdates++; }
  };

  const agent = env.NexusAgentCalendar.createAgentCalendarModule(ctx);
  // Mismo handler manual de app.js
  webToggleBtn.onclick = () => { agent.setInternetMode(!state.web, { silent: true }); };

  // 1) Todas las variantes de activar internet pasan de OFF a ON
  for (const phrase of [
    'Nexus, activar internet',
    'Nexus, encender internet',
    'Nexus, ¡prendé internet!',
    'Nexus, habilitar internet',
    'Nexus, conectar internet',
    'Nexus, internet ON'
  ]) {
    state.web = false;
    const prevClicks = clickCount;
    const turn = await agent.nexusAgentTurn(phrase, { speak: true, localOnly: true });
    assert.equal(turn.actions[0]?.name, 'toggle_web', `Falló reconocimiento para: ${phrase}`);
    assert.equal(turn.actions[0]?.args?.enabled, true);
    assert.equal(state.web, true, `Estado debe quedar ON para: ${phrase}`);
    assert.equal(webToggleBtn.attrs['aria-pressed'], 'true');
    assert.equal(clickCount, prevClicks + 1, `Debe disparar el handler UI real para: ${phrase}`);
  }
  assert.ok(changeEvents >= 6);
  assert.ok(driveUiUpdates >= 6);

  // 2) Todas las variantes de apagar internet pasan de ON a OFF
  for (const phrase of [
    'Nexus, apagar internet',
    'Nexus, desactivar internet',
    'Nexus, desconectar internet',
    'Nexus, cortar internet',
    'Nexus, internet off'
  ]) {
    state.web = true;
    const prevClicks = clickCount;
    const turn = await agent.nexusAgentTurn(phrase, { speak: true, localOnly: true });
    assert.equal(turn.actions[0]?.name, 'toggle_web', `Falló reconocimiento para: ${phrase}`);
    assert.equal(turn.actions[0]?.args?.enabled, false);
    assert.equal(state.web, false, `Estado debe quedar OFF para: ${phrase}`);
    assert.equal(webToggleBtn.attrs['aria-pressed'], 'false');
    assert.equal(clickCount, prevClicks + 1, `Debe disparar el handler UI real para: ${phrase}`);
  }

  // 3) Idempotencia: repetir ON cuando ya está ON NO lo apaga ni dispara click ciego
  state.web = true;
  const clicksBeforeIdemOn = clickCount;
  const idemOn = await agent.nexusAgentTurn('Nexus, activar internet', { speak: true, localOnly: true });
  assert.equal(idemOn.actions[0]?.result?.ok, true);
  assert.equal(state.web, true);
  assert.equal(clickCount, clicksBeforeIdemOn);
  assert.match(idemOn.answer, /ya está activado/i);

  // Idempotencia: repetir OFF cuando ya está OFF NO lo prende ni dispara click ciego
  state.web = false;
  const clicksBeforeIdemOff = clickCount;
  const idemOff = await agent.nexusAgentTurn('Nexus, apagar internet', { speak: true, localOnly: true });
  assert.equal(idemOff.actions[0]?.result?.ok, true);
  assert.equal(state.web, false);
  assert.equal(clickCount, clicksBeforeIdemOff);
  assert.match(idemOff.answer, /ya está desactivado/i);

  // 4) Verificar que la interfaz documenta ambos comandos
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('Nexus, activar internet'));
  assert.ok(html.includes('Nexus, apagar internet'));
});

test('Comando de voz sincronizar documentos con Google Drive: variantes, avisos sin internet/sesión y ejecución real', async () => {
  const env = loadScripts([
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'offline/voice-language.js',
    'hardware/bridge.js',
    'core/calendar.js',
    'core/agent-calendar.js'
  ]);

  const syncCalls = [];
  let driveConnected = false;
  let driveSyncResult = { ok: true, pushed: 2, pulled: 1, backedUpCount: 3 };

  const state = {
    view: 'ai',
    web: false,
    inventory: [],
    docs: [],
    activity: [],
    agentHistory: [],
    agentAudit: [],
    docIndexReady: true
  };
  const health = { documents: 'disponible', errors: [] };
  const dummyEl = () => ({ textContent: '', innerHTML: '', value: '', classList: { toggle() {}, add() {}, remove() {} }, focus() {}, setAttribute() {} });

  const ctx = {
    $: dummyEl,
    $$: () => [],
    navigator: { onLine: true },
    state,
    health,
    installationStore: { getItem: () => null, setItem() {} },
    externalRequests: new Set(),
    writeStorage() {},
    readJsonStorage: (_k, d) => d,
    toast() {},
    showModal() {},
    saveActivity() {},
    fetchTimeout: async () => { throw new Error('offline'); },
    retryDelay: () => 1000,
    setView(v) { state.view = v; },
    updateNetworkStatus() {},
    speakText() {},
    searchLocal: () => [],
    documentSearch: () => [],
    renderDocuments() {},
    documentSummary: () => '',
    openDocumentViewer: async () => {},
    runIntegrity: () => ({ ok: true, recordCount: 0, uniqueIds: 0 }),
    getSyncMeta: () => ({ connected: driveConnected, hasToken: driveConnected }),
    syncNow: async opts => {
      syncCalls.push(opts);
      return driveSyncResult;
    }
  };

  const agent = env.NexusAgentCalendar.createAgentCalendarModule(ctx);

  // 1) Internet OFF -> avisa que primero hay que activar internet y NO invoca syncNow
  state.web = false;
  driveConnected = true;
  const offTurn = await agent.nexusAgentTurn('Nexus, sincronizar documentos', { speak: false, localOnly: true });
  assert.equal(offTurn.actions[0]?.name, 'sync_drive');
  assert.equal(offTurn.actions[0]?.result?.ok, false);
  assert.match(offTurn.answer, /activar internet/i);
  assert.equal(syncCalls.length, 0);

  // 2) Internet ON pero Google Drive desconectado -> avisa conectar desde interfaz y NO invoca syncNow
  state.web = true;
  driveConnected = false;
  const noAuthTurn = await agent.nexusAgentTurn('Nexus, sincronizar documentos', { speak: false, localOnly: true });
  assert.equal(noAuthTurn.actions[0]?.name, 'sync_drive');
  assert.equal(noAuthTurn.actions[0]?.result?.ok, false);
  assert.match(noAuthTurn.answer, /Google Drive no está conectado/i);
  assert.equal(syncCalls.length, 0);

  // 3) Internet ON y Google Drive conectado -> todas las variantes disparan syncNow({ interactive: false, reason: 'voice' })
  state.web = true;
  driveConnected = true;
  for (const phrase of [
    'Nexus, sincronizar documentos',
    'Nexus, ¡sincronizá ahora!',
    'Nexus, sincronizar drive',
    'Nexus, respaldar documentos',
    'Nexus, subir documentos'
  ]) {
    const prev = syncCalls.length;
    const turn = await agent.nexusAgentTurn(phrase, { speak: false, localOnly: true });
    assert.equal(turn.actions[0]?.name, 'sync_drive', `Falló reconocimiento para: ${phrase}`);
    assert.equal(turn.actions[0]?.result?.ok, true, `Debe sincronizar para: ${phrase}`);
    assert.equal(syncCalls.length, prev + 1);
    assert.equal(syncCalls.at(-1).interactive, false);
    assert.match(turn.answer, /2 subido\(s\), 1 recibido\(s\)/);
  }

  // 4) Sesión expirada devuelta por syncNow -> aviso claro sin abrir popup
  driveSyncResult = { ok: false, needsAuth: true, sessionExpired: true };
  const expTurn = await agent.nexusAgentTurn('Nexus, sincronizar drive', { speak: false, localOnly: true });
  assert.equal(expTurn.actions[0]?.result?.ok, false);
  assert.match(expTurn.answer, /sesión de Google Drive expiró/i);

  // 5) Documentado en la interfaz visible
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('Nexus, sincronizar documentos'));
});

test('Voz natural es-AR: recordatorios/notas locales, voseo argentino y derivación limpia a NEXUS IA (OpenRouter)', async () => {
  const env = loadScripts([
    'core/security-ids.js',
    'core/inventory-domain.js',
    'core/calendar-domain.js',
    'offline/voice-language.js',
    'hardware/bridge.js',
    'core/calendar.js',
    'core/agent-calendar.js'
  ]);

  const storage = new Map();
  const openRouterPrompts = [];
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
  const health = { documents: 'disponible', errors: [] };
  const dummyEl = () => ({ textContent: '', innerHTML: '', value: '', classList: { toggle() {}, add() {}, remove() {} }, focus() {}, setAttribute() {} });

  const ctx = {
    $: dummyEl,
    $$: () => [],
    navigator: { onLine: true },
    state,
    health,
    externalRequests: new Set(),
    writeStorage: (k, v) => storage.set(k, String(v)),
    readJsonStorage: (k, d) => (storage.has(k) ? JSON.parse(storage.get(k)) : d),
    readStorageStrict: k => (storage.has(k) ? storage.get(k) : null),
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
    runIntegrity: () => ({ ok: true, recordCount: 0, uniqueIds: 0 }),
    isOpenRouterConnected: () => true,
    askOpenRouter: async (prompt, opts) => {
      openRouterPrompts.push({ prompt, opts });
      return { ok: true, answer: 'Por la dispersión de Rayleigh en la atmósfera.', model: 'openrouter/free' };
    }
  };

  const agent = env.NexusAgentCalendar.createAgentCalendarModule(ctx);

  // 1) "Nexus, recuérdame comprar pan" -> guarda nota local y confirma exactamente
  const t1 = await agent.nexusAgentTurn('Nexus, recuérdame comprar pan', { speak: false, localOnly: true, allowOpenRouterChat: true });
  assert.equal(t1.actions[0]?.name, 'create_note');
  assert.equal(t1.actions[0]?.result?.ok, true);
  assert.match(t1.answer, /Anotado: comprar pan/i);

  // 2) Voseo argentino con "Che Nexus, haceme acordar de..." y hora relativa
  const t2 = await agent.nexusAgentTurn('Che Nexus, haceme acordar de revisar la balanza a las 18', { speak: false, localOnly: true, allowOpenRouterChat: true });
  assert.equal(t2.actions[0]?.name, 'create_note');
  assert.equal(t2.actions[0]?.result?.result?.time, '18');
  assert.match(t2.answer, /Anotado: revisar la balanza a las 18/i);

  // 3) "Oye Nexus, anotá..." y "Nexus, guardá..."
  const t3 = await agent.nexusAgentTurn('Oye Nexus, anotá llamar al proveedor', { speak: false, localOnly: true, allowOpenRouterChat: true });
  assert.equal(t3.actions[0]?.name, 'create_note');
  assert.match(t3.answer, /Anotado: llamar al proveedor/i);

  const t4 = await agent.nexusAgentTurn('Nexus, guardá nota calibrar pHmetro', { speak: false, localOnly: true, allowOpenRouterChat: true });
  assert.equal(t4.actions[0]?.name, 'create_note');
  assert.equal(agent.localNotes().length, 4);

  // 4) Recordatorio con fecha relativa ("mañana") sigue creando evento en calendario
  const t5 = await agent.nexusAgentTurn('Nexus, recordame mañana preparar soluciones', { speak: false, localOnly: true, allowOpenRouterChat: true });
  assert.equal(t5.actions[0]?.name, 'create_calendar_event');
  assert.equal(t5.actions[0]?.result?.ok, true);

  // 5) Pregunta libre tras "Che Nexus," deriva íntegra y limpia a OpenRouter sin deformarse
  const t6 = await agent.nexusAgentTurn('Che Nexus, ¿por qué el cielo es azul?', { speak: false, localOnly: true, allowOpenRouterChat: true });
  assert.equal(t6.actions.length, 0);
  assert.equal(openRouterPrompts.length, 1);
  assert.equal(openRouterPrompts[0].prompt, 'por qué el cielo es azul');
  assert.match(t6.answer, /dispersión de Rayleigh/i);
});
