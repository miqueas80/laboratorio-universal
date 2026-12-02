import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');

function loadOpenRouter(extra = {}) {
  const ctx = {
    console,
    URL,
    Response,
    TextEncoder,
    TextDecoder,
    crypto: globalThis.crypto,
    btoa: globalThis.btoa,
    ...extra
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  const code = fs.readFileSync(path.join(ROOT, 'core/ai-openrouter.js'), 'utf8');
  vm.runInContext(code, ctx, { filename: 'core/ai-openrouter.js' });
  return ctx.NexusOpenRouter;
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k)
  };
}

test('PKCE S256 y construcción de callback_url limpio para GitHub Pages', async () => {
  const OR = loadOpenRouter();
  const verifier = OR.generateCodeVerifier();
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
  assert.match(verifier, /^[A-Za-z0-9_-]+$/);

  const challenge = await OR.computeCodeChallenge(verifier);
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
  assert.equal(challenge, expected);

  const clean = OR.buildCleanCallbackUrl('https://miqueas80.github.io/laboratorio-universal/?foo=bar#hash');
  assert.equal(clean, 'https://miqueas80.github.io/laboratorio-universal/');

  const authUrl = new URL(OR.buildOpenRouterAuthUrl({ callbackUrl: clean, codeChallenge: challenge }));
  assert.equal(authUrl.origin + authUrl.pathname, 'https://openrouter.ai/auth');
  assert.equal(authUrl.searchParams.get('callback_url'), clean);
  assert.equal(authUrl.searchParams.get('code_challenge'), challenge);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
});

test('OAuth PKCE flujo completo: inicio, intercambio ?code=, limpieza con replaceState y desconexión', async () => {
  const OR = loadOpenRouter();
  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  const replaced = [];
  let redirectedTo = '';
  let exchangedPayload = null;

  const locationObj = {
    href: 'https://miqueas80.github.io/laboratorio-universal/?old=1',
    assign(url) { redirectedTo = url; }
  };
  const historyObj = {
    replaceState(_state, _title, url) { replaced.push(url); }
  };
  const mockFetch = async (url, opts) => {
    if (String(url) === OR.OPENROUTER_KEYS_URL) {
      exchangedPayload = JSON.parse(opts.body);
      return new Response(JSON.stringify({ key: 'sk-or-v1-test-key-123' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const mod = OR.createOpenRouterModule({
    location: locationObj,
    history: historyObj,
    navigator: { onLine: true },
    localStorage,
    sessionStorage,
    fetch: mockFetch
  });

  // 1) Iniciar conexión PKCE guarda or_code_verifier en sessionStorage y redirige a openrouter.ai/auth
  const started = await mod.startOpenRouterAuth();
  assert.equal(started.ok, true);
  assert.ok(redirectedTo.startsWith('https://openrouter.ai/auth?'));
  const savedVerifier = sessionStorage.getItem('or_code_verifier');
  assert.ok(savedVerifier);

  // 2) Regreso con ?code=... intercambia el código y limpia ?code= de la URL
  locationObj.href = 'https://miqueas80.github.io/laboratorio-universal/?code=auth_code_xyz&view=settings';
  const cb = await mod.handleOpenRouterCallback();
  assert.equal(cb.handled, true);
  assert.equal(cb.ok, true);
  assert.equal(mod.isOpenRouterConnected(), true);
  assert.equal(localStorage.getItem('openrouter_api_key'), 'sk-or-v1-test-key-123');
  assert.equal(sessionStorage.getItem('or_code_verifier'), null);
  assert.deepEqual(exchangedPayload, {
    code: 'auth_code_xyz',
    code_verifier: savedVerifier,
    code_challenge_method: 'S256'
  });
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0], '/laboratorio-universal/?view=settings');

  // 3) Desconexión borra clave y estado
  mod.disconnectOpenRouter();
  assert.equal(mod.isOpenRouterConnected(), false);
  assert.equal(localStorage.getItem('openrouter_api_key'), null);
});

test('askOpenRouter: consulta exitosa con openrouter/free y manejo de offline, 429 y 401 (revocada)', async () => {
  const OR = loadOpenRouter();
  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  let mode = 'ok';
  let lastRequest = null;
  const navigatorObj = { onLine: true };

  const mockFetch = async (url, opts) => {
    lastRequest = { url: String(url), headers: opts.headers, body: JSON.parse(opts.body) };
    if (mode === '429') return new Response('rate limited', { status: 429 });
    if (mode === '401') return new Response('unauthorized', { status: 401 });
    return new Response(JSON.stringify({
      model: 'openrouter/free',
      choices: [{ message: { content: 'Respuesta verificada desde OpenRouter.' } }]
    }), { status: 200 });
  };

  const mod = OR.createOpenRouterModule({
    location: { href: 'https://miqueas80.github.io/laboratorio-universal/' },
    navigator: navigatorObj,
    localStorage,
    sessionStorage,
    fetch: mockFetch
  });

  // Sin clave conectada
  const noKey = await mod.askOpenRouter('Hola');
  assert.equal(noKey.ok, false);
  assert.equal(noKey.needsAuth, true);

  // Con clave: modo offline
  localStorage.setItem('openrouter_api_key', 'sk-or-v1-active');
  navigatorObj.onLine = false;
  const offline = await mod.askOpenRouter('Hola');
  assert.equal(offline.ok, false);
  assert.equal(offline.offline, true);

  // Online exitoso con openrouter/free por defecto
  navigatorObj.onLine = true;
  const ok = await mod.askOpenRouter('Explicá pH');
  assert.equal(ok.ok, true);
  assert.equal(ok.answer, 'Respuesta verificada desde OpenRouter.');
  assert.equal(lastRequest.url, OR.OPENROUTER_CHAT_URL);
  assert.equal(lastRequest.body.model, 'openrouter/free');
  assert.equal(lastRequest.headers.Authorization, 'Bearer sk-or-v1-active');

  // 429 cuota agotada (conserva la clave)
  mode = '429';
  const limited = await mod.askOpenRouter('Hola');
  assert.equal(limited.ok, false);
  assert.equal(limited.rateLimited, true);
  assert.equal(mod.isOpenRouterConnected(), true);

  // 401 clave revocada (limpia clave automáticamente)
  mode = '401';
  const revoked = await mod.askOpenRouter('Hola');
  assert.equal(revoked.ok, false);
  assert.equal(revoked.revoked, true);
  assert.equal(mod.isOpenRouterConnected(), false);
});

test('askOpenRouter: reintenta automáticamente ante timeout o 503 y devuelve timedOut si agota intentos', async () => {
  const OR = loadOpenRouter({ setTimeout, clearTimeout, AbortController });
  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  localStorage.setItem('openrouter_api_key', 'sk-or-v1-retry');

  let attempts = 0;
  const mockFetch = async (_url, opts) => {
    attempts++;
    if (attempts === 1) {
      return await new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    return new Response(JSON.stringify({
      model: 'openrouter/free',
      choices: [{ message: { content: 'Recuperado en segundo intento.' } }]
    }), { status: 200 });
  };

  const mod = OR.createOpenRouterModule({
    location: { href: 'https://miqueas80.github.io/laboratorio-universal/' },
    navigator: { onLine: true },
    localStorage,
    sessionStorage,
    fetch: mockFetch
  });

  const recovered = await mod.askOpenRouter('Generar guía', { timeoutMs: 25, retries: 1 });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.answer, 'Recuperado en segundo intento.');
  assert.equal(attempts, 2);

  // Si todos los intentos agotan el tiempo de espera, retorna timedOut: true
  const alwaysSlowMod = OR.createOpenRouterModule({
    location: { href: 'https://miqueas80.github.io/laboratorio-universal/' },
    navigator: { onLine: true },
    localStorage,
    sessionStorage,
    fetch: (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })
  });
  const timedOut = await alwaysSlowMod.askOpenRouter('Generar guía', { timeoutMs: 15, retries: 1 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
  assert.match(timedOut.error, /Tiempo de espera agotado/);
});

test('CSP y Service Worker: habilita https://openrouter.ai en connect-src y NetworkOnly en sw.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(cspMatch);
  assert.ok(cspMatch[1].includes('https://openrouter.ai'));
  assert.ok(html.includes('id="openrouterConnectBtn"'));

  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert.ok(sw.includes('./core/ai-openrouter.js'));
  assert.ok(sw.includes("url.hostname==='openrouter.ai'"));
});

test('Limpieza total: no existen referencias residuales a xkiro en código fuente, configuración ni interfaz', () => {
  const files = [
    'app.js',
    'config.js',
    'index.html',
    'sw.js',
    'README.md',
    ...fs.readdirSync(path.join(ROOT, 'core')).map(f => path.join('core', f)),
    ...fs.readdirSync(path.join(ROOT, 'hardware')).map(f => path.join('hardware', f)),
    ...fs.readdirSync(path.join(ROOT, 'mascot')).filter(f => f.endsWith('.js')).map(f => path.join('mascot', f)),
    ...fs.readdirSync(path.join(ROOT, 'offline')).filter(f => f.endsWith('.js')).map(f => path.join('offline', f))
  ];
  for (const rel of files) {
    assert.doesNotMatch(rel, /xkiro/i, `Nombre de archivo residual encontrado: ${rel}`);
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(content, /xkiro/i, `Referencia residual a xkiro encontrada en: ${rel}`);
  }
});

test('Lens multimodal OpenRouter Vision: payload con image_url + OCR, fallback en cadena ante 429 y fallback local offline', async () => {
  const OR = loadOpenRouter();
  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  const navigatorObj = { onLine: true };
  const requests = [];
  let mode = 'fallback_second';

  const mockFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    requests.push({ url: String(url), model: body.model, messages: body.messages });
    if (mode === 'all_429') return new Response('rate limited', { status: 429 });
    if (mode === 'fallback_second' && requests.length === 1) {
      return new Response('rate limited', { status: 429 });
    }
    return new Response(JSON.stringify({
      model: body.model,
      choices: [{
        message: {
          content: JSON.stringify({
            title: 'Multímetro digital',
            category: 'Instrumento electrónico',
            description: 'Equipo de medición eléctrica portátil para voltaje, corriente y resistencia.',
            tags: ['electrónica', 'medición', 'multímetro'],
            details: 'Pantalla LCD, selector rotativo de rangos y puntas de prueba.',
            safetyWarnings: ['Verificar escala antes de medir tensión alterna.'],
            confidence: 88
          })
        }
      }]
    }), { status: 200 });
  };

  const mod = OR.createOpenRouterModule({
    location: { href: 'https://miqueas80.github.io/laboratorio-universal/' },
    navigator: navigatorObj,
    localStorage,
    sessionStorage,
    fetch: mockFetch
  });

  const sampleImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

  // 1) Sin clave conectada -> fallback transparente al motor local
  const noAuth = await mod.analyzeImageWithOpenRouter({ imageDataUrl: sampleImg, ocrText: 'UNI-T UT33' });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.fallbackToLocal, true);

  // 2) Con clave: primer modelo devuelve 429, segundo modelo responde JSON Google Lens-style
  localStorage.setItem('openrouter_api_key', 'sk-or-v1-vision-test');
  const ok = await mod.analyzeImageWithOpenRouter({ imageDataUrl: sampleImg, ocrText: 'UNI-T UT33' });
  assert.equal(ok.ok, true);
  assert.equal(ok.provider, 'openrouter-vision');
  assert.equal(ok.attempted.length, 2);
  assert.equal(ok.analysis.title, 'Multímetro digital');
  assert.equal(ok.analysis.category, 'Instrumento electrónico');
  assert.deepEqual([...ok.analysis.tags], ['electrónica', 'medición', 'multímetro']);
  assert.equal(ok.analysis.safetyWarnings.length, 1);

  // Verificar payload multimodal con image_url y texto OCR
  const userContent = requests[1].messages[1].content;
  assert.ok(Array.isArray(userContent));
  assert.ok(userContent.some(p => p.type === 'image_url' && p.image_url?.url === sampleImg));
  assert.ok(userContent.some(p => p.type === 'text' && p.text.includes('UNI-T UT33')));

  // 3) Todos los modelos devuelven 429 -> fallbackToLocal: true sin romper
  mode = 'all_429';
  const limited = await mod.analyzeImageWithOpenRouter({ imageDataUrl: sampleImg });
  assert.equal(limited.ok, false);
  assert.equal(limited.rateLimited, true);
  assert.equal(limited.fallbackToLocal, true);

  // 4) Sin conexión -> fallbackToLocal: true inmediato sin llamadas de red
  const prevReqs = requests.length;
  navigatorObj.onLine = false;
  const off = await mod.analyzeImageWithOpenRouter({ imageDataUrl: sampleImg });
  assert.equal(off.ok, false);
  assert.equal(off.offline, true);
  assert.equal(off.fallbackToLocal, true);
  assert.equal(requests.length, prevReqs);
});
