/* NEXUS-X · Módulo de inventario, catálogo, dashboard, informes e investigación local-first. */
(function (root) {
  'use strict';

  function createInventoryCatalogModule(ctx) {
    const {
      DOM, $, $$, state, health, CATALOG_URL, INVENTORY_RECOVERY_KEY, WEB_TIMEOUT,
      readStorage, readStorageStrict, writeStorage, readJsonStorage, toast, showModal, hideModal,
      saveActivity, download, fetchTimeout, setView
    } = ctx;

    const { escapeHtml, norm, safeExternalUrl, validId, buildInventoryCsv } = root.NexusSecurityIds;
    const {
      validateInventory, normalizeRecord, nextId: nextInventoryId,
      inventoryStatus, runIntegrity: computeIntegrity
    } = root.NexusInventoryDomain;
    const { isoDate } = root.NexusCalendarDomain;

    const searchMemo = new WeakMap();
    const SEARCH_STOP = new Set('de del la el los las un una unos unas en sobre para por con y que tenemos hay nuestro nuestra documento documentos archivo archivos material materiales sustancia sustancias muestra muestrame mostrame buscar busca buscame nexus'.split(' '));

    function searchTerms(q) {
      return [...new Set(
        (norm(q).match(/[\p{L}\p{N}]+/gu) || [])
          .filter(t => !SEARCH_STOP.has(t) && t.length > 1)
          .map(t => (t.length > 4 ? t.replace(/(?:es|s)$/, '') : t))
      )];
    }

    function searchText(record) {
      let cached = searchMemo.get(record);
      if (!cached) {
        cached = norm(Object.values(record).filter(v => typeof v === 'string' || typeof v === 'number').join(' '));
        searchMemo.set(record, cached);
      }
      return cached;
    }

    function termScore(text, terms) {
      return terms.length && terms.every(t => text.includes(t))
        ? terms.reduce((n, t) => n + (text.includes(t) ? 10 : 0), 0)
        : 0;
    }

    // Índice invertido compacto (Int32Array por token) construido por lotes (~8 ms) sin bloquear el hilo principal.
    const INDEX_SYNC_LIMIT = 500;
    const INDEX_CHUNK_BUDGET_MS = 8;
    let invCacheRef = null;
    let invCacheLen = -1;
    let invIndexEpoch = 0;
    let invIndexPromise = null;
    let invCache = {
      ready: true,
      building: false,
      progress: 100,
      maxChunkMs: 0,
      locs: [],
      counts: { ok: 0, warn: 0, danger: 0 },
      tokenIndex: new Map()
    };

    function setInventoryIndexStatus(text, visible = false) {
      const el = $('#inventoryIndexStatus');
      if (!el) return;
      el.textContent = text;
      el.hidden = !visible;
    }

    function scheduleIndexYield(fn) {
      if (typeof globalThis.requestIdleCallback === 'function') {
        globalThis.requestIdleCallback(() => fn(), { timeout: 24 });
      } else {
        setTimeout(fn, 0);
      }
    }

    function extractRecordTokens(r) {
      const raw = `${norm(r.id)} ${norm(r.originalNumber)} ${norm(r.name)} ${norm(r.formula)} ${norm(r.location)}`;
      const toks = raw.match(/[a-z0-9]+/g);
      if (!toks) return [];
      const seen = new Set();
      const out = [];
      for (let i = 0; i < toks.length; i++) {
        const tok = toks[i];
        if (tok.length < 2 || seen.has(tok)) continue;
        seen.add(tok);
        out.push(tok);
        if (tok.length > 4 && /(?:es|s)$/.test(tok)) {
          const stem = tok.replace(/(?:es|s)$/, '');
          if (stem.length >= 2 && !seen.has(stem)) {
            seen.add(stem);
            out.push(stem);
          }
        }
      }
      return out;
    }

    function compactTokenIndex(rawMap) {
      const compact = new Map();
      for (const [tok, arr] of rawMap.entries()) {
        compact.set(tok, Int32Array.from(arr));
      }
      rawMap.clear();
      return compact;
    }

    function buildInventoryIndexAsync(list = state.inventory) {
      const rows = Array.isArray(list) ? list : [];
      if (rows === invCacheRef && rows.length === invCacheLen && (invCache.ready || invCache.building)) {
        return invIndexPromise || Promise.resolve(invCache);
      }
      invCacheRef = rows;
      invCacheLen = rows.length;
      const epoch = ++invIndexEpoch;
      const locSet = new Set();
      const counts = { ok: 0, warn: 0, danger: 0 };
      const rawTokens = new Map();

      const processOne = i => {
        const r = rows[i];
        const status = inventoryStatus(r);
        counts[status[0]]++;
        if (r.location) locSet.add(r.location);
        const toks = extractRecordTokens(r);
        for (let t = 0; t < toks.length; t++) {
          const tok = toks[t];
          let bucket = rawTokens.get(tok);
          if (!bucket) { bucket = []; rawTokens.set(tok, bucket); }
          bucket.push(i);
        }
      };

      const finish = maxChunkMs => {
        if (epoch !== invIndexEpoch) return invCache;
        const locs = [...locSet].sort((a, b) => a.localeCompare(b, 'es'));
        locSet.clear();
        invCache = {
          ready: true,
          building: false,
          progress: 100,
          maxChunkMs,
          locs,
          counts,
          tokenIndex: compactTokenIndex(rawTokens)
        };
        setInventoryIndexStatus('', false);
        return invCache;
      };

      // Inventarios pequeños: indexado síncrono instantáneo (<3 ms)
      if (rows.length <= INDEX_SYNC_LIMIT) {
        const t0 = globalThis.performance?.now?.() ?? Date.now();
        for (let i = 0; i < rows.length; i++) processOne(i);
        const dt = (globalThis.performance?.now?.() ?? Date.now()) - t0;
        const done = finish(dt);
        invIndexPromise = Promise.resolve(done);
        return invIndexPromise;
      }

      // Inventarios grandes: construcción incremental por lotes (~8 ms) sin congelar la UI
      invCache = {
        ready: false,
        building: true,
        progress: 0,
        maxChunkMs: 0,
        locs: [],
        counts: { ok: 0, warn: 0, danger: 0 },
        tokenIndex: new Map()
      };
      setInventoryIndexStatus('Indexando… 0 %', true);

      let cursor = 0;
      let maxChunkMs = 0;
      invIndexPromise = new Promise(resolve => {
        const step = () => {
          if (epoch !== invIndexEpoch) { resolve(invCache); return; }
          const sliceStart = globalThis.performance?.now?.() ?? Date.now();
          let processedInSlice = 0;
          while (cursor < rows.length) {
            processOne(cursor++);
            processedInSlice++;
            if ((processedInSlice & 63) === 0) {
              const elapsed = (globalThis.performance?.now?.() ?? Date.now()) - sliceStart;
              if (elapsed >= INDEX_CHUNK_BUDGET_MS) break;
            }
          }
          const sliceMs = (globalThis.performance?.now?.() ?? Date.now()) - sliceStart;
          if (sliceMs > maxChunkMs) maxChunkMs = sliceMs;

          if (cursor < rows.length) {
            const pct = Math.min(99, Math.round((cursor / rows.length) * 100));
            invCache.progress = pct;
            invCache.maxChunkMs = maxChunkMs;
            setInventoryIndexStatus(`Indexando… ${pct} % (${cursor.toLocaleString('es-AR')} / ${rows.length.toLocaleString('es-AR')})`, true);
            scheduleIndexYield(step);
          } else {
            const done = finish(maxChunkMs);
            if (state.view === 'inventory') {
              try { renderInventory(); } catch {}
            }
            resolve(done);
          }
        };
        scheduleIndexYield(step);
      });
      return invIndexPromise;
    }

    function ensureInventoryCache() {
      const list = Array.isArray(state.inventory) ? state.inventory : [];
      if (list !== invCacheRef || list.length !== invCacheLen) {
        buildInventoryIndexAsync(list);
      }
      return invCache;
    }

    function candidateIndicesForTerms(terms, cache) {
      if (!cache.ready || !terms.length || state.inventory.length < 200) return null;
      let best = null;
      for (const term of terms) {
        if (term.length < 2) return null;
        const exact = cache.tokenIndex.get(term);
        if (exact && exact.length) {
          if (!best || exact.length < best.length) best = exact;
        }
      }
      return best;
    }

    function scoreRecordDirect(r, nq, terms) {
      const name = norm(r.name);
      const formula = norm(r.formula);
      const id = norm(r.id);
      const loc = norm(r.location);
      const hay = `${id} ${norm(r.originalNumber)} ${name} ${formula} ${norm(r.physicalState)} ${norm(r.presentation)} ${loc} ${norm(r.notes)}`;
      let score = termScore(hay, terms);
      if (id === nq || name === nq) score += 100;
      if (formula && formula === nq) score += 80;
      if (name.includes(nq)) score += 45;
      if (formula && formula.includes(nq)) score += 35;
      if (loc.includes(nq)) score += 20;
      if (hay.includes(nq)) score += 10;
      return score;
    }

    function rankInventory(q) {
      const nq = norm(q);
      const terms = searchTerms(q);
      if (!nq || !terms.length) return [];
      const list = Array.isArray(state.inventory) ? state.inventory : [];
      const cache = ensureInventoryCache();
      const candidates = candidateIndicesForTerms(terms, cache);
      const out = [];
      if (candidates) {
        for (let i = 0; i < candidates.length; i++) {
          const r = list[candidates[i]];
          if (!r) continue;
          const score = scoreRecordDirect(r, nq, terms);
          if (score > 0) out.push({ r, score });
        }
        if (!out.length) {
          for (let i = 0; i < list.length; i++) {
            const score = scoreRecordDirect(list[i], nq, terms);
            if (score > 0) out.push({ r: list[i], score });
          }
        }
      } else {
        // Fallback lineal activo mientras el índice se construye o para inventarios pequeños
        for (let i = 0; i < list.length; i++) {
          const score = scoreRecordDirect(list[i], nq, terms);
          if (score > 0) out.push({ r: list[i], score });
        }
      }
      return out.sort((a, b) => b.score - a.score || a.r.id.localeCompare(b.r.id));
    }

    function getInventoryIndexStatus() {
      return {
        ready: invCache.ready,
        building: invCache.building,
        progress: invCache.progress,
        maxChunkMs: invCache.maxChunkMs,
        tokens: invCache.tokenIndex.size
      };
    }

    function searchLocal(q) {
      return rankInventory(q).slice(0, 12);
    }

    async function loadCatalogMaster() {
      try {
        const res = await fetchTimeout(CATALOG_URL, { cache: 'no-store' }, 8000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const rows = Array.isArray(data?.sheets?.Hoja1?.rows) ? data.sheets.Hoja1.rows : [];
        state.catalog = rows.map((row, i) => normalizeRecord({
          id: row._NEXUS_ID || '',
          originalNumber: row['Nº'],
          name: row['Sustancia│Mezcla│Material'],
          formula: row['Fórmula'],
          physicalState: row['Estado Físico'],
          presentation: row['Presentación (c/d: se desconoce la cantidad│s: sólido│l: liquido)'],
          originalPackage: row['Envase original '],
          expiry: row['Fecha de envasado o vencimiento'],
          location: row['Ubicaciónen el armario'],
          notes: row.Observaciones,
          source: 'catalogo_maestro.json'
        }, i + 1)).filter(r => r.name.trim());
        return state.catalog;
      } catch (e) {
        state.catalog = [];
        health.errors.push({ domain: 'Catalog', message: 'No se pudo abrir el catálogo: ' + (e.message || e) });
        return [];
      }
    }

    function renderMiniCalendar() {
      const el = $('#miniCalendar');
      if (!el) return;
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      const last = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      let html = ['D', 'L', 'M', 'M', 'J', 'V', 'S'].map(x => '<span>' + x + '</span>').join('');
      for (let i = 0; i < start.getDay(); i++) html += '<span></span>';
      for (let day = 1; day <= last; day++) {
        html += `<span class="${day === now.getDate() ? 'today' : ''}">${day}</span>`;
      }
      const upcoming = (ctx.calendarEvents?.() || [])
        .filter(e => e.date >= isoDate(now))
        .sort((a, b) => a.date.localeCompare(b.date))
        .slice(0, 3);
      html += upcoming.length
        ? upcoming.map(e => `<span class="event">${escapeHtml(e.date)} · ${escapeHtml(e.text)}</span>`).join('')
        : '<span class="event">Sin próximos eventos guardados</span>';
      el.innerHTML = html;
      const monthEl = $('#miniCalendarMonth');
      if (monthEl) {
        monthEl.textContent = new Intl.DateTimeFormat('es', { month: 'long', year: 'numeric' }).format(now);
      }
    }

    function runIntegrity() {
      return computeIntegrity(state.inventory);
    }

    function renderDashboard() {
      const inv = state.inventory;
      renderMiniCalendar();
      const counts = { ok: 0, warn: 0, danger: 0 };
      inv.forEach(r => counts[inventoryStatus(r)[0]]++);
      const total = inv.length || 1;
      const a = counts.ok / total * 100;
      const b = (counts.ok + counts.warn) / total * 100;
      $('#inventoryDonut').style.background = inv.length
        ? `conic-gradient(var(--ok) 0 ${a}%,var(--warn) ${a}% ${b}%,var(--danger) ${b}% 100%)`
        : 'var(--line)';
      $('#inventoryDonut').setAttribute('aria-label', `${counts.ok} sin alertas de fecha, ${counts.warn} fechas para revisar, ${counts.danger} alertas`);
      $('#legendStatus').textContent = `Fechas: ${counts.ok} sin alertas · ${counts.warn} revisar · ${counts.danger} alertas`;
      const integrityOk = runIntegrity().ok;
      $('#identityStatus').textContent = integrityOk ? 'Identidades válidas' : 'Revisar identidades';
      $('#taskIntegrity').textContent = integrityOk ? '✓ comprobada' : 'Revisar';
      $('#statInventory').textContent = inv.length;
      $('#statLocations').textContent = new Set(inv.map(x => x.location).filter(Boolean)).size;
      $('#statFormula').textContent = inv.filter(x => x.formula).length;
      $('#taskFormula').textContent = inv.filter(x => !x.formula).length;
      $('#taskLocation').textContent = inv.filter(x => !x.location).length;
      $('#taskDocs').textContent = state.docs.length;
      $('#legendKnown').textContent = inv.length;
      $('#statSystem').textContent = state.inventoryReadOnly || state.inventoryError
        ? 'REVISAR'
        : integrityOk ? 'OK' : 'REVISAR';
    }

    function renderActivity() {
      const el = $('#activity');
      if (!el) return;
      el.innerHTML = state.activity.length
        ? state.activity.map(a => `<div class="activity"><span>●</span><span>${escapeHtml(a.text)}</span><span class="time">${escapeHtml(a.at)}</span></div>`).join('')
        : '<div class="empty">Sin actividad todavía.</div>';
    }

    function filteredInventory() {
      const q = norm($('#inventorySearch')?.value || '');
      const loc = $('#locationFilter')?.value || '';
      const status = $('#statusFilter')?.value || '';
      const rows = q ? rankInventory(q).map(x => x.r) : state.inventory;
      return rows.filter(r => {
        const st = inventoryStatus(r)[0];
        return (!loc || r.location === loc) && (!status || st === status);
      });
    }

    const INVENTORY_PAGE_SIZE = 100;
    let inventoryVisibleLimit = INVENTORY_PAGE_SIZE;
    let inventoryLastFilterKey = '';
    let inventoryEventsBound = false;

    function bindInventoryDelegates() {
      if (inventoryEventsBound) return;
      inventoryEventsBound = true;
      const table = $('#inventoryTable');
      table?.addEventListener?.('click', event => {
        const target = event.target?.closest?.('[data-edit],[data-fav],[data-inv-more]');
        if (!target) return;
        if (target.dataset.edit) openItem(target.dataset.edit);
        else if (target.dataset.fav) toggleFavorite(target.dataset.fav);
        else if (target.dataset.invMore) {
          inventoryVisibleLimit += INVENTORY_PAGE_SIZE;
          renderInventory();
        }
      });
      const quick = $('#inventoryQuick');
      quick?.addEventListener?.('click', event => {
        const btn = event.target?.closest?.('[data-qfilter]');
        if (!btn) return;
        $('#statusFilter').value = btn.dataset.qfilter;
        inventoryVisibleLimit = INVENTORY_PAGE_SIZE;
        renderInventory();
      });
    }

    function renderInventory() {
      bindInventoryDelegates();
      const cache = ensureInventoryCache();
      const locs = cache.locs;
      const sel = $('#locationFilter');
      if (sel) {
        const cur = sel.value;
        sel.innerHTML = '<option value="">Todas las ubicaciones</option>' + locs.map(x => `<option>${escapeHtml(x)}</option>`).join('');
        if (locs.includes(cur)) sel.value = cur;
      }
      const sf = $('#statusFilter');
      const statusCur = sf?.value || '';
      if (sf) sf.value = statusCur;
      const filterKey = `${$('#inventorySearch')?.value || ''}|${sel?.value || ''}|${statusCur}`;
      if (filterKey !== inventoryLastFilterKey) {
        inventoryLastFilterKey = filterKey;
        inventoryVisibleLimit = INVENTORY_PAGE_SIZE;
      }
      const rows = filteredInventory();
      const visibleRows = rows.slice(0, inventoryVisibleLimit);
      const remaining = rows.length - visibleRows.length;
      $('#inventorySummary').textContent = remaining > 0
        ? `Mostrando ${visibleRows.length} de ${rows.length} coincidencias (${state.inventory.length} registros totales).`
        : `Mostrando ${rows.length} de ${state.inventory.length} registros.`;
      const counts = cache.counts;
      const quick = $('#inventoryQuick');
      if (quick) {
        quick.innerHTML = `<button class="btn" data-qfilter="">Todos · ${state.inventory.length}</button><button class="btn teal" data-qfilter="ok">Vigentes · ${counts.ok}</button><button class="btn" data-qfilter="warn">Revisar · ${counts.warn}</button><button class="btn danger" data-qfilter="danger">Alertas · ${counts.danger}</button>`;
      }
      const table = $('#inventoryTable');
      table.innerHTML = visibleRows.length
        ? `<table><thead><tr><th>ID</th><th>Sustancia / material</th><th>Fórmula</th><th>Estado</th><th>Presentación</th><th>Ubicación</th><th>Vencimiento</th><th></th></tr></thead><tbody>${visibleRows.map(r => {
          const st = inventoryStatus(r);
          const fav = state.favorites.has(r.id);
          return `<tr><td class="id">${escapeHtml(r.id)}</td><td><strong>${escapeHtml(r.name)}</strong><br><span class="muted">Original: ${escapeHtml(r.originalNumber)}</span></td><td>${escapeHtml(r.formula || '—')}</td><td>${escapeHtml(r.physicalState || '—')}</td><td>${escapeHtml(r.presentation || '—')}</td><td>${escapeHtml(r.location || '—')}</td><td><span class="badge ${st[0]}">${escapeHtml(st[1])}</span></td><td><div class="row-actions"><button class="favorite-btn ${fav ? 'active' : ''}" title="${fav ? 'Quitar de favoritos' : 'Agregar a favoritos'}" data-fav="${escapeHtml(r.id)}">${fav ? '★' : '☆'}</button><button class="btn" data-edit="${escapeHtml(r.id)}">Abrir</button></div></td></tr>`;
        }).join('')}</tbody></table>${remaining > 0 ? `<div class="toolbar section inv-more-bar"><button class="btn teal" data-inv-more="1">Mostrar ${Math.min(INVENTORY_PAGE_SIZE, remaining)} más (${remaining} restantes)</button></div>` : ''}`
        : '<div class="empty">No hay coincidencias.</div>';
    }

    function openItem(id) {
      const r = state.inventory.find(x => x.id === id);
      if (!r) return;
      state.editingId = id;
      $('#fId').readOnly = true;
      $('#itemModalTitle').textContent = r.id;
      $('#fId').value = r.id;
      $('#fOriginal').value = r.originalNumber;
      $('#fName').value = r.name;
      $('#fFormula').value = r.formula;
      $('#fState').value = r.physicalState;
      $('#fPresentation').value = r.presentation;
      $('#fPackage').value = r.originalPackage;
      $('#fExpiry').value = r.expiry;
      $('#fLocation').value = r.location;
      $('#fNotes').value = r.notes;
      $('#deleteItemBtn').style.display = 'inline-block';
      showModal('itemModal');
    }

    function nextId() {
      return nextInventoryId(state.inventory);
    }

    function newItem() {
      state.editingId = null;
      $('#fId').readOnly = false;
      ['fId', 'fOriginal', 'fName', 'fFormula', 'fState', 'fPresentation', 'fPackage', 'fExpiry', 'fLocation', 'fNotes']
        .forEach(id => { $('#' + id).value = ''; });
      $('#fId').value = nextId();
      $('#deleteItemBtn').style.display = 'none';
      $('#itemModalTitle').textContent = 'Nuevo registro';
      showModal('itemModal');
    }

    function saveItem() {
      const old = state.inventory.find(x => x.id === state.editingId);
      const r = normalizeRecord({
        id: $('#fId').value,
        originalNumber: $('#fOriginal').value,
        name: $('#fName').value.trim(),
        formula: $('#fFormula').value,
        physicalState: $('#fState').value,
        presentation: $('#fPresentation').value,
        originalPackage: $('#fPackage').value,
        expiry: $('#fExpiry').value,
        location: $('#fLocation').value,
        notes: $('#fNotes').value,
        source: old?.source || 'local'
      }, old?.record || state.inventory.length + 1);
      if (!validId(r.id) || !r.name.trim()) {
        toast('ID NEXUS-X válido y nombre son obligatorios.');
        return false;
      }
      if (state.editingId && r.id !== state.editingId) {
        toast('La identidad de un registro existente no puede cambiar.');
        return false;
      }
      if (!state.editingId && state.inventory.some(x => x.id === r.id)) {
        toast('Ese ID ya existe; abrí su ficha para editarlo.');
        return false;
      }
      const next = old ? state.inventory.map(x => (x.id === old.id ? r : x)) : [...state.inventory, r];
      if (!ctx.saveInventory(next, { backup: Boolean(old) })) return false;
      saveActivity(`${old ? 'Registro actualizado' : 'Registro creado'}: ${r.id}`);
      hideModal('itemModal');
      ctx.renderAll();
      toast('Registro guardado.');
      return true;
    }

    function deleteItem() {
      const id = state.editingId;
      if (!id || !confirm(`¿Eliminar ${id}? Podrás recuperar la copia anterior desde Ajustes.`)) return false;
      if (!ctx.saveInventory(state.inventory.filter(x => x.id !== id), { backup: true })) return false;
      saveActivity(`Registro eliminado: ${id}`);
      hideModal('itemModal');
      ctx.renderAll();
      return true;
    }

    function toggleFavorite(id) {
      // Releer el estado actual para no pisar cambios de otra pestaña.
      let current;
      try {
        const raw = readStorageStrict('nexus_x_favorites_v1');
        current = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(current)) throw new Error('Favoritos locales no válidos');
      } catch (e) {
        readJsonStorage('nexus_x_favorites_v1', []);
        toast('No se guardó el favorito: ' + e.message);
        return false;
      }
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        writeStorage('nexus_x_favorites_v1', JSON.stringify([...next]));
      } catch (e) {
        toast('No se guardó el favorito: ' + e.message);
        return false;
      }
      state.favorites = next;
      saveActivity(`${state.favorites.has(id) ? 'Favorito agregado' : 'Favorito quitado'}: ${id}`);
      renderInventory();
    }

    async function importExcel(file) {
      try {
        await ctx.validateDocumentFile(file);
        const parsed = await ctx.extractSpreadsheet(file);
        const rows = [];
        for (const sheet of parsed.sheets) {
          const data = sheet.rows;
          if (!data.length) continue;
          const hi = data.slice(0, 12).findIndex(row =>
            row.some(value => /^(nombre|descripcion|sustancia|sustancia mezcla material|material)$/.test(norm(value).replace(/[^a-z0-9]+/g, ' ').trim()))
          );
          if (hi < 0) continue;
          const headers = data[hi].map((x, i) => String(x || `Campo ${i + 1}`).trim());
          for (let i = hi + 1; i < data.length; i++) {
            const raw = {};
            headers.forEach((h, j) => { raw[h] = data[i][j] ?? ''; });
            if (Object.values(raw).some(v => String(v).trim())) rows.push(raw);
          }
        }
        if (!rows.length) throw new Error('No se encontraron filas.');
        const mapped = rows.map((r, i) => {
          const keys = Object.keys(r);
          const pick = (...names) => {
            const k = keys.find(key =>
              names.includes(norm(key).replace(/[^a-z0-9]+/g, ' ').trim()) ||
              (names.includes('presentacion') && norm(key).startsWith('presentacion '))
            );
            return k ? r[k] : '';
          };
          return normalizeRecord({
            id: pick('id nexus x', 'id_nexus_x', 'id', 'codigo nexus', 'codigo'),
            originalNumber: pick('nº original', 'n° original', 'numero original', 'nro original', 'n', 'no'),
            name: pick('sustancia mezcla material', 'sustancia', 'mezcla', 'material', 'nombre', 'descripcion'),
            formula: pick('formula', 'fórmula', 'formula quimica', 'fórmula química'),
            physicalState: pick('estado fisico', 'estado físico'),
            presentation: pick('presentacion', 'presentación'),
            originalPackage: pick('envase original'),
            expiry: pick('fecha envasado vencimiento', 'vencimiento', 'fecha vencimiento', 'fecha de envasado o vencimiento'),
            location: pick('ubicacion armario', 'ubicación armario', 'ubicacion', 'ubicación', 'estante', 'ubicacionen el armario', 'ubicacion en el armario'),
            notes: pick('observaciones', 'notas', 'comments')
          }, i + 1);
        });
        let generated = 0;
        const used = new Set(mapped.filter(r => validId(r.id)).map(r => r.id));
        let next = 1;
        mapped.forEach(r => {
          if (!validId(r.id)) {
            while (used.has(`NEXUS-X-${String(next).padStart(4, '0')}`)) next++;
            r.id = `NEXUS-X-${String(next).padStart(4, '0')}`;
            used.add(r.id);
            next++;
            generated++;
          }
        });
        validateInventory(mapped, null);
        if (!confirm(`¿Reemplazar el inventario por ${mapped.length} registros de Excel? Se guardará una copia anterior.`)) return;
        await ctx.indexLocalFile(file, parsed.text);
        if (!ctx.saveInventory(mapped, { backup: true })) return;
        saveActivity(`Excel importado: ${mapped.length} filas · ${generated} IDs normalizados`);
        ctx.renderAll();
        toast(`Excel cargado: ${mapped.length} registros.`);
      } catch (e) {
        console.error(e);
        toast('No se importó el Excel: ' + e.message);
      }
    }

    async function importWord(file) {
      try {
        await ctx.validateDocumentFile(file);
        const { text } = await ctx.JSZipReady(file);
        const blocks = text.split(/(?=REGISTRO\s+\d+)/).slice(1);
        const labels = ['ID_NEXUS_X', 'Nº_Original', 'Sustancia_Mezcla_Material', 'Formula', 'Estado_Fisico', 'Presentacion', 'Envase_Original', 'Fecha_Envasado_Vencimiento', 'Ubicacion_Armario', 'Observaciones'];
        const re = new RegExp('(' + labels.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\s*:\\s*([\\s\\S]*?)(?=\\s+(?:' + labels.join('|') + ')\\s*:|$)', 'g');
        const records = [];
        for (const b of blocks) {
          const mm = b.match(/^REGISTRO\s+(\d+)/);
          if (!mm) continue;
          const o = { record: Number(mm[1]) };
          let m;
          while ((m = re.exec(b))) {
            o[m[1]] = (m[2] || '').replace(/\s+/g, ' ').trim();
          }
          re.lastIndex = 0;
          records.push(normalizeRecord(o, records.length + 1));
        }
        validateInventory(records, null);
        if (!confirm('¿Reemplazar el inventario por el Word maestro validado? Se guardará una copia anterior.')) return;
        await ctx.indexLocalFile(file, text);
        if (!ctx.saveInventory(records, { backup: true })) return;
        saveActivity('Word maestro validado; inventario guardado e índice persistido');
        ctx.renderAll();
        toast('Word validado e indexado: ' + records.length + ' registros.');
      } catch (e) {
        console.error(e);
        toast('Word rechazado; se conservó la base anterior. ' + e.message);
      }
    }

    function exportCsv() {
      download('NEXUS-X-inventario.csv', new Blob([buildInventoryCsv(state.inventory)], { type: 'text/csv;charset=utf-8' }));
    }

    function exportReport() {
      const report = {
        generatedAt: new Date().toISOString(),
        records: state.inventory.length,
        idsValid: state.inventory.every(x => validId(x.id)),
        uniqueIds: new Set(state.inventory.map(x => x.id)).size,
        locations: [...new Set(state.inventory.map(x => x.location).filter(Boolean))],
        inventory: state.inventory,
        recovery: {
          previous: readStorage(INVENTORY_RECOVERY_KEY),
          beforeRestore: readStorage('nexus_x_before_restore_v1')
        },
        documents: state.docs.map(({ blob, ...doc }) => ({ ...doc, binaryIncluded: false, originalAvailable: Boolean(blob || doc.hasBlob) })),
        note: 'Los binarios se descargan desde el visor de documentos. Este informe incluye inventario y texto indexado.'
      };
      download('NEXUS-X-informe.json', new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    }

    function renderReports() {
      const inv = state.inventory;
      $('#reportSummary').innerHTML = `<p><strong>${inv.length}</strong> registros</p><p><strong>${new Set(inv.map(x => x.id)).size}</strong> IDs únicos</p><p><strong>${new Set(inv.map(x => x.location).filter(Boolean)).size}</strong> ubicaciones</p><p><strong>${inv.filter(x => x.formula).length}</strong> con fórmula</p>`;
      $('#integrityBox').textContent = JSON.stringify(runIntegrity(), null, 2);
    }

    const research = root.NexusResearch.createResearchModule(ctx, { searchLocal, openItem });
    const { buildGraphData, renderInteractiveGraph, renderResearchLabs, renderAdversarial, setResearchTab, runResearch, runResearchAI, searchWebSources, runWeb, bumpWebQueryEpoch, saveQueryHistory, renderQueryHistory } = research;

    function openCommandPalette() {
      const items = [
        ['⌕', 'Buscar en inventario', 'Ir a Inventario y enfocar búsqueda', 'inventory'],
        ['⚗', 'Investigar', 'Abrir Investigación', 'research'],
        ['⌗', 'Escanear QR', 'Abrir Escáner QR', 'qr'],
        ['▤', 'Documentos', 'Abrir Documentos', 'documents'],
        ['⌁', 'Informe', 'Abrir Informes', 'reports'],
        ['⚙', 'Ajustes', 'Abrir Ajustes', 'settings']
      ];
      $('#commandList').innerHTML = items.map(x => `<button class="command-item" data-command="${escapeHtml(x[3])}"><span><strong>${escapeHtml(x[0])} ${escapeHtml(x[1])}</strong><br><span class="muted">${escapeHtml(x[2])}</span></span><span class="kbd">Enter</span></button>`).join('');
      $$('[data-command]').forEach(b => {
        b.onclick = () => {
          setView(b.dataset.command);
          hideModal('commandModal');
          if (b.dataset.command === 'inventory') setTimeout(() => $('#inventorySearch').focus(), 50);
        };
      });
      showModal('commandModal');
    }

    return {
      searchTerms,
      searchText,
      termScore,
      rankInventory,
      buildInventoryIndexAsync,
      getInventoryIndexStatus,
      searchLocal,
      loadCatalogMaster,
      renderMiniCalendar,
      runIntegrity,
      renderDashboard,
      renderActivity,
      filteredInventory,
      renderInventory,
      openItem,
      nextId,
      newItem,
      saveItem,
      deleteItem,
      toggleFavorite,
      importExcel,
      importWord,
      exportCsv,
      exportReport,
      renderReports,
      buildGraphData,
      renderInteractiveGraph,
      renderResearchLabs,
      renderAdversarial,
      setResearchTab,
      runResearch,
      runResearchAI,
      searchWebSources,
      runWeb,
      bumpWebQueryEpoch,
      saveQueryHistory,
      renderQueryHistory,
      openCommandPalette
    };
  }

  root.NexusInventoryCatalog = Object.freeze({ createInventoryCatalogModule });
})(globalThis);
