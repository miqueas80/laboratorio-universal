/* NEXUS-X · Módulo de documentos (IndexedDB aislado por INSTALL_SCOPE, workers, visor) y escáner QR. */
(function (root) {
  'use strict';

  function createDocumentsQrModule(ctx) {
    const {
      DOM, $, $$, location, navigator, state, health, INSTALL_SCOPE,
      DOC_DB, DOC_STORE, OUTBOX_STORE = 'sync_outbox', DOC_CACHE_VERSION, DOC_MAX_BYTES, DOC_MANIFEST_URL, DOC_FETCH_TIMEOUT, WEB_TIMEOUT,
      toast, showModal, hideModal, saveActivity, loadScript, fetchTimeout
    } = ctx;

    const { escapeHtml, norm, qrExtractId } = root.NexusSecurityIds;
    const DOCUMENT_TYPES = new Set(['PDF', 'DOCX', 'XLSX', 'XLS']);

    function openDocDB() {
      return new Promise((resolve, reject) => {
        if (!globalThis.indexedDB) {
          return reject(new Error('IndexedDB no disponible: los documentos no se pueden guardar en este navegador.'));
        }
        const req = indexedDB.open(DOC_DB, DOC_CACHE_VERSION);
        let settled = false;
        const timer = setTimeout(() => {
          settled = true;
          reject(new Error('IndexedDB bloqueada. Cerrá otras pestañas de NEXUS-X y reintentá.'));
        }, 5000);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(DOC_STORE)) db.createObjectStore(DOC_STORE, { keyPath: 'path' });
          if (!db.objectStoreNames.contains(OUTBOX_STORE)) db.createObjectStore(OUTBOX_STORE, { keyPath: 'docId' });
        };
        req.onsuccess = () => {
          clearTimeout(timer);
          if (settled) { req.result.close(); return; }
          const db = req.result;
          db.onversionchange = () => db.close();
          health.documents = 'disponible';
          resolve(db);
        };
        req.onerror = () => {
          clearTimeout(timer);
          health.documents = 'error';
          reject(req.error || new Error('No se pudo abrir IndexedDB'));
        };
        req.onblocked = () => { health.documents = 'bloqueada'; };
      });
    }

    async function putDoc(doc, { createOnly = false, enqueueOutbox = false, outboxOp = 'UPSERT' } = {}) {
      const db = await openDocDB();
      try {
        const useOutbox = Boolean(enqueueOutbox && db.objectStoreNames.contains(OUTBOX_STORE) && root.NexusSyncOutbox);
        const stores = useOutbox ? [DOC_STORE, OUTBOX_STORE] : [DOC_STORE];
        await new Promise((res, rej) => {
          const tx = db.transaction(stores, 'readwrite');
          tx.objectStore(DOC_STORE)[createOnly ? 'add' : 'put'](doc);
          if (useOutbox) {
            const entry = root.NexusSyncOutbox.createOutboxEntry({
              docId: doc.docId || root.NexusSyncDrive?.docIdForPath?.(doc.path) || doc.path,
              path: doc.path,
              op: outboxOp,
              scopeId: doc.scopeId || INSTALL_SCOPE || '',
              version: doc.version || 1,
              updatedAt: doc.updatedAt || doc.indexedAt || new Date().toISOString(),
              deletedAt: doc.deletedAt || null
            });
            tx.objectStore(OUTBOX_STORE).put(entry);
          }
          tx.oncomplete = () => res();
          tx.onerror = () => rej(tx.error || new Error('Error al guardar documento'));
          tx.onabort = () => rej(tx.error || new Error('Guardado de documento cancelado'));
        });
        return doc;
      } catch (e) {
        health.documents = 'error';
        throw new Error('Documento no guardado: ' + (e.message || e), { cause: e });
      } finally {
        db.close();
      }
    }

    async function getDocByPath(path) {
      const db = await openDocDB();
      try {
        return await new Promise((res, rej) => {
          const tx = db.transaction(DOC_STORE, 'readonly');
          const req = tx.objectStore(DOC_STORE).get(path);
          let row = null;
          req.onsuccess = () => { row = req.result || null; };
          tx.oncomplete = () => res(row);
          tx.onerror = () => rej(tx.error);
          tx.onabort = () => rej(tx.error || new Error('Lectura documental cancelada'));
        });
      } finally {
        db.close();
      }
    }

    function toLightDocMeta(doc) {
      if (!doc || typeof doc !== 'object') return doc;
      const { blob, ...rest } = doc;
      return { ...rest, hasBlob: Boolean(blob || doc.hasBlob) };
    }

    async function getCachedDocs() {
      const db = await openDocDB();
      try {
        return await new Promise((res, rej) => {
          const tx = db.transaction(DOC_STORE, 'readonly');
          const req = tx.objectStore(DOC_STORE).getAll();
          let rows = [];
          req.onsuccess = () => { rows = req.result || []; };
          tx.oncomplete = () => res(rows);
          tx.onerror = () => rej(tx.error);
          tx.onabort = () => rej(tx.error || new Error('Lectura documental cancelada'));
        });
      } finally {
        db.close();
      }
    }

    function docType(path) {
      const ext = (String(path).split('.').pop() || '').toLowerCase();
      return ext === 'docx' ? 'DOCX'
        : ext === 'pdf' ? 'PDF'
        : ext === 'xlsx' || ext === 'xls' ? 'XLSX'
        : ext === 'csv' ? 'CSV'
        : ext === 'md' ? 'MD'
        : ext === 'txt' ? 'TXT'
        : ext.toUpperCase();
    }

    function chunkText(text, size = 1100, overlap = 140) {
      const clean = String(text || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      const out = [];
      if (!clean) return out;
      let start = 0;
      while (start < clean.length) {
        let end = Math.min(clean.length, start + size);
        if (end < clean.length) {
          const cut = clean.lastIndexOf(' ', end);
          if (cut > start + 500) end = cut;
        }
        const value = clean.slice(start, end).trim();
        if (value) out.push(value);
        if (end >= clean.length) break;
        start = Math.max(end - overlap, start + 1);
      }
      return out;
    }

    function entityRelations(text) {
      const raw = String(text || '');
      const nt = norm(raw);
      const rel = [];
      const seen = new Set();
      for (const r of state.inventory) {
        const candidates = [
          { value: r.id, weight: 100, kind: 'ID' },
          { value: r.formula, weight: 85, kind: 'fórmula' },
          { value: r.name, weight: 70, kind: 'nombre' }
        ].filter(x => x.value && norm(x.value).length >= 4).map(x => ({ ...x, norm: norm(x.value) }));
        const matched = candidates.filter(x => x.norm && nt.includes(x.norm));
        if (!matched.length || seen.has(r.id)) continue;
        const strong = matched.some(x => x.kind === 'ID' || x.kind === 'fórmula' || x.norm.length >= 8);
        if (!strong) continue;
        const snippets = [];
        for (const term of matched.slice(0, 2)) {
          const pos = nt.indexOf(term.norm);
          if (pos >= 0) snippets.push(raw.slice(Math.max(0, pos - 180), Math.min(raw.length, pos + 420)).replace(/\s+/g, ' ').trim());
        }
        seen.add(r.id);
        rel.push({
          type: 'document→entity',
          entityId: r.id,
          entityName: r.name,
          reason: 'mención directa',
          terms: matched.map(x => x.value),
          snippets,
          confidence: Math.min(100, Math.max(...matched.map(x => x.weight)))
        });
      }
      return rel.sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
    }

    let documentJob = null;
    let documentQueue = Promise.resolve();
    function documentProgress(text) { const el = $('#documentProgress'); if (el) el.textContent = text; }
    function cancelDocuments() {
      if (documentJob) {
        documentJob.cancelled = true;
        documentJob.cancel?.();
        documentProgress('Cancelando procesamiento…');
      }
    }
    function checkDocumentCancellation() {
      if (documentJob?.cancelled) throw new Error('Procesamiento cancelado; los documentos guardados se conservan.');
    }
    async function yieldToUI() {
      await new Promise(resolve => setTimeout(resolve, 0));
      checkDocumentCancellation();
    }

    // --- Índice invertido ligero (token -> Set<docPath>) para acelerar documentSearch ---
    const docTokenIndex = new Map();
    const docTokensByPath = new Map();

    function extractDocIndexTokens(doc) {
      const tokens = new Set();
      const parts = [doc?.name, doc?.path, doc?.type, doc?.source];
      const chunks = Array.isArray(doc?.chunks) && doc.chunks.length ? doc.chunks : [doc?.text || ''];
      for (const piece of [...parts, ...chunks]) {
        const matches = norm(piece).match(/[\p{L}\p{N}]+/gu);
        if (!matches) continue;
        for (const raw of matches) {
          if (raw.length < 2) continue;
          tokens.add(raw);
          if (raw.length > 4) {
            const stem = raw.replace(/(?:es|s)$/, '');
            if (stem.length >= 2) tokens.add(stem);
          }
        }
      }
      return tokens;
    }

    function removeDocTokens(path) {
      const prev = docTokensByPath.get(path);
      if (!prev) return;
      for (const token of prev) {
        const paths = docTokenIndex.get(token);
        if (!paths) continue;
        paths.delete(path);
        if (paths.size === 0) docTokenIndex.delete(token);
      }
      docTokensByPath.delete(path);
    }

    function indexDocTokens(doc) {
      if (!doc?.path) return;
      removeDocTokens(doc.path);
      const tokens = extractDocIndexTokens(doc);
      docTokensByPath.set(doc.path, tokens);
      for (const token of tokens) {
        let paths = docTokenIndex.get(token);
        if (!paths) {
          paths = new Set();
          docTokenIndex.set(token, paths);
        }
        paths.add(doc.path);
      }
    }

    function rebuildDocTokenIndex(docs = state.docs) {
      docTokenIndex.clear();
      docTokensByPath.clear();
      for (const d of Array.isArray(docs) ? docs : []) indexDocTokens(d);
    }

    function ensureDocTokenIndexSync() {
      if (docTokensByPath.size !== state.docs.length) {
        rebuildDocTokenIndex(state.docs);
        return;
      }
      for (const d of state.docs) {
        if (!docTokensByPath.has(d.path)) {
          rebuildDocTokenIndex(state.docs);
          return;
        }
      }
    }

    function candidateDocPathsForTerms(terms) {
      let intersection = null;
      for (const term of terms) {
        const matched = new Set();
        const exact = docTokenIndex.get(term);
        if (exact) for (const p of exact) matched.add(p);
        for (const [token, paths] of docTokenIndex) {
          if (token !== term && token.includes(term)) {
            for (const p of paths) matched.add(p);
          }
        }
        if (matched.size === 0) return new Set();
        if (intersection === null) {
          intersection = matched;
        } else {
          for (const p of intersection) {
            if (!matched.has(p)) intersection.delete(p);
          }
          if (intersection.size === 0) return intersection;
        }
      }
      return intersection || new Set();
    }

    async function deleteDocFromDB(path) {
      const db = await openDocDB();
      try {
        await new Promise((res, rej) => {
          const tx = db.transaction(DOC_STORE, 'readwrite');
          tx.objectStore(DOC_STORE).delete(path);
          tx.oncomplete = () => res();
          tx.onerror = () => rej(tx.error || new Error('Error al eliminar documento'));
          tx.onabort = () => rej(tx.error || new Error('Eliminación de documento cancelada'));
        });
      } finally {
        db.close();
      }
    }

    function formatBytes(bytes) {
      const n = Math.max(0, Number(bytes) || 0);
      if (n < 1024) return `${Math.round(n)} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
      return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }

    async function computeStorageBreakdown() {
      const items = state.docs.map(d => ({
        name: d.name,
        path: d.path,
        type: d.type,
        bytes: Math.max(0, Number(d.size || 0) || String(d.text || '').length)
      }));
      const docsBytes = items.reduce((sum, item) => sum + item.bytes, 0);

      let modelsBytes = 0;
      let modelsCount = 0;
      const modelCachePrefix = 'nexus-x-models:' + ctx.INSTALL_SCOPE + ':';
      const matchedCaches = [];
      if (globalThis.caches) {
        try {
          const keys = await caches.keys();
          for (const key of keys) {
            if (!key.startsWith(modelCachePrefix)) continue;
            matchedCaches.push(key);
            const cache = await caches.open(key);
            const requests = await cache.keys();
            for (const req of requests) {
              const res = await cache.match(req);
              if (!res) continue;
              modelsCount++;
              const headerLen = Number(res.headers?.get?.('Content-Length') || 0);
              if (Number.isFinite(headerLen) && headerLen > 0) {
                modelsBytes += headerLen;
              } else if (typeof res.clone === 'function') {
                const buf = await res.clone().arrayBuffer().catch(() => null);
                if (buf) modelsBytes += buf.byteLength;
              }
            }
          }
        } catch (e) {
          health.errors.push({ domain: 'StorageBreakdown', message: e.message || String(e) });
        }
      }

      let quota = null;
      if (navigator.storage?.estimate) {
        try {
          const est = await navigator.storage.estimate();
          if (est) quota = { usage: Number(est.usage || 0), quota: Number(est.quota || 0) };
        } catch {}
      }

      return {
        scope: ctx.INSTALL_SCOPE,
        documents: { count: items.length, bytes: docsBytes, items },
        offlineModels: { count: modelsCount, bytes: modelsBytes, caches: matchedCaches },
        quota
      };
    }

    async function confirmAndDeleteDocument(path) {
      const doc = state.docs.find(d => d.path === path);
      if (!doc) return false;
      if (!confirm(`¿Eliminar el documento "${doc.name}" de esta instalación? Esta acción no modifica el inventario.`)) {
        return false;
      }
      try {
        await deleteDocument(path);
        saveActivity(`Documento eliminado: ${doc.name}`);
        toast(`Documento eliminado: ${doc.name}`);
        await renderStorageBreakdown();
        return true;
      } catch (e) {
        toast('No se pudo eliminar el documento: ' + (e.message || e));
        return false;
      }
    }

    async function renderStorageBreakdown() {
      const box = $('#storageBreakdown');
      const list = $('#settingsDocManager');
      if (!box && !list) return null;
      const breakdown = await computeStorageBreakdown();
      if (box) {
        const quotaLine = breakdown.quota?.quota
          ? `<div class="footer-note">Cuota total del navegador (origen): ${escapeHtml(formatBytes(breakdown.quota.usage))} usados de ${escapeHtml(formatBytes(breakdown.quota.quota))}</div>`
          : '';
        box.innerHTML =
          `<div><strong>Documentos (IndexedDB):</strong> ${breakdown.documents.count} archivo(s) · ${escapeHtml(formatBytes(breakdown.documents.bytes))}</div>` +
          `<div><strong>Modelos offline (Cache Storage):</strong> ${breakdown.offlineModels.count} recurso(s) · ${escapeHtml(formatBytes(breakdown.offlineModels.bytes))}</div>` +
          quotaLine;
      }
      if (list) {
        if (!breakdown.documents.items.length) {
          list.innerHTML = '<div class="muted">Sin documentos guardados en esta instalación.</div>';
        } else {
          list.innerHTML = breakdown.documents.items.map(item =>
            `<div class="task"><span><strong>${escapeHtml(item.name)}</strong> <span class="muted">(${escapeHtml(item.type)} · ${escapeHtml(formatBytes(item.bytes))})</span></span><button class="btn danger" data-delete-doc="${escapeHtml(item.path)}">Eliminar</button></div>`
          ).join('');
          $$('[data-delete-doc]', list).forEach(btn => {
            btn.onclick = () => confirmAndDeleteDocument(btn.dataset.deleteDoc);
          });
        }
      }
      return breakdown;
    }

    async function deleteDocument(path) {
      if (!path) return false;
      const existing = await getDocByPath(path).catch(() => null) || state.docs.find(d => d.path === path) || null;
      const now = new Date().toISOString();
      if (existing && root.NexusSyncDrive?.normalizeSyncDocMeta) {
        const tombstone = root.NexusSyncDrive.normalizeSyncDocMeta(
          {
            ...existing,
            text: '',
            chunks: [],
            relations: [],
            blob: null,
            hasBlob: false,
            size: 0
          },
          existing,
          { scopeId: INSTALL_SCOPE || '', deleted: true, now }
        );
        await putDoc(tombstone, { createOnly: false, enqueueOutbox: true, outboxOp: 'DELETE' });
      } else {
        await deleteDocFromDB(path);
      }
      state.docs = state.docs.filter(d => d.path !== path);
      removeDocTokens(path);
      renderDocuments();
      ctx.renderDashboard?.();
      ctx.renderDriveSyncUI?.().catch(() => {});
      ctx.scheduleBackgroundSync?.();
      try { state.dataChannel?.postMessage({ type: 'documents-changed' }); }
      catch (e) { health.errors.push({ domain: 'Document notification', message: e.message }); }
      return true;
    }

    async function indexDocument({ name, path, text, type, size = 0, source = 'local', url = '', blob = null, mime = '', fingerprint = '', revision = '', createOnly = false, enqueueOutbox = true }) {
      const clean = String(text || '').trim();
      const chunks = chunkText(clean);
      const relations = entityRelations(clean);
      const docPath = path || name;
      const existing = await getDocByPath(docPath).catch(() => null);
      const now = new Date().toISOString();
      const baseDoc = {
        name,
        path: docPath,
        type: type || docType(name),
        size: Number(size || 0),
        source,
        text: clean,
        chunks,
        relations,
        indexedAt: now,
        url,
        blob,
        mime: mime || blob?.type || '',
        fingerprint,
        revision
      };
      const doc = root.NexusSyncDrive?.normalizeSyncDocMeta
        ? root.NexusSyncDrive.normalizeSyncDocMeta(baseDoc, existing, { scopeId: INSTALL_SCOPE || '', deleted: false, now })
        : { ...baseDoc, updatedAt: now, version: Math.max(1, Number(existing?.version || 0) + 1), deletedAt: null };
      checkDocumentCancellation();
      const effectiveCreateOnly = Boolean(createOnly && !existing?.deletedAt);
      await putDoc(doc, { createOnly: effectiveCreateOnly, enqueueOutbox, outboxOp: 'UPSERT' });
      const i = state.docs.findIndex(x => x.path === doc.path);
      const meta = toLightDocMeta({ ...doc, text: clean, chunks, relations });
      if (i >= 0) state.docs[i] = meta;
      else state.docs.push(meta);
      indexDocTokens(meta);
      state.docIndexReady = true;
      renderDocuments();
      ctx.renderDashboard?.();
      if (enqueueOutbox) {
        ctx.renderDriveSyncUI?.().catch(() => {});
        ctx.scheduleBackgroundSync?.();
      }
      try { state.dataChannel?.postMessage({ type: 'documents-changed' }); }
      catch (e) { health.errors.push({ domain: 'Document notification', message: e.message }); }
      return doc;
    }

    async function getAllDocsWithTombstones() {
      const rows = await getCachedDocs();
      return rows.filter(d => d && !String(d.path || '').startsWith('history:'));
    }

    async function applyRemoteDocument(remoteDoc, { enqueueOutbox = false } = {}) {
      if (!remoteDoc || !remoteDoc.path) return null;
      const normalized = {
        ...remoteDoc,
        scopeId: remoteDoc.scopeId || INSTALL_SCOPE || '',
        docId: remoteDoc.docId || root.NexusSyncDrive?.docIdForPath?.(remoteDoc.path) || remoteDoc.path,
        version: Math.max(1, Math.floor(Number(remoteDoc.version || 1))),
        updatedAt: remoteDoc.updatedAt || remoteDoc.indexedAt || new Date().toISOString(),
        deletedAt: remoteDoc.deletedAt || null
      };
      await putDoc(normalized, {
        createOnly: false,
        enqueueOutbox,
        outboxOp: normalized.deletedAt ? 'DELETE' : 'UPSERT'
      });
      if (normalized.deletedAt) {
        state.docs = state.docs.filter(d => d.path !== normalized.path);
        removeDocTokens(normalized.path);
      } else {
        const meta = toLightDocMeta(normalized);
        const i = state.docs.findIndex(x => x.path === meta.path);
        if (i >= 0) state.docs[i] = meta;
        else state.docs.push(meta);
        indexDocTokens(meta);
      }
      return normalized;
    }

    function documentSummary(d) {
      const lowText = d.type === 'PDF' && norm(d.text || '').replace(/pagina\s+\d+/g, '').trim().length < 40;
      const relationCount = (d.relations || []).length;
      return `<div class="result-card doc-card"><div style="display:flex;justify-content:space-between;gap:10px;align-items:center"><div><strong>📄 ${escapeHtml(d.name)}</strong><div class="muted">${escapeHtml(d.type)} · ${d.chunks?.length || 0} fragmentos · ${relationCount} conexiones · ${escapeHtml(d.source || 'local')}</div></div><div class="row-actions"><button class="btn teal" data-open-doc="${escapeHtml(d.path)}">Abrir visor</button><button class="btn danger" data-delete-doc="${escapeHtml(d.path)}">Eliminar</button></div></div><div>${escapeHtml(d.path || d.name)}</div>${lowText ? '<div class="notice warn">PDF con poco texto extraíble. El original se conserva; NEXUS LENS podrá usar una imagen como señal auxiliar en una fase posterior.</div>' : ''}${relationCount ? `<div class="footer-note">Relacionado con: ${d.relations.slice(0, 6).map(r => escapeHtml(r.entityId + ' · ' + r.entityName)).join(' · ')}</div>` : ''}</div>`;
    }

    function renderDocuments() {
      const el = $('#documentList');
      if (!el) return;
      if (state.docSyncing) $('#repoStatus').textContent = 'Indexando documentos…';
      if (!state.docs.length) {
        el.innerHTML = '<div class="notice">Instalación vacía: todavía no hay documentos. Cargá archivos de tu institución para construir su índice local.</div>';
        renderStorageBreakdown().catch(() => {});
        return;
      }
      el.innerHTML = `<div class="notice"><strong>${state.docs.length} documento(s) indexado(s).</strong> La búsqueda cruza documentos, materiales, fórmulas y protocolos. Abrí cualquier archivo dentro de NEXUS-X.</div>` + state.docs.map(documentSummary).join('');
      $$('[data-open-doc]', el).forEach(b => { b.onclick = () => openDocumentViewer(b.dataset.openDoc); });
      $$('[data-delete-doc]', el).forEach(b => { b.onclick = () => confirmAndDeleteDocument(b.dataset.deleteDoc); });
      renderStorageBreakdown().catch(() => {});
    }

    function documentSearch(q) {
      const nq = norm(q);
      const terms = ctx.searchTerms(q);
      if (!nq || !terms.length) return [];
      ensureDocTokenIndexSync();
      const candidatePaths = candidateDocPathsForTerms(terms);
      if (!candidatePaths.size) return [];
      const grouped = [];
      for (const d of state.docs) {
        if (!candidatePaths.has(d.path)) continue;
        const metadata = norm([d.name, d.path, d.type, d.source].join(' '));
        let best = null;
        let count = 0;
        const metadataScore = ctx.termScore(metadata, terms) + (metadata.includes(nq) ? 80 : 0);
        const chunks = d.chunks?.length ? d.chunks : chunkText(d.text || '');
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const nc = norm(chunk);
          const score = ctx.termScore(nc, terms) + (nc.includes(nq) ? 70 : 0);
          if (score > 0) {
            count++;
            if (!best || score > best.score) best = { d, chunk, index: i, score };
          }
        }
        if (best || metadataScore) {
          best = best || { d, chunk: chunks[0] || '', index: 0, score: 0 };
          best.score += metadataScore;
          best.count = count;
          best.related = d.relations || [];
          grouped.push(best);
        }
      }
      return grouped.sort((a, b) => b.score - a.score || a.d.name.localeCompare(b.d.name, 'es')).slice(0, 20);
    }

    function crossRelations(docHits, invHits) {
      const map = new Map();
      for (const h of docHits) {
        for (const r of h.d.relations || []) {
          const key = r.entityId;
          map.set(key, (map.get(key) || 0) + 1);
        }
      }
      for (const h of invHits) {
        const key = h.r.id;
        map.set(key, (map.get(key) || 0) + 2);
      }
      return [...map.entries()].sort((a, b) => b[1] - a[1]).map(([id, score]) => ({ id, score, r: state.inventory.find(x => x.id === id) })).filter(x => x.r);
    }

    async function purgeRegenerable() {
      // Sólo cachés auxiliares propias del INSTALL_SCOPE actual; nunca inventario, documentos, copias ni shell offline.
      let removed = 0;
      if (globalThis.caches) {
        const prefix = 'nexus-x-derived-' + ctx.INSTALL_SCOPE + '-';
        for (const name of await caches.keys()) {
          if (name.startsWith(prefix)) {
            if (await caches.delete(name)) removed++;
          }
        }
      }
      return removed;
    }

    async function checkStorageCapacity(bytes) {
      if (!navigator.storage?.estimate) return;
      try {
        const { quota, usage } = await navigator.storage.estimate();
        if (quota && quota - (usage || 0) < bytes) {
          await purgeRegenerable();
          const next = await navigator.storage.estimate();
          if (next.quota && next.quota - (next.usage || 0) < bytes) {
            throw new Error('Espacio insuficiente para guardar este documento. Exportá un respaldo antes de liberar datos.');
          }
        }
      } catch (e) {
        if (/Espacio insuficiente/.test(e.message)) throw e;
      }
    }

    async function validateDocumentFile(file) {
      if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 240 || /[\x00-\x1f]/.test(file.name)) {
        throw new Error('Nombre de archivo inválido.');
      }
      const type = docType(file.name);
      if (!DOCUMENT_TYPES.has(type)) throw new Error('Formato no admitido. Usá PDF, DOCX, XLSX o XLS.');
      if (!file.size) throw new Error('El archivo está vacío.');
      if (file.size > DOC_MAX_BYTES) throw new Error(`Límite ${DOC_MAX_BYTES / 1048576} MB por documento.`);
      const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
      const zip = head[0] === 0x50 && head[1] === 0x4b;
      if (type === 'PDF' && !new TextDecoder().decode(head).includes('%PDF-')) throw new Error('El archivo no contiene una cabecera PDF válida.');
      if (['DOCX', 'XLSX'].includes(type) && !zip) throw new Error('El archivo no es un contenedor Office válido.');
      if (type === 'XLS' && !(head[0] === 0xd0 && head[1] === 0xcf) && !zip) throw new Error('El archivo no es un libro XLS válido.');
      if (['TXT', 'MD', 'CSV'].includes(type) && head.includes(0)) throw new Error('El archivo de texto contiene datos binarios.');
      await checkStorageCapacity(file.size * 3);
      return type;
    }

    async function documentFingerprint(file) {
      if (!globalThis.crypto?.subtle) return '';
      const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      return [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, '0')).join('');
    }

    async function parseOfficeInWorker(file, kind) {
      if (!globalThis.Worker) return null;
      const buffer = await file.arrayBuffer();
      checkDocumentCancellation();
      return new Promise((resolve, reject) => {
        const worker = new Worker('./document-worker.js');
        let done = false;
        const timer = setTimeout(() => finish(new Error('El documento excedió el tiempo de procesamiento.')), 45000);
        const job = documentJob;
        function finish(error, data) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          worker.terminate();
          if (job) job.cancel = null;
          error ? reject(error) : resolve(data);
        }
        if (job) job.cancel = () => finish(new Error('Procesamiento cancelado.'));
        worker.onmessage = e => { if (e.data?.error) finish(new Error(e.data.error)); else finish(null, e.data); };
        worker.onerror = () => finish(new Error('No se pudo procesar el documento en el lector local.'));
        worker.postMessage({ kind, buffer }, [buffer]);
      });
    }

    async function JSZipReady(blob) {
      let parsed = await parseOfficeInWorker(blob, 'docx');
      let xml = parsed?.xml;
      if (!xml) {
        await loadScript('./jszip.min.js', 'JSZip');
        const zip = await JSZip.loadAsync(new Uint8Array(await blob.arrayBuffer()));
        const entry = zip.file('word/document.xml');
        if (!entry) throw new Error('DOCX dañado: falta word/document.xml');
        if (entry._data?.uncompressedSize > 12 * 1024 * 1024) throw new Error('Word descomprimido demasiado grande.');
        xml = await entry.async('text');
      }
      if (xml.length > 12 * 1024 * 1024) throw new Error('Word descomprimido demasiado grande.');
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) throw new Error('XML de Word dañado.');
      const paragraphs = [...doc.getElementsByTagName('w:p')];
      const out = [];
      for (let i = 0; i < paragraphs.length; i++) {
        out.push([...paragraphs[i].getElementsByTagName('w:t')].map(t => t.textContent || '').join(''));
        if (i % 100 === 0) await yieldToUI();
      }
      return { text: out.join('\n') };
    }

    async function extractPdfText(file) {
      await loadScript('./pdf.mjs', 'pdfjsLib');
      const task = pdfjsLib.getDocument({ isEvalSupported: false, data: await file.arrayBuffer() });
      try {
        const pdf = await task.promise;
        const pages = [];
        let chars = 0;
        for (let n = 1; n <= pdf.numPages; n++) {
          checkDocumentCancellation();
          documentProgress(`PDF: página ${n}/${pdf.numPages}`);
          const page = await pdf.getPage(n);
          const content = await page.getTextContent();
          const text = content.items.map(x => x.str || '').join(' ');
          chars += text.length;
          if (chars > 8 * 1024 * 1024) throw new Error('El texto del PDF supera el límite de procesamiento.');
          pages.push(`PÁGINA ${n}\n` + text);
          page.cleanup();
          await yieldToUI();
        }
        return pages.join('\n\n');
      } finally {
        await task.destroy();
      }
    }

    async function extractSpreadsheet(file) {
      const parsed = await parseOfficeInWorker(file, 'spreadsheet');
      if (parsed) return parsed;
      await loadScript('./xlsx.full.min.js', 'XLSX');
      await yieldToUI();
      const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array', cellDates: true, raw: false, defval: '' });
      const sheets = wb.SheetNames.map(name => ({
        name,
        rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' }),
        csv: XLSX.utils.sheet_to_csv(wb.Sheets[name])
      }));
      return { sheets, text: sheets.map(x => `HOJA: ${x.name}\n${x.csv}`).join('\n\n') };
    }

    let localIndexQueue = Promise.resolve();
    function indexLocalFile(file, extractedText) {
      const run = () => indexLocalFileNow(file, extractedText);
      const result = localIndexQueue.then(run, run);
      localIndexQueue = result.catch(() => {});
      return result;
    }

    async function indexLocalFileNow(file, extractedText) {
      const type = await validateDocumentFile(file);
      checkDocumentCancellation();
      const fingerprint = await documentFingerprint(file);
      const duplicate = fingerprint && state.docs.find(d => d.fingerprint === fingerprint);
      if (duplicate) return { ...duplicate, duplicate: true };
      documentProgress('Leyendo ' + file.name + '…');
      let text;
      if (typeof extractedText === 'string') text = extractedText;
      else if (type === 'PDF') text = await extractPdfText(file);
      else if (type === 'DOCX') text = (await JSZipReady(file)).text;
      else if (['XLSX', 'XLS'].includes(type)) text = (await extractSpreadsheet(file)).text;
      else text = await file.text();
      if (text.length > 8 * 1024 * 1024) throw new Error('Texto demasiado grande para el índice local.');
      const old = state.docs.find(d => d.path === 'local:' + file.name);
      if (old && old.text === text && old.size === file.size) return { ...old, duplicate: true };
      let path = 'local:' + file.name;
      let suffix = 2;
      while (state.docs.some(d => d.path === path)) path = 'local:' + file.name + ' [' + (suffix++) + ']';
      checkDocumentCancellation();
      return indexDocument({ name: file.name, path, type, size: file.size, text, source: 'archivo local', blob: file, mime: file.type, fingerprint, createOnly: true });
    }

    async function loadCachedDocumentIndex() {
      try {
        state.docs = (await getCachedDocs())
          .filter(d => !d.deletedAt && DOCUMENT_TYPES.has(String(d.type || '').toUpperCase()) && !String(d.path || '').startsWith('history:'))
          .map(toLightDocMeta);
        rebuildDocTokenIndex(state.docs);
        state.docIndexReady = true;
      } catch (e) {
        health.documents = 'error';
        health.errors.push({ domain: 'Documents', message: e.message });
        const repoStatus = $('#repoStatus');
        if (repoStatus) repoStatus.textContent = 'Lectura local no disponible: ' + e.message;
      }
      renderDocuments();
      ctx.renderDashboard?.();
    }

    async function githubRequest(url, options = {}) {
      const res = await fetchTimeout(url, { ...options, headers: { Accept: 'application/vnd.github+json', ...(options.headers || {}) } }, WEB_TIMEOUT);
      if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
      return res.json();
    }

    async function listGitHubFiles(owner, repo, branch) {
      const apiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      const info = await githubRequest(apiBase);
      const chosenBranch = branch || info.default_branch || 'main';
      try {
        const tree = await githubRequest(`${apiBase}/git/trees/${encodeURIComponent(chosenBranch)}?recursive=1`);
        if (Array.isArray(tree.tree) && !tree.truncated) return { files: tree.tree.filter(x => x.type === 'blob'), branch: chosenBranch };
      } catch (e) {
        console.warn('Git tree falló, usando Contents API', e);
      }
      const out = [];
      async function walk(path = '') {
        const url = path
          ? `${apiBase}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(chosenBranch)}`
          : `${apiBase}/contents?ref=${encodeURIComponent(chosenBranch)}`;
        const rows = await githubRequest(url);
        for (const x of Array.isArray(rows) ? rows : []) {
          if (x.type === 'file') out.push({ path: x.path, type: 'blob', size: x.size || 0, download_url: x.download_url });
          else if (x.type === 'dir') await walk(x.path);
        }
      }
      await walk();
      return { files: out, branch: chosenBranch };
    }

    async function syncPublishedDocuments() {
      if (!navigator.onLine) return { ok: false, error: 'Sin conexión; documentos locales disponibles' };
      const status = $('#repoStatus');
      if (status) status.textContent = 'Comprobando documentos publicados…';
      const manifestUrl = new URL(DOC_MANIFEST_URL, location.href).href;
      const manifestResponse = await fetchTimeout(manifestUrl, { cache: 'no-store' }, 10000);
      if (!manifestResponse.ok) throw new Error(`Manifiesto documental HTTP ${manifestResponse.status}`);
      const manifest = await manifestResponse.json();
      const files = (Array.isArray(manifest?.documents) ? manifest.documents : []).filter(entry => entry && typeof entry.path === 'string' && /\.(pdf|docx|xlsx|xls)$/i.test(entry.path));
      if (new Set(files.map(x => x.path)).size !== files.length) throw new Error('Manifiesto documental inválido: rutas duplicadas.');
      let ok = 0;
      const failed = [];
      if (status) status.textContent = files.length ? `${files.length} documentos publicados · comprobando…` : 'Instalación limpia · sin documentos publicados';
      for (const entry of files) {
        try {
          const path = String(entry.path || '').replace(/^\.?\//, '');
          if (!path || /[:\\?#]/.test(path) || path.startsWith('/') || path.split('/').includes('..')) throw new Error('Ruta documental inválida');
          if (Number(entry.size || 0) > DOC_MAX_BYTES) throw new Error('Archivo demasiado grande: límite ' + DOC_MAX_BYTES / 1048576 + ' MB');
          const revision = String(entry.revision || '');
          const cached = state.docs.find(d => d.path === path);
          if ((cached?.blob || cached?.hasBlob) && revision && cached.revision === revision) { ok++; continue; }
          const url = new URL('./' + path, new URL('./', location.href)).href;
          const response = await fetchTimeout(url, { cache: 'no-store' }, DOC_FETCH_TIMEOUT);
          if (!response.ok) throw new Error(`archivo HTTP ${response.status}`);
          const blob = await response.blob();
          const file = new File([blob], path.split('/').pop(), { type: blob.type });
          const type = await validateDocumentFile(file);
          let text = '';
          if (type === 'DOCX') text = (await JSZipReady(file)).text;
          else if (type === 'PDF') text = await extractPdfText(file);
          else if (type === 'XLSX' || type === 'XLS') text = (await extractSpreadsheet(file)).text;
          else text = await file.text();
          await indexDocument({ name: file.name, path, type, size: blob.size, text, source: 'Repositorio publicado', url, mime: blob.type, blob, revision });
          ok++;
        } catch (e) {
          failed.push(`${entry.path}: ${e.message || e}`);
        }
      }
      renderDocuments();
      ctx.renderDashboard?.();
      if (status) {
        status.textContent = files.length ? `${ok}/${files.length} documentos disponibles${failed.length ? ` · ${failed.length} con error` : ''}` : 'Sin documentos publicados · podés cargar los de tu escuela';
        status.title = failed.join('\n');
      }
      saveActivity(`Documentos publicados: ${ok}/${files.length} disponibles`);
      return { ok: failed.length === 0, files: files.length, indexed: ok, failed, source: 'published-manifest' };
    }

    async function syncRepository() {
      if (state.docSyncing) return { ok: false, error: 'Ya hay una sincronización en curso' };
      state.docSyncing = true;
      try { return await syncPublishedDocuments(); }
      catch (e) {
        const status = $('#repoStatus');
        if (status) { status.textContent = 'Documentos locales conservados'; status.title = e.message; }
        return { ok: false, error: e.message };
      } finally {
        state.docSyncing = false;
        renderDocuments();
      }
    }

    let activeDocument = null;
    let documentViewEpoch = 0;
    let documentLoadingTask = null;
    let documentAIBusy = false;

    function clearDocumentViewerState() {
      documentViewEpoch++;
      documentLoadingTask?.destroy().catch(() => {});
      documentLoadingTask = null;
      activeDocument = null;
    }

    function getActiveDocument() { return activeDocument; }

    async function renderPdfViewer(d, body, epoch = documentViewEpoch) {
      try {
        await loadScript('./pdf.mjs', 'pdfjsLib');
        const bytes = await d.blob.arrayBuffer();
        if (epoch !== documentViewEpoch) return;
        documentLoadingTask = pdfjsLib.getDocument({ isEvalSupported: false, data: bytes });
        const pdf = await documentLoadingTask.promise;
        if (epoch !== documentViewEpoch) return;
        body.innerHTML = '';
        for (let n = 1; n <= pdf.numPages; n++) {
          if (epoch !== documentViewEpoch) return;
          const page = await pdf.getPage(n);
          const vp = page.getViewport({ scale: 1.15 });
          const wrap = DOM.createElement('div');
          wrap.className = 'pdf-page';
          const canvas = DOM.createElement('canvas');
          canvas.width = Math.ceil(vp.width);
          canvas.height = Math.ceil(vp.height);
          if (epoch !== documentViewEpoch) return;
          wrap.appendChild(canvas);
          body.appendChild(wrap);
          await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
          page.cleanup();
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      } catch (e) {
        if (epoch !== documentViewEpoch) return;
        body.innerHTML = `<div class="notice error">No se pudo renderizar el PDF dentro de NEXUS-X: ${escapeHtml(e.message)}</div><pre class="doc-text">${escapeHtml(d.text || '')}</pre>`;
      }
    }

    async function openDocumentViewer(path) {
      const epoch = ++documentViewEpoch;
      documentLoadingTask?.destroy().catch(() => {});
      documentLoadingTask = null;
      const light = state.docs.find(x => x.path === path);
      const d = (await getDocByPath(path).catch(() => null)) || light;
      if (epoch !== documentViewEpoch) return;
      if (!d) { toast('Documento no disponible en el caché local.'); return; }
      activeDocument = d;
      $('#documentAIChat').textContent = '';
      $('#downloadDocumentBtn').disabled = !d.blob;
      $('#documentViewerTitle').textContent = d.name;
      $('#documentViewerMeta').textContent = `${d.type} · ${d.source || 'local'} · ${d.chunks?.length || 0} fragmentos`;
      $('#documentViewerAI').classList.remove('open');
      $('#documentViewerBody').innerHTML = '<div class="notice">Abriendo documento…</div>';
      showModal('documentViewerModal');
      if (d.type === 'PDF' && d.blob) {
        await renderPdfViewer(d, $('#documentViewerBody'), epoch);
      } else {
        $('#documentViewerBody').innerHTML = `<pre class="doc-text">${escapeHtml(d.text || 'Sin texto extraído.')}</pre>`;
      }
    }

    function closeDocumentViewer() {
      hideModal('documentViewerModal');
      activeDocument = null;
    }

    async function askDocumentAI() {
      const q = $('#documentAIInput').value.trim();
      const selected = activeDocument;
      const epoch = documentViewEpoch;
      if (!q || !selected || documentAIBusy) return;
      documentAIBusy = true;
      $('#documentAIAsk').disabled = true;
      const chat = $('#documentAIChat');
      chat.insertAdjacentHTML('beforeend', `<div class="msg user">${escapeHtml(q)}</div>`);
      $('#documentAIInput').value = '';
      try {
        if (!state.web) throw new Error('Activá Internet para usar la IA externa.');
        if (!ctx.isOpenRouterConnected?.() || typeof ctx.askOpenRouter !== 'function') {
          throw new Error('Conectá OpenRouter en Ajustes para consultar documentos con IA externa.');
        }
        const terms = ctx.searchTerms ? ctx.searchTerms(q) : [];
        const excerpt = (selected.chunks || [selected.text || ''])
          .map(text => ({ text, score: ctx.termScore ? ctx.termScore(norm(text), terms) : 0 }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 6)
          .map(x => x.text)
          .join('\n')
          .slice(0, 6000);
        const out = await ctx.askOpenRouter(q, { context: excerpt });
        if (epoch !== documentViewEpoch) return;
        if (!out.ok) throw new Error(out.error || 'Sin respuesta externa');
        const note = `Respuesta externa (${out.model}) basada en extractos del documento seleccionado.`;
        chat.insertAdjacentHTML('beforeend', `<div class="msg bot">${escapeHtml(out.answer)}<div class="footer-note">${escapeHtml(note)}</div></div>`);
      } catch (e) {
        if (epoch === documentViewEpoch) {
          chat.insertAdjacentHTML('beforeend', `<div class="msg bot">No se pudo consultar la IA externa: ${escapeHtml(e.message)}. El documento sigue disponible para lectura local.</div>`);
        }
      } finally {
        documentAIBusy = false;
        $('#documentAIAsk').disabled = false;
        chat.scrollTop = chat.scrollHeight;
      }
    }

    function importDocumentFile(file) {
      const job = async () => {
        documentJob = { cancelled: false };
        if ($('#cancelDocumentBtn')) $('#cancelDocumentBtn').disabled = false;
        try {
          const d = await indexLocalFile(file);
          saveActivity(`${d.duplicate ? 'Documento ya presente' : 'Documento guardado'}: ${file.name}`);
          documentProgress(d.duplicate ? 'Duplicado: se conservó el documento existente.' : 'Guardado e indexado: ' + file.name);
          toast(d.duplicate ? 'Este documento ya estaba guardado.' : 'Documento guardado: ' + file.name);
          return d;
        } catch (e) {
          documentProgress('No se guardó ' + file.name + ': ' + e.message);
          toast('No se guardó el documento: ' + e.message);
          return null;
        } finally {
          documentJob = null;
          if ($('#cancelDocumentBtn')) $('#cancelDocumentBtn').disabled = true;
        }
      };
      const result = documentQueue.then(job, job);
      documentQueue = result.catch(() => {});
      return result;
    }

    async function importPdf(file) { return importDocumentFile(file); }

    // --- Escáner QR y utilidades de cámara ---
    async function loadQrFallback() { await loadScript('./jsQR.js', 'jsQR'); }

    async function decodeQrImage(file) {
      try {
        const bitmap = await createImageBitmap(file);
        if ('BarcodeDetector' in window) {
          try {
            const detector = new BarcodeDetector({ formats: ['qr_code'] });
            const codes = await detector.detect(bitmap);
            if (codes[0]?.rawValue) { bitmap.close(); processQr(codes[0].rawValue); return; }
          } catch (e) {
            console.warn('BarcodeDetector imagen; se usa jsQR', e);
          }
        }
        await loadQrFallback();
        const canvas = DOM.createElement('canvas');
        const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
        ctx2d.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        const img = ctx2d.getImageData(0, 0, canvas.width, canvas.height);
        const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
        if (!code?.data) throw new Error('No se detectó un QR en la imagen.');
        processQr(code.data);
      } catch (e) {
        console.error(e);
        toast('No se pudo leer el QR: ' + e.message);
      }
    }

    function cameraLabelScore(device) {
      const label = String(device?.label || '').toLowerCase();
      let score = 0;
      if (/back|rear|trasera|posterior|environment/.test(label)) score += 40;
      if (/main|principal|primary/.test(label)) score += 80;
      if (/tele|telephoto|zoom|periscope/.test(label)) score += 95;
      if (/ultra.?wide|ultrawide|ultra gran|gran angular|wide angle/.test(label)) score -= 140;
      if (/front|frontal|user|selfie/.test(label)) score -= 220;
      if (/depth|macro/.test(label)) score -= 30;
      return score;
    }

    async function listCameraDevices() {
      if (!navigator.mediaDevices?.enumerateDevices) return [];
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter(d => d.kind === 'videoinput');
    }

    function renderCameraChoices(devices, selectId = 'qrCameraSelect') {
      const select = $('#' + selectId);
      if (!select) return;
      const current = select.value;
      select.innerHTML = '';
      const auto = DOM.createElement('option');
      auto.value = '';
      auto.textContent = 'Automática — principal/teleobjetivo';
      select.appendChild(auto);
      for (const d of devices) {
        const o = DOM.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || `Cámara ${select.options.length}`;
        select.appendChild(o);
      }
      if (current && devices.some(d => d.deviceId === current)) select.value = current;
    }

    async function openQrStream(deviceId) {
      const constraints = {
        video: deviceId
          ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      };
      return navigator.mediaDevices.getUserMedia(constraints);
    }

    async function decodeQrVideoFrame(video, canvas, ctx2d) {
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
      const max = 960;
      const scale = Math.min(1, max / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = ctx2d.getImageData(0, 0, canvas.width, canvas.height);
      try {
        const code = window.jsQR?.(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
        if (code?.data) return code.data;
      } catch {}
      return null;
    }

    function stopQr() {
      if (state.stream) {
        state.stream.getTracks().forEach(t => t.stop());
        state.stream = null;
      }
      state.scanBusy = false;
      const v = $('#qrVideo');
      if (v) v.srcObject = null;
      $('#qrStage')?.classList.add('black');
      if ($('#qrStageText')) $('#qrStageText').textContent = 'Cámara detenida';
    }

    function processQr(raw) {
      const id = qrExtractId(raw);
      const r = state.inventory.find(x => x.id === id);
      stopQr();
      $('#qrStage')?.classList.add('black');
      if (r) {
        $('#qrResult').innerHTML = `<div class="notice"><strong>${escapeHtml(r.id)}</strong><br>${escapeHtml(r.name)}<br><span class="muted">${escapeHtml(r.formula || 'Sin fórmula')} · ${escapeHtml(r.location || 'Sin ubicación')}</span></div><button class="btn primary section" id="qrOpenResult">Abrir ficha</button>`;
        $('#qrOpenResult').onclick = () => ctx.openItem(r.id);
        saveActivity(`QR leído: ${r.id}`);
      } else {
        $('#qrResult').innerHTML = `<div class="notice warn">Código detectado: <strong>${escapeHtml(id || raw)}</strong><br>No existe un registro con ese ID.</div>`;
      }
    }

    async function startQr() {
      if (!navigator.mediaDevices?.getUserMedia) {
        toast('La cámara no está disponible en este navegador/contexto. Usá HTTPS o carga un ID manual.');
        return false;
      }
      stopQr();
      try {
        const requestedId = $('#qrCameraSelect')?.value || '';
        const deviceId = requestedId || null;
        state.stream = await openQrStream(deviceId);
        const devices = await listCameraDevices();
        renderCameraChoices(devices);
        let preferred = requestedId || null;
        if (!preferred) {
          const labeled = devices.filter(d => d.label);
          preferred = [...labeled].sort((a, b) => cameraLabelScore(b) - cameraLabelScore(a))[0]?.deviceId || null;
        }
        const activeTrack = state.stream.getVideoTracks()[0];
        const activeSettings = activeTrack?.getSettings?.() || {};
        if (preferred && activeSettings.deviceId && preferred !== activeSettings.deviceId) {
          activeTrack.stop();
          state.stream = await openQrStream(preferred);
        }
        if (preferred && $('#qrCameraSelect')) $('#qrCameraSelect').value = preferred;
        const v = $('#qrVideo');
        v.srcObject = state.stream;
        await v.play();
        $('#qrStage').classList.remove('black');
        $('#qrStageText').textContent = 'Buscando código…';
        await loadQrFallback();
        let detector = null;
        try { if ('BarcodeDetector' in window) detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; }
        const canvas = DOM.createElement('canvas');
        const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
        let lastDetector = 0;
        const loop = async (now = performance.now()) => {
          if (!state.stream || state.scanBusy) return;
          let raw = null;
          if (detector && now - lastDetector > 180) {
            lastDetector = now;
            try {
              const codes = await detector.detect(v);
              raw = codes[0]?.rawValue || null;
            } catch { detector = null; }
          }
          if (!raw) raw = await decodeQrVideoFrame(v, canvas, ctx2d);
          if (raw) { state.scanBusy = true; processQr(raw); return; }
          requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        return true;
      } catch (e) {
        console.error(e);
        stopQr();
        toast('No se pudo iniciar la cámara seleccionada: ' + e.message);
        return false;
      }
    }

    async function switchQrCamera(deviceId) {
      const select = $('#qrCameraSelect');
      if (select && deviceId !== undefined) select.value = deviceId;
      if (!state.stream) { toast('Elegí una cámara y luego iniciá la cámara.'); return; }
      try {
        const next = await openQrStream(deviceId);
        const old = state.stream;
        state.stream = next;
        old?.getTracks().forEach(t => t.stop());
        const v = $('#qrVideo');
        v.srcObject = next;
        await v.play();
        $('#qrStageText').textContent = 'Cámara cambiada · buscando código…';
      } catch (e) {
        toast('No se pudo cambiar a esa cámara: ' + e.message);
      }
    }

    return {
      openDocDB,
      putDoc,
      getDocByPath,
      toLightDocMeta,
      getCachedDocs,
      docType,
      chunkText,
      entityRelations,
      indexDocument,
      deleteDocument,
      getAllDocsWithTombstones,
      applyRemoteDocument,
      confirmAndDeleteDocument,
      computeStorageBreakdown,
      renderStorageBreakdown,
      formatBytes,
      indexDocTokens,
      removeDocTokens,
      rebuildDocTokenIndex,
      getDocTokenIndexStats: () => ({ tokens: docTokenIndex.size, documents: docTokensByPath.size }),
      documentSummary,
      renderDocuments,
      documentSearch,
      crossRelations,
      documentProgress,
      cancelDocuments,
      checkDocumentCancellation,
      validateDocumentFile,
      JSZipReady,
      extractPdfText,
      extractSpreadsheet,
      indexLocalFile,
      loadCachedDocumentIndex,
      syncPublishedDocuments,
      syncRepository,
      openDocumentViewer,
      closeDocumentViewer,
      askDocumentAI,
      importPdf,
      importDocumentFile,
      getActiveDocument,
      clearDocumentViewerState,
      loadQrFallback,
      decodeQrImage,
      cameraLabelScore,
      listCameraDevices,
      renderCameraChoices,
      startQr,
      switchQrCamera,
      stopQr,
      processQr
    };
  }

  root.NexusDocumentsQr = Object.freeze({ createDocumentsQrModule });
})(globalThis);
