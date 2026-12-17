/* NEXUS-X · Módulo de Calendario, notas locales y control de modo Internet. */
(function (root) {
  'use strict';

  function createCalendarModule(ctx) {
    const {
      $, $$, navigator, state, health, externalRequests,
      writeStorage, readStorageStrict, readJsonStorage, toast, showModal, saveActivity,
      setView, updateNetworkStatus
    } = ctx;

    const { escapeHtml } = root.NexusSecurityIds;
    const {
      isoDate, isValidCalendarDate, filterValidCalendarEvents, validateCalendarEvents,
      parseNaturalCalendarDraft, calendarDateLabel
    } = root.NexusCalendarDomain;

    function localAvailabilityMessage() {
      return state.docIndexReady && health.documents === 'disponible' && !state.inventoryError && !state.inventoryReadOnly
        ? 'NEXUS sigue en modo local: inventario, documentos guardados y comandos disponibles.'
        : 'Las funciones locales siguen disponibles aunque la IA externa no responda.';
    }

    function renderInternetToggle() {
      const btn = $('#webToggle');
      if (!btn) return;
      btn.setAttribute('aria-pressed', String(Boolean(state.web)));
      if (!state.web) { btn.textContent = '🌐 Internet: OFF'; btn.title = 'Activar Internet y servicios externos opcionales'; return; }
      if (!navigator.onLine) { btn.textContent = '🌐 Internet: ON · sin red'; btn.title = 'Internet habilitado en NEXUS-X; el dispositivo está sin conexión'; }
      else { btn.textContent = '🌐 Internet: ON'; btn.title = 'Internet habilitado para búsqueda web, Google Drive y OpenRouter opcional'; }
    }

    async function setInternetMode(enabled, { source = 'ui', runLastQuery = true, silent = false } = {}) {
      const next = Boolean(enabled);
      state.web = next;
      ctx.bumpWebQueryEpoch?.();
      ctx.scheduleVoiceEngineAlignment?.();
      if (!next) {
        for (const c of externalRequests) c.abort();
        renderInternetToggle();
        ctx.renderDriveSyncUI?.().catch(() => {});
        if (!silent) toast('Internet y servicios externos desactivados. NEXUS sigue en modo local.');
        return { ok: true, enabled: false };
      }
      renderInternetToggle();
      ctx.renderDriveSyncUI?.().catch(() => {});
      if (!navigator.onLine) {
        if (!silent) toast('Internet habilitado, pero el dispositivo está sin conexión. NEXUS sigue local.');
        return { ok: false, enabled: true, offline: true };
      }
      ctx.handleConnectivityRestored?.().catch(() => {});
      ctx.renderOpenRouterUI?.();
      if (source === 'ui' && ctx.isOpenRouterConnected && !ctx.isOpenRouterConnected() && ctx.startOpenRouterAuth) {
        if (!silent) toast('Internet activado. Conectando OpenRouter…');
        ctx.startOpenRouterAuth().catch(() => {});
      } else if (!silent) toast('Internet activado.');
      if (runLastQuery && state.lastQuery) ctx.runWeb(state.lastQuery).catch(() => {});
      return { ok: true, enabled: true, source };
    }

    async function handleNetworkChange() {
      updateNetworkStatus();
      ctx.scheduleVoiceEngineAlignment?.();
      renderInternetToggle();
      if (!state.web) return;
      if (!navigator.onLine) {
        for (const c of externalRequests) c.abort();
      }
    }

    // --- CALENDARIO Y NOTAS/RECORDATORIOS LOCALES ---
    const CAL_KEY = 'nexus_x_calendar_v1';
    const NOTES_KEY = 'nexus_x_notes_v1';
    let calCursor = new Date();

    function normalizeNoteRecord(raw, nowIso = new Date().toISOString()) {
      if (!raw || typeof raw !== 'object') return null;
      const texto = String(raw.texto ?? raw.text ?? '').trim();
      const deleted = Boolean(raw.deleted);
      if (!texto && !deleted) return null;
      const createdAt = String(raw.createdAt || nowIso);
      const updatedAt = String(raw.updatedAt || createdAt);
      const id = String(raw.id || ('n_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6)));
      return {
        id,
        texto,
        text: texto,
        time: String(raw.time || '').trim(),
        createdAt,
        updatedAt,
        deleted
      };
    }

    function allLocalNotesWithTombstones() {
      const rows = readJsonStorage(NOTES_KEY, []);
      if (!Array.isArray(rows)) return [];
      return rows.map(r => normalizeNoteRecord(r)).filter(Boolean);
    }

    function localNotes() {
      return allLocalNotesWithTombstones().filter(n => !n.deleted);
    }

    function saveLocalNotes(notes) {
      const clean = (Array.isArray(notes) ? notes : [])
        .map(r => normalizeNoteRecord(r))
        .filter(Boolean)
        .slice(0, 300);
      writeStorage(NOTES_KEY, JSON.stringify(clean));
      return clean;
    }

    function deleteLocalNote(id) {
      const targetId = String(id || '').trim();
      if (!targetId) return false;
      const all = allLocalNotesWithTombstones();
      const idx = all.findIndex(n => n.id === targetId);
      if (idx < 0) return false;
      const nowIso = new Date().toISOString();
      all[idx] = { ...all[idx], deleted: true, updatedAt: nowIso };
      saveLocalNotes(all);
      return true;
    }

    function mergeLocalNotes(incomingNotes) {
      const localAll = allLocalNotesWithTombstones();
      const incoming = (Array.isArray(incomingNotes) ? incomingNotes : [])
        .map(r => normalizeNoteRecord(r))
        .filter(Boolean);
      const byId = new Map();
      for (const n of localAll) byId.set(n.id, n);
      for (const inc of incoming) {
        const cur = byId.get(inc.id);
        if (!cur) {
          byId.set(inc.id, inc);
          continue;
        }
        const curMs = Date.parse(cur.updatedAt || cur.createdAt || '') || 0;
        const incMs = Date.parse(inc.updatedAt || inc.createdAt || '') || 0;
        if (incMs > curMs || (incMs === curMs && inc.deleted && !cur.deleted)) {
          byId.set(inc.id, inc);
        }
      }
      const merged = [...byId.values()].sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0));
      return saveLocalNotes(merged);
    }

    let lastCalendarRaw;
    function calendarEvents() {
      let raw;
      try { raw = readStorageStrict(CAL_KEY); }
      catch { lastCalendarRaw = undefined; return []; }
      lastCalendarRaw = raw;
      if (!raw) return [];
      try { return filterValidCalendarEvents(JSON.parse(raw)); }
      catch {
        // readJsonStorage preserva la copia corrupta; acá solo se devuelve vacío en lectura.
        readJsonStorage(CAL_KEY, []);
        return [];
      }
    }
    function saveCalendarEvents(events) {
      validateCalendarEvents(events);
      const currentRaw = readStorageStrict(CAL_KEY);
      if (lastCalendarRaw !== undefined && currentRaw !== lastCalendarRaw) {
        throw new Error('El calendario cambió en otra pestaña. Recargá antes de guardar para no sobrescribirlo.');
      }
      const raw = JSON.stringify(events);
      writeStorage(CAL_KEY, raw);
      lastCalendarRaw = raw;
      ctx.renderMiniCalendar?.();
    }

    function renderCalendar() {
      const y = calCursor.getFullYear(), m = calCursor.getMonth();
      const first = new Date(y, m, 1), last = new Date(y, m + 1, 0), start = (first.getDay() + 6) % 7;
      const events = calendarEvents();
      $('#calTitle').textContent = new Intl.DateTimeFormat('es-AR', { month: 'long', year: 'numeric' }).format(first).replace(/^./, c => c.toUpperCase());
      const heads = ['L', 'M', 'M', 'J', 'V', 'S', 'D'];
      let html = heads.map(x => `<div class="dow">${x}</div>`).join('');
      for (let i = 0; i < start; i++) html += '<div class="day muted-day"></div>';
      for (let d = 1; d <= last.getDate(); d++) {
        const date = new Date(y, m, d), key = isoDate(date), dayEvents = events.filter(e => e.date === key);
        html += `<button type="button" class="day ${key === isoDate(new Date()) ? 'today ' : ''}${dayEvents.length ? 'has-event' : ''}" data-cal-date="${key}"><span class="num">${d}</span>${dayEvents.slice(0, 2).map(e => `<span class="dot">• ${escapeHtml(e.text)}</span>`).join('')}</button>`;
      }
      const total = Math.ceil((start + last.getDate()) / 7) * 7;
      for (let i = start + last.getDate(); i < total; i++) html += '<div class="day muted-day"></div>';
      $('#calGrid').innerHTML = html;
      $$('[data-cal-date]').forEach(b => { b.onclick = () => { $('#calDate').value = b.dataset.calDate; $('#calEvent').focus(); }; });
      const grouped = events.filter(e => e.date >= isoDate(new Date(y, m, 1)) && e.date <= isoDate(last)).sort((a, b) => a.date.localeCompare(b.date));
      $('#calEvents').innerHTML = grouped.length
        ? grouped.map((e, i) => `<div class="calendar-event"><span><strong>${escapeHtml(e.date)}</strong> · ${escapeHtml(e.text)}</span><button class="btn danger" data-cal-delete="${i}">Eliminar</button></div>`).join('')
        : 'Sin eventos para este mes.';
      $$('[data-cal-delete]').forEach(b => {
        b.onclick = () => {
          const target = grouped[Number(b.dataset.calDelete)];
          if (!confirm(`¿Eliminar el evento ${target.date}: ${target.text}?`)) return;
          try { saveCalendarEvents(events.filter(e => e !== target)); renderCalendar(); }
          catch (e) { toast('No se eliminó: ' + e.message); }
        };
      });
    }

    function openCalendar() {
      calCursor = new Date();
      $('#calDate').value = isoDate(calCursor);
      $('#calEvent').value = '';
      showModal('calendarModal');
      renderCalendar();
    }

    function shiftCalendarMonth(delta) {
      calCursor.setMonth(calCursor.getMonth() + delta);
      renderCalendar();
    }

    function resetCalendarToday() {
      calCursor = new Date();
      renderCalendar();
    }

    function addCalendarEvent() {
      const date = $('#calDate').value;
      const text = $('#calEvent').value.trim();
      if (!date || !text) { toast('Indicá fecha y evento.'); return; }
      const events = calendarEvents();
      events.push({ date, text });
      events.sort((a, b) => a.date.localeCompare(b.date));
      try { saveCalendarEvents(events); }
      catch (e) { return toast('No se guardó: ' + e.message); }
      $('#calEvent').value = '';
      renderCalendar();
      saveActivity(`Evento agregado: ${text}`);
      toast('Evento agregado al calendario.');
    }


    return {
      CAL_KEY, NOTES_KEY,
      localAvailabilityMessage, renderInternetToggle, setInternetMode, handleNetworkChange,
      normalizeNoteRecord, allLocalNotesWithTombstones, localNotes, saveLocalNotes,
      deleteLocalNote, mergeLocalNotes, calendarEvents, saveCalendarEvents, renderCalendar,
      openCalendar, shiftCalendarMonth, resetCalendarToday, addCalendarEvent
    };
  }

  root.NexusCalendar = Object.freeze({ createCalendarModule });
})(globalThis);
