/* NEXUS-X · Cola local atómica de sincronización (sync_outbox) con reintentos y backoff suave.
 * Aislada por INSTALL_SCOPE y compartida en la misma IndexedDB que DOC_STORE para atomicidad transaccional. */
(function (root) {
  'use strict';

  const DEFAULT_BASE_BACKOFF_MS = 2000;
  const DEFAULT_MAX_BACKOFF_MS = 5 * 60 * 1000;

  function computeBackoffMs(attempts, { baseMs = DEFAULT_BASE_BACKOFF_MS, maxMs = DEFAULT_MAX_BACKOFF_MS } = {}) {
    const n = Math.max(1, Math.floor(Number(attempts) || 1));
    const delay = baseMs * Math.pow(2, Math.min(n - 1, 10));
    return Math.min(maxMs, delay);
  }

  function isReadyForRetry(entry, now = Date.now()) {
    if (!entry || typeof entry !== 'object') return false;
    const next = Number(entry.nextRetryAt || 0);
    return !Number.isFinite(next) || next <= now;
  }

  function createOutboxEntry({
    docId,
    path,
    op = 'UPSERT',
    scopeId = '',
    version = 1,
    updatedAt = new Date().toISOString(),
    deletedAt = null,
    now = Date.now()
  }) {
    const normalizedOp = op === 'DELETE' ? 'DELETE' : 'UPSERT';
    if (!docId || typeof docId !== 'string') throw new Error('docId inválido para sync_outbox');
    return {
      docId,
      path: String(path || docId),
      op: normalizedOp,
      scopeId: String(scopeId || ''),
      version: Math.max(1, Math.floor(Number(version) || 1)),
      updatedAt: String(updatedAt || new Date(now).toISOString()),
      deletedAt: normalizedOp === 'DELETE' ? String(deletedAt || updatedAt || new Date(now).toISOString()) : null,
      queuedAt: now,
      attempts: 0,
      nextRetryAt: 0,
      lastError: ''
    };
  }

  function coalesceOutboxOp(existing, incoming) {
    if (!existing) return incoming;
    // La operación más reciente por versión (o timestamp si empatan) reemplaza la anterior para el mismo docId.
    const nextVer = Math.max(Number(existing.version || 0), Number(incoming.version || 0));
    return {
      ...incoming,
      version: nextVer,
      queuedAt: Math.min(Number(existing.queuedAt || incoming.queuedAt), Number(incoming.queuedAt || Date.now())),
      attempts: 0,
      nextRetryAt: 0,
      lastError: ''
    };
  }

  function createSyncOutboxModule(ctx) {
    const { INSTALL_SCOPE, OUTBOX_STORE = 'sync_outbox' } = ctx;

    function enqueueInTransaction(tx, params) {
      if (!tx || typeof tx.objectStore !== 'function') {
        throw new Error('Transacción IndexedDB requerida para encolar en sync_outbox');
      }
      const entry = createOutboxEntry({ ...params, scopeId: params.scopeId ?? INSTALL_SCOPE });
      const store = tx.objectStore(OUTBOX_STORE);
      store.put(entry);
      return entry;
    }

    async function runOutboxTx(mode, fn) {
      const db = await ctx.openDocDB();
      try {
        return await new Promise((resolve, reject) => {
          if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
            resolve(mode === 'readonly' ? [] : undefined);
            return;
          }
          const tx = db.transaction(OUTBOX_STORE, mode);
          const store = tx.objectStore(OUTBOX_STORE);
          let result;
          try {
            result = fn(store, tx);
          } catch (err) {
            reject(err);
            return;
          }
          tx.oncomplete = () => resolve(typeof result === 'function' ? result() : result);
          tx.onerror = () => reject(tx.error || new Error('Error en sync_outbox'));
          tx.onabort = () => reject(tx.error || new Error('Operación sync_outbox cancelada'));
        });
      } finally {
        db.close();
      }
    }

    async function enqueue(params) {
      const incoming = createOutboxEntry({ ...params, scopeId: params.scopeId ?? INSTALL_SCOPE });
      return runOutboxTx('readwrite', store => {
        const req = store.get(incoming.docId);
        let finalEntry = incoming;
        req.onsuccess = () => {
          finalEntry = coalesceOutboxOp(req.result || null, incoming);
          store.put(finalEntry);
        };
        return () => finalEntry;
      });
    }

    async function listPending() {
      const rows = await runOutboxTx('readonly', store => {
        const req = store.getAll();
        let out = [];
        req.onsuccess = () => { out = Array.isArray(req.result) ? req.result : []; };
        return () => out;
      });
      return (rows || [])
        .filter(item => !item.scopeId || item.scopeId === INSTALL_SCOPE)
        .sort((a, b) => (a.queuedAt || 0) - (b.queuedAt || 0));
    }

    async function listDue(now = Date.now()) {
      const all = await listPending();
      return all.filter(entry => isReadyForRetry(entry, now));
    }

    async function countPending() {
      const all = await listPending();
      return all.length;
    }

    async function acknowledge(docIds) {
      const ids = Array.isArray(docIds) ? docIds.filter(Boolean) : [docIds].filter(Boolean);
      if (!ids.length) return 0;
      return runOutboxTx('readwrite', store => {
        for (const id of ids) store.delete(id);
        return ids.length;
      });
    }

    async function markAttemptFailed(docId, error, now = Date.now()) {
      if (!docId) return null;
      const message = String(error?.message || error || 'Error de sincronización').slice(0, 300);
      return runOutboxTx('readwrite', store => {
        const req = store.get(docId);
        let updated = null;
        req.onsuccess = () => {
          const current = req.result;
          if (!current) return;
          const attempts = Math.max(0, Number(current.attempts || 0)) + 1;
          const delay = computeBackoffMs(attempts);
          updated = {
            ...current,
            attempts,
            nextRetryAt: now + delay,
            lastError: message
          };
          store.put(updated);
        };
        return () => updated;
      });
    }

    async function resetBackoff() {
      return runOutboxTx('readwrite', store => {
        const req = store.getAll();
        let count = 0;
        req.onsuccess = () => {
          const rows = Array.isArray(req.result) ? req.result : [];
          for (const row of rows) {
            if (!row.scopeId || row.scopeId === INSTALL_SCOPE) {
              store.put({ ...row, nextRetryAt: 0 });
              count++;
            }
          }
        };
        return () => count;
      });
    }

    async function clear() {
      return runOutboxTx('readwrite', store => {
        store.clear();
        return true;
      });
    }

    return {
      enqueueInTransaction,
      enqueue,
      listPending,
      listDue,
      countPending,
      acknowledge,
      markAttemptFailed,
      resetBackoff,
      clear
    };
  }

  root.NexusSyncOutbox = Object.freeze({
    computeBackoffMs,
    isReadyForRetry,
    createOutboxEntry,
    coalesceOutboxOp,
    createSyncOutboxModule
  });
})(globalThis);
