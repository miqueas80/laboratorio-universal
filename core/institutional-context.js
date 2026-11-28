/* NEXUS-X · Contexto institucional, aislamiento por INSTALL_SCOPE, almacenamiento y utilidades compartidas. */
(function (root) {
  'use strict';

  function createInstitutionalContext({
    DOM,
    location = globalThis.location,
    localStorage = globalThis.localStorage,
    navigator = globalThis.navigator,
    config = globalThis.NEXUS_CONFIG || {},
    installScope,
    storePrefix,
    appVersion = '2026.10.11-institucional-limpia-v1'
  }) {
    const $ = (s, r = DOM) => r.querySelector(s);
    const $$ = (s, r = DOM) => [...r.querySelectorAll(s)];

    const INSTALL_SCOPE = installScope ?? encodeURIComponent(new URL('./', location.href).pathname);
    const STORE_PREFIX = storePrefix ?? ('nexus-x-institutional:' + INSTALL_SCOPE + ':');

    const installationStore = {
      getItem: key => localStorage.getItem(STORE_PREFIX + key),
      setItem: (key, value) => localStorage.setItem(STORE_PREFIX + key, value),
      removeItem: key => localStorage.removeItem(STORE_PREFIX + key)
    };

    const DB_KEY = 'nexus_x_inventory_v1';
    const DOC_DB = 'NEXUS_X_INSTITUTIONAL_DOCUMENTS_V1_' + INSTALL_SCOPE;
    const DOC_STORE = 'documents';
    const OUTBOX_STORE = 'sync_outbox';
    const DOC_CACHE_VERSION = 4;
    const GOOGLE_DRIVE_CLIENT_ID = String(config?.googleDriveClientId || '').trim();
    const INVENTORY_RECOVERY_KEY = 'nexus_x_inventory_recovery_v1';
    const DOC_MAX_BYTES = 16 * 1024 * 1024;
    const WEB_TIMEOUT = 6500;
    const MASTER_URL = 'inventory.json';
    const CATALOG_URL = 'catalogo_maestro.json';
    const DOC_MANIFEST_URL = './documents-manifest.json';
    const DOC_FETCH_TIMEOUT = 30000;
    const XKIRO_API = (() => {
      const raw = String(config?.xkiroGatewayUrl || '').trim().replace(/\/+$/, '');
      if (!raw) return '';
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
        return parsed.href.replace(/\/+$/, '');
      } catch {
        return '';
      }
    })();
    const XKIRO_GATEWAY_HOST = (() => {
      try { return new URL(XKIRO_API).hostname; }
      catch { return 'gateway-no-configurado'; }
    })();

    // Eliminar credenciales heredadas; el secreto sólo pertenece al Worker.
    try { installationStore.removeItem('nexus_xkiro_api_key_v1'); } catch {}

    const health = { storage: 'sin comprobar', documents: 'sin comprobar', errors: [], boot: 'BOOT' };

    function storageFailure(error) {
      health.storage = 'error';
      const message = error?.name === 'QuotaExceededError'
        ? 'Almacenamiento lleno. Exportá un respaldo o liberá cachés regenerables.'
        : 'El navegador no permite guardar datos locales.';
      health.errors.push({ domain: 'Storage', message, at: new Date().toISOString() });
      health.errors = health.errors.slice(-20);
      return message;
    }

    function readStorage(key) {
      try { return installationStore.getItem(key); }
      catch (e) { storageFailure(e); return null; }
    }

    function writeStorage(key, value) {
      try { installationStore.setItem(key, value); health.storage = 'disponible'; }
      catch (e) { throw new Error(storageFailure(e), { cause: e }); }
    }

    function removeStorage(key) {
      try { installationStore.removeItem(key); }
      catch (e) { throw new Error(storageFailure(e), { cause: e }); }
    }

    function readJsonStorage(key, fallback) {
      try {
        const raw = readStorage(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    }

    const savedFavorites = readJsonStorage('nexus_x_favorites_v1', []);
    const state = {
      agentTelemetry: { mode: 'READY', ms: 0, actions: 0 },
      agentAudit: [],
      agentHistory: [],
      inventory: [],
      catalog: [],
      view: 'dashboard',
      web: false,
      stream: null,
      scanBusy: false,
      lensStream: null,
      lensBusy: false,
      lensLastContext: null,
      docs: [],
      lastQuery: '',
      activity: [],
      favorites: new Set(Array.isArray(savedFavorites) ? savedFavorites : []),
      docIndexReady: false,
      docSyncing: false
    };

    const REPO_OWNER = '';
    const REPO_NAME = '';
    const REPO_BRANCH = '';

    function detectGitHubRepo() {
      const host = location.hostname.toLowerCase();
      const parts = location.pathname.split('/').filter(Boolean);
      if (host.endsWith('.github.io')) {
        const owner = host.split('.')[0];
        const repo = parts[0] || `${owner}.github.io`;
        return { owner, repo, branch: '' };
      }
      const saved = readJsonStorage('nexus_github_repo_v1', null);
      return saved?.owner && saved?.repo ? saved : { owner: REPO_OWNER, repo: REPO_NAME, branch: REPO_BRANCH };
    }

    let githubRepo = detectGitHubRepo();
    function saveGitHubRepo(meta) {
      githubRepo = { ...githubRepo, ...meta };
      writeStorage('nexus_github_repo_v1', JSON.stringify(githubRepo));
    }
    function githubLabel() {
      return githubRepo?.owner && githubRepo?.repo ? `${githubRepo.owner}/${githubRepo.repo}` : 'repositorio actual';
    }
    function renderRepoLabel() {
      const el = $('#repoLabel');
      if (el) el.textContent = githubLabel();
    }

    function toast(msg) {
      const t = $('#toast');
      if (!t) return;
      t.textContent = msg;
      t.classList.add('show');
      clearTimeout(toast.t);
      toast.t = setTimeout(() => t.classList.remove('show'), 3200);
    }

    const modalOpeners = new WeakMap();
    function showModal(id) {
      const el = $('#' + id);
      if (!el) return;
      modalOpeners.set(el, DOM.activeElement);
      el.classList.add('open');
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-modal', 'true');
      const title = $('h2', el);
      if (title) {
        title.id = title.id || id + 'Title';
        el.setAttribute('aria-labelledby', title.id);
      }
      el.tabIndex = -1;
      ($('.close,button,input', el) || el).focus();
      const appEl = $('.app');
      if (appEl) appEl.inert = true;
    }

    function hideModal(id) {
      const el = $('#' + id);
      if (!el) return;
      el.classList.remove('open');
      const appEl = $('.app');
      if (appEl) appEl.inert = $$('.modal-backdrop.open').length > 0;
      modalOpeners.get(el)?.focus();
      if (id === 'documentViewerModal') {
        ctx.clearDocumentViewerState?.();
      }
    }

    function initAccessibility() {
      $$('.field').forEach(field => {
        const label = $('label', field);
        const input = $('input,select,textarea', field);
        if (label && input?.id) label.htmlFor = input.id;
      });
      const labels = {
        globalSearch: 'Buscar en NEXUS-X',
        inventorySearch: 'Buscar inventario',
        researchInput: 'Consulta de investigación',
        aiInput: 'Orden para NEXUS',
        documentAIInput: 'Pregunta a xkiro sobre el documento',
        locationFilter: 'Filtrar por ubicación',
        statusFilter: 'Filtrar por vencimiento',
        qrCameraSelect: 'Elegir cámara',
        manualQr: 'Código QR manual',
        settingsBtn: 'Abrir ajustes',
        commandBtn: 'Abrir paleta de comandos',
        calPrev: 'Mes anterior',
        calNext: 'Mes siguiente'
      };
      for (const [id, label] of Object.entries(labels)) {
        $('#' + id)?.setAttribute('aria-label', label);
      }
      $('#toast')?.setAttribute('role', 'status');
      $('#toast')?.setAttribute('aria-live', 'polite');
      DOM.addEventListener('keydown', e => {
        const modal = $$('.modal-backdrop.open').at(-1);
        if (!modal) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          hideModal(modal.id);
        } else if (e.key === 'Tab') {
          const nodes = $$('button,input,select,textarea,a[href],[tabindex="0"]', modal)
            .filter(x => !x.disabled && x.getClientRects().length);
          if (!nodes.length) {
            e.preventDefault();
            modal.focus();
            return;
          }
          const first = nodes[0];
          const last = nodes.at(-1);
          if (e.shiftKey && (DOM.activeElement === first || !modal.contains(DOM.activeElement))) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && (DOM.activeElement === last || !modal.contains(DOM.activeElement))) {
            e.preventDefault();
            first.focus();
          }
        }
      });
    }

    function updateNetworkStatus() {
      const el = $('#networkStatus');
      if (!el) return;
      el.classList.toggle('offline', !navigator.onLine);
      el.innerHTML = `<span class="status-dot"></span>${navigator.onLine ? 'Local · online' : 'Modo local · offline'}`;
    }

    function saveActivity(text) {
      state.activity.unshift({
        text,
        at: new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })
      });
      state.activity = state.activity.slice(0, 8);
      ctx.renderActivity?.();
    }

    function download(name, blob) {
      const u = URL.createObjectURL(blob);
      const a = DOM.createElement('a');
      a.href = u;
      a.download = name;
      DOM.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 1000);
    }

    const scriptPromises = new Map();
    async function loadScript(url, globalName) {
      if (globalThis[globalName]) return globalThis[globalName];
      if (scriptPromises.has(url)) return scriptPromises.get(url);
      const promise = (async () => {
        if (globalName === 'pdfjsLib') {
          const lib = await import('../pdf.mjs');
          lib.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.mjs', location.href).href;
          globalThis.pdfjsLib = lib;
          return lib;
        }
        return new Promise((resolve, reject) => {
          const s = DOM.createElement('script');
          let done = false;
          const timer = setTimeout(() => finish(new Error('Se agotó el tiempo al cargar ' + globalName)), 12000);
          function finish(error) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            s.onload = null;
            s.onerror = null;
            if (error) { s.remove(); reject(error); }
            else resolve(globalThis[globalName]);
          }
          s.src = url;
          s.async = true;
          s.onload = () => finish(globalThis[globalName] ? null : new Error('Biblioteca inválida: ' + globalName));
          s.onerror = () => finish(new Error('No se pudo cargar ' + globalName));
          DOM.head.appendChild(s);
        });
      })().finally(() => scriptPromises.delete(url));
      scriptPromises.set(url, promise);
      return promise;
    }

    const externalRequests = new Set();

    function retryDelay(value) {
      const seconds = Number(value);
      return value && Number.isFinite(seconds)
        ? Math.max(0, seconds * 1000)
        : Math.max(0, Date.parse(value || '') - Date.now()) || 60000;
    }

    async function fetchTimeout(url, options = {}, ms = WEB_TIMEOUT) {
      const target = new URL(url, location.href);
      const external = target.origin !== location.origin;
      if (external && (!state.web || !navigator.onLine)) {
        throw new Error('Internet desactivado o sin conexión; NEXUS sigue local.');
      }
      const gateway = Boolean(XKIRO_API) && target.origin === new URL(XKIRO_API).origin;
      let model = '';
      if (gateway && options.body) {
        try { model = JSON.parse(options.body).model || ''; } catch {}
      }
      if (gateway && ctx.getXKiroRetryAt?.() > Date.now()) {
        throw new Error('xKiro HTTP 429: backoff activo');
      }
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), ms);
      if (external) externalRequests.add(c);
      try {
        const response = await fetch(url, { ...options, signal: c.signal });
        if (gateway) {
          if (response.status === 429) ctx.setXKiroRetryAt?.(Date.now() + retryDelay(response.headers.get('Retry-After')));
          if (model && response.status === 503) ctx.markXKiroModelUnavailable?.(model);
        }
        return response;
      } finally {
        clearTimeout(t);
        externalRequests.delete(c);
      }
    }

    function setView(name) {
      state.view = name;
      $$('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
      $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === name));
      if (name === 'inventory') ctx.renderInventory?.();
      if (name === 'reports') ctx.renderReports?.();
      if (name === 'settings') ctx.renderDiagnostics?.();
    }

    function bindCrossTabSync({ handleStorageChange, onDocumentsChanged }) {
      globalThis.window?.addEventListener?.('storage', handleStorageChange);
      if (globalThis.BroadcastChannel) {
        try {
          state.dataChannel = new BroadcastChannel('nexus-x-documents:' + new URL('./', location.href).pathname);
          state.dataChannel.onmessage = e => {
            if (e.data?.type === 'documents-changed') onDocumentsChanged?.();
          };
          globalThis.window?.addEventListener?.('pagehide', e => {
            if (!e.persisted) state.dataChannel?.close();
          });
        } catch (e) {
          health.errors.push({ domain: 'Document notification', message: e.message });
        }
      }
    }

    const ctx = {
      DOM,
      $,
      $$,
      location,
      navigator,
      INSTALL_SCOPE,
      STORE_PREFIX,
      installationStore,
      DB_KEY,
      DOC_DB,
      DOC_STORE,
      OUTBOX_STORE,
      DOC_CACHE_VERSION,
      GOOGLE_DRIVE_CLIENT_ID,
      INVENTORY_RECOVERY_KEY,
      DOC_MAX_BYTES,
      WEB_TIMEOUT,
      MASTER_URL,
      CATALOG_URL,
      DOC_MANIFEST_URL,
      DOC_FETCH_TIMEOUT,
      XKIRO_API,
      XKIRO_GATEWAY_HOST,
      APP_VERSION: appVersion,
      health,
      state,
      storageFailure,
      readStorage,
      writeStorage,
      removeStorage,
      readJsonStorage,
      detectGitHubRepo,
      saveGitHubRepo,
      githubLabel,
      renderRepoLabel,
      toast,
      showModal,
      hideModal,
      initAccessibility,
      updateNetworkStatus,
      saveActivity,
      download,
      loadScript,
      externalRequests,
      retryDelay,
      fetchTimeout,
      setView,
      bindCrossTabSync
    };

    return ctx;
  }

  root.NexusInstitutionalContext = Object.freeze({ createInstitutionalContext });
})(globalThis);
