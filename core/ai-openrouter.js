/* NEXUS-X · Módulo opcional y desacoplado de OpenRouter OAuth PKCE (S256).
 * Proveedor de IA complementario: nunca bloquea el arranque offline-first ni altera xKiro o motores locales. */
(function (root) {
  'use strict';

  const OPENROUTER_AUTH_URL = 'https://openrouter.ai/auth';
  const OPENROUTER_KEYS_URL = 'https://openrouter.ai/api/v1/auth/keys';
  const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
  const DEFAULT_MODEL = 'openrouter/free';
  const VERIFIER_SESSION_KEY = 'or_code_verifier';
  const API_KEY_STORAGE_KEY = 'openrouter_api_key';

  function base64UrlEncode(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
    const b64 = typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(arr).toString('base64');
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function generateCodeVerifier(byteLength = 48, cryptoObj = globalThis.crypto) {
    if (!cryptoObj?.getRandomValues) {
      throw new Error('Web Crypto no disponible para generar PKCE.');
    }
    const random = new Uint8Array(byteLength);
    cryptoObj.getRandomValues(random);
    return base64UrlEncode(random);
  }

  async function computeCodeChallenge(verifier, cryptoObj = globalThis.crypto) {
    if (!cryptoObj?.subtle?.digest) {
      throw new Error('crypto.subtle.digest no disponible para PKCE S256.');
    }
    const data = new TextEncoder().encode(String(verifier || ''));
    const digest = await cryptoObj.subtle.digest('SHA-256', data);
    return base64UrlEncode(new Uint8Array(digest));
  }

  function buildCleanCallbackUrl(href = globalThis.location?.href || 'http://localhost/') {
    const url = new URL(String(href));
    url.search = '';
    url.hash = '';
    return url.href;
  }

  function buildOpenRouterAuthUrl({ callbackUrl, codeChallenge }) {
    const url = new URL(OPENROUTER_AUTH_URL);
    url.searchParams.set('callback_url', callbackUrl);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.href;
  }

  function createOpenRouterModule(ctx = {}) {
    const $ = ctx.$ || (() => null);
    const locationObj = ctx.location || globalThis.location;
    const historyObj = ctx.history || globalThis.history;
    const navigatorObj = ctx.navigator || globalThis.navigator || { onLine: true };
    const localStorageObj = ctx.localStorage || globalThis.localStorage;
    const sessionStorageObj = ctx.sessionStorage || globalThis.sessionStorage;
    const cryptoObj = ctx.crypto || globalThis.crypto;
    const fetchImpl = (...args) => (ctx.fetch || globalThis.fetch)(...args);
    const toast = ctx.toast || (() => {});
    const saveActivity = ctx.saveActivity || (() => {});

    let lastStatus = '';
    let busy = false;

    function getApiKey() {
      try { return String(localStorageObj?.getItem?.(API_KEY_STORAGE_KEY) || '').trim(); }
      catch { return ''; }
    }

    function isConnected() {
      return Boolean(getApiKey());
    }

    function disconnectOpenRouter() {
      try { localStorageObj?.removeItem?.(API_KEY_STORAGE_KEY); } catch {}
      try { sessionStorageObj?.removeItem?.(VERIFIER_SESSION_KEY); } catch {}
      lastStatus = 'OpenRouter desconectado.';
      saveActivity('OpenRouter desconectado');
      toast('OpenRouter desconectado; la clave local fue eliminada.');
      renderOpenRouterUI();
      return { ok: true, connected: false };
    }

    async function startOpenRouterAuth() {
      if (!navigatorObj.onLine) {
        const msg = 'Sin conexión: conectate a Internet para autorizar OpenRouter.';
        lastStatus = msg;
        toast(msg);
        renderOpenRouterUI();
        return { ok: false, offline: true, error: msg };
      }
      const verifier = generateCodeVerifier(48, cryptoObj);
      const challenge = await computeCodeChallenge(verifier, cryptoObj);
      const callbackUrl = buildCleanCallbackUrl(locationObj?.href);
      try {
        sessionStorageObj?.setItem?.(VERIFIER_SESSION_KEY, verifier);
      } catch (e) {
        throw new Error('No se pudo guardar or_code_verifier en sessionStorage: ' + (e?.message || e));
      }
      const authUrl = buildOpenRouterAuthUrl({ callbackUrl, codeChallenge: challenge });
      if (typeof locationObj?.assign === 'function') {
        locationObj.assign(authUrl);
      }
      return { ok: true, authUrl, callbackUrl, codeChallenge: challenge };
    }

    async function handleOpenRouterCallback() {
      if (!locationObj?.href) return { handled: false };
      let parsed;
      try { parsed = new URL(locationObj.href); } catch { return { handled: false }; }
      const code = parsed.searchParams.get('code');
      if (!code) return { handled: false };

      // Limpiar ?code= de la URL inmediatamente para evitar reintentos o fugas en historial
      parsed.searchParams.delete('code');
      const cleanedHref = parsed.pathname + (parsed.search ? parsed.search : '') + (parsed.hash ? parsed.hash : '');
      try { historyObj?.replaceState?.(null, '', cleanedHref); } catch {}

      let verifier = '';
      try { verifier = String(sessionStorageObj?.getItem?.(VERIFIER_SESSION_KEY) || '').trim(); } catch {}
      try { sessionStorageObj?.removeItem?.(VERIFIER_SESSION_KEY); } catch {}

      if (!verifier) {
        lastStatus = 'No se encontró or_code_verifier para completar el intercambio OAuth PKCE.';
        renderOpenRouterUI();
        return { handled: true, ok: false, error: lastStatus };
      }

      busy = true;
      lastStatus = 'Intercambiando código OAuth con OpenRouter…';
      renderOpenRouterUI();

      try {
        const res = await fetchImpl(OPENROUTER_KEYS_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code,
            code_verifier: verifier,
            code_challenge_method: 'S256'
          }),
          cache: 'no-store'
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          throw new Error(`OpenRouter OAuth HTTP ${res.status}${detail ? ': ' + detail.slice(0, 120) : ''}`);
        }
        const data = await res.json();
        const key = String(data?.key || '').trim();
        if (!key) throw new Error('OpenRouter no devolvió una clave válida.');
        localStorageObj?.setItem?.(API_KEY_STORAGE_KEY, key);
        lastStatus = 'Conectado con OpenRouter (modelo gratuito por defecto).';
        saveActivity('OpenRouter conectado mediante OAuth PKCE');
        toast('OpenRouter conectado correctamente.');
        return { handled: true, ok: true, connected: true };
      } catch (e) {
        lastStatus = e?.message || String(e);
        toast('No se pudo conectar OpenRouter: ' + lastStatus);
        return { handled: true, ok: false, error: lastStatus };
      } finally {
        busy = false;
        renderOpenRouterUI();
      }
    }

    async function askOpenRouter(prompt, {
      model = DEFAULT_MODEL,
      systemPrompt = 'Respondé en español de forma clara y concisa. Nunca inventes datos de laboratorio.',
      context = '',
      maxTokens = 1200,
      temperature = 0.2
    } = {}) {
      const q = String(prompt || '').trim();
      if (!q) return { ok: false, error: 'La consulta está vacía.' };
      if (!navigatorObj.onLine) {
        return { ok: false, offline: true, error: 'Sin conexión: OpenRouter requiere Internet. El modo local sigue disponible.' };
      }
      const apiKey = getApiKey();
      if (!apiKey) {
        return { ok: false, needsAuth: true, error: 'OpenRouter no está conectado. Conectalo en Ajustes.' };
      }

      const messages = [];
      if (systemPrompt) messages.push({ role: 'system', content: String(systemPrompt) });
      const userContent = context
        ? `CONTEXTO LOCAL:\n${String(context).slice(0, 6000)}\n\nCONSULTA:\n${q.slice(0, 6000)}`
        : q.slice(0, 6000);
      messages.push({ role: 'user', content: userContent });

      try {
        const res = await fetchImpl(OPENROUTER_CHAT_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
            'HTTP-Referer': buildCleanCallbackUrl(locationObj?.href),
            'X-Title': 'NEXUS-X Laboratorio Universal'
          },
          body: JSON.stringify({
            model: String(model || DEFAULT_MODEL),
            messages,
            max_tokens: maxTokens,
            temperature
          }),
          cache: 'no-store'
        });

        if (res.status === 401) {
          try { localStorageObj?.removeItem?.(API_KEY_STORAGE_KEY); } catch {}
          lastStatus = 'Clave de OpenRouter revocada o inválida (HTTP 401). Volvé a conectar tu cuenta.';
          renderOpenRouterUI();
          return { ok: false, status: 401, revoked: true, error: lastStatus };
        }
        if (res.status === 429) {
          lastStatus = 'Cuota temporal agotada en OpenRouter (HTTP 429). Reintentá en unos minutos.';
          renderOpenRouterUI();
          return { ok: false, status: 429, rateLimited: true, error: lastStatus };
        }
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          return { ok: false, status: res.status, error: `OpenRouter HTTP ${res.status}${detail ? ': ' + detail.slice(0, 140) : ''}` };
        }

        const data = await res.json();
        const raw = data?.choices?.[0]?.message?.content;
        const answer = Array.isArray(raw)
          ? raw.map(p => (typeof p === 'string' ? p : String(p?.text || ''))).join('').trim()
          : String(raw || '').trim();
        if (!answer) return { ok: false, error: 'OpenRouter devolvió una respuesta vacía.' };
        return { ok: true, answer, model: data?.model || model, provider: 'openrouter' };
      } catch (e) {
        return { ok: false, error: 'Error de red con OpenRouter: ' + (e?.message || e) };
      }
    }

    function renderOpenRouterUI() {
      const box = $('#openrouterStatus');
      const connectBtn = $('#openrouterConnectBtn');
      const disconnectBtn = $('#openrouterDisconnectBtn');
      const testBtn = $('#openrouterTestBtn');
      const connected = isConnected();
      if (box) {
        box.textContent = busy
          ? 'Conectando con OpenRouter…'
          : connected
            ? (lastStatus || `Conectado · modelo por defecto: ${DEFAULT_MODEL}`)
            : (lastStatus || 'Sin conectar · opcional (el modo local y xKiro siguen intactos)');
      }
      if (connectBtn) {
        connectBtn.hidden = connected;
        connectBtn.disabled = busy;
      }
      if (disconnectBtn) disconnectBtn.hidden = !connected;
      if (testBtn) {
        testBtn.hidden = !connected;
        testBtn.disabled = busy;
      }
    }

    function initOpenRouterUI() {
      const connectBtn = $('#openrouterConnectBtn');
      if (connectBtn) {
        connectBtn.onclick = () => startOpenRouterAuth().catch(e => {
          lastStatus = e?.message || String(e);
          toast(lastStatus);
          renderOpenRouterUI();
        });
      }
      const disconnectBtn = $('#openrouterDisconnectBtn');
      if (disconnectBtn) {
        disconnectBtn.onclick = () => disconnectOpenRouter();
      }
      const testBtn = $('#openrouterTestBtn');
      if (testBtn) {
        testBtn.onclick = async () => {
          busy = true;
          renderOpenRouterUI();
          try {
            const r = await askOpenRouter('Respondé en una línea: conexión OpenRouter verificada.');
            lastStatus = r.ok ? `OK (${r.model}): ${r.answer.slice(0, 120)}` : r.error;
            toast(r.ok ? 'OpenRouter respondió correctamente.' : r.error);
          } finally {
            busy = false;
            renderOpenRouterUI();
          }
        };
      }
      renderOpenRouterUI();
    }

    return {
      isOpenRouterConnected: isConnected,
      getOpenRouterApiKey: getApiKey,
      startOpenRouterAuth,
      handleOpenRouterCallback,
      askOpenRouter,
      disconnectOpenRouter,
      renderOpenRouterUI,
      initOpenRouterUI
    };
  }

  root.NexusOpenRouter = Object.freeze({
    OPENROUTER_AUTH_URL,
    OPENROUTER_KEYS_URL,
    OPENROUTER_CHAT_URL,
    DEFAULT_MODEL,
    VERIFIER_SESSION_KEY,
    API_KEY_STORAGE_KEY,
    base64UrlEncode,
    generateCodeVerifier,
    computeCodeChallenge,
    buildCleanCallbackUrl,
    buildOpenRouterAuthUrl,
    createOpenRouterModule
  });
})(globalThis);
