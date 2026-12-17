/* NEXUS-X · Módulo de Agente (ActionRegistry), Calendario UI y control de modo Internet. */
(function (root) {
  'use strict';

  function createAgentCalendarModule(ctx) {
    const {
      $, $$, navigator, state, health, externalRequests,
      writeStorage, readStorageStrict, readJsonStorage, toast, showModal, saveActivity,
      setView, updateNetworkStatus
    } = ctx;

    const { escapeHtml, norm } = root.NexusSecurityIds;
    const { normalizeRecord } = root.NexusInventoryDomain;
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
      if (!silent) toast('Internet activado.');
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

    // --- AGENTE NEXUS & ACTION REGISTRY ---
    const NEXUS_CONTEXT_TTL = 5 * 60 * 1000;
    let nexusLocalContext = { entityId: '', documentPath: '', at: 0 };

    function rememberNexusLocalContext({ entityId = '', documentPath = '' } = {}) {
      nexusLocalContext = { entityId: String(entityId || ''), documentPath: String(documentPath || ''), at: Date.now() };
    }

    function rememberNexusAction(action, result) {
      if (!result?.ok) return;
      const type = action?.action;
      if (type === 'open_item' && result.data?.id) rememberNexusLocalContext({ entityId: result.data.id });
      if (type === 'open_document' && result.data?.path) rememberNexusLocalContext({ documentPath: result.data.path });
      if (type === 'search_inventory') {
        const rows = result.data?.results || [], first = rows[0], second = rows[1];
        if (first?.id && (!second || first.score >= second.score + 15)) rememberNexusLocalContext({ entityId: first.id });
      }
      if (type === 'search_documents') {
        const rows = result.data?.results || [], first = rows[0], second = rows[1];
        if (first?.path && (!second || first.score >= second.score + 15)) rememberNexusLocalContext({ documentPath: first.path });
      }
    }

    function nexusFollowupKind(question) {
      const n = norm(question).replace(/^(?:nexus(?:[- ]?x)?)[,;:\s]+/, '').replace(/[¿?¡!.,;:]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^y\s+/, '');
      if (/^(?:(?:cual|que)\s+es\s+)?(?:su|la)\s+formula(?:\s+quimica)?$/.test(n) || /^que formula tiene$/.test(n)) return 'formula';
      if (/^(?:(?:donde\s+(?:esta|se encuentra|lo guardamos|la guardamos))|(?:en que (?:armario|ubicacion) (?:esta|se encuentra))|(?:su|la) ubicacion)$/.test(n)) return 'location';
      if (/^(?:(?:y\s+)?(?:como\s+se\s+llama|cual\s+es\s+su\s+nombre)|(?:su|el) nombre)$/.test(n)) return 'name';
      return '';
    }

    function answerNexusFollowup(kind) {
      const c = nexusLocalContext;
      if (!c.entityId || Date.now() - c.at >= NEXUS_CONTEXT_TTL || Date.now() - c.at < 0) return '¿De qué sustancia estás hablando? Decime su nombre para buscarla en el inventario.';
      const r = state.inventory.find(x => x.id === c.entityId);
      if (!r) return 'Ya no encuentro ese registro en el inventario. Indicame la sustancia nuevamente.';
      if (kind === 'formula') return r.formula ? 'La fórmula registrada de ' + r.name + ' es ' + r.formula + '.' : 'El registro de ' + r.name + ' no tiene una fórmula cargada.';
      if (kind === 'location') return r.location ? 'La ubicación registrada de ' + r.name + ' es ' + r.location + '.' : 'El registro de ' + r.name + ' no tiene ubicación cargada.';
      if (kind === 'name') return 'El registro es ' + r.name + ', código ' + r.id + '.';
      return 'No tengo información suficiente para continuar.';
    }

    function localEvidenceLookup(question) {
      const normalized = norm(question).replace(/^(?:nexus(?:[- ]?x)?)[,:\s]+/, '').trim();
      if (!/^(?:que|cual|para que|como|explica|explicame|decime|dime|informacion|donde|tenemos|hay)\b/.test(normalized)) return null;
      const k = globalThis.NexusKnowledge;
      if (!k?.find) return null;
      const result = k.find(normalized, { inventory: state.inventory, documents: state.docs });
      return result?.supported ? result : null;
    }

    function nexusHelpQuestion(question) {
      return /\b(?:que (?:podes|puedes|sabes) hacer|que funciones (?:tenes|tienes)|que capacidades (?:tenes|tienes)|que puedo pedirte|mostrame tus (?:funciones|capacidades))\b/.test(norm(question));
    }

    function localEvidenceAnswer(question) {
      const result = localEvidenceLookup(question);
      if (!result) return '';
      if (result.type === 'document') {
        rememberNexusLocalContext({ documentPath: result.source });
        return 'En el documento local «' + result.title + '» encontré este fragmento: «' + result.excerpt + '». Es una cita de evidencia, no una conclusión independiente.';
      }
      const r = result.record;
      rememberNexusLocalContext({ entityId: r.id });
      return 'En el inventario local encontré ' + r.name + ', código ' + r.id + (r.formula ? ', fórmula ' + r.formula : '') + (r.location ? ', ubicación registrada: ' + r.location : '') + '. Es un dato del registro, no una explicación científica verificada.';
    }

    function localAssistantResponse(q) {
      const n = norm(q);
      if (nexusHelpQuestion(q)) return 'Puedo abrir el inventario, buscar sustancias y su ubicación, consultar documentos, agendar recordatorios, abrir Lens y escanear códigos QR. Mi voz funciona localmente sin Internet. Lens propone hipótesis visuales, pero no confirma sustancias por su apariencia.';
      if (/\b(?:muchas gracias|gracias)\b/.test(n)) return 'De nada. Estoy listo para ayudarte en el laboratorio.';
      if (/\b(hola|buenas|hey|hola nexus)\b/.test(n)) return 'Hola. Soy NEXUS-X. Puedo buscar en el inventario, abrir módulos, analizar documentos y consultar OpenRouter cuando está conectado.';
      if (/quien eres|que eres|como te llamas/.test(n)) return 'Soy NEXUS-X, el asistente local del laboratorio.';
      if (/cuantos registros|cantidad de registros|cuantas sustancias|cuantos materiales/.test(n)) return `El inventario cargado contiene ${state.inventory.length} registros.`;
      if (/estado|diagnostico|integridad/.test(n)) {
        const x = ctx.runIntegrity();
        return `Integridad local: ${x.ok ? 'correcta' : 'requiere revisión'}. Registros: ${x.recordCount}. IDs únicos: ${x.uniqueIds}.`;
      }
      return localEvidenceAnswer(q) || 'No encontré evidencia local suficiente para responder con certeza. Puedo buscar inventario, documentos y ejecutar órdenes; con Internet y OpenRouter conectado, puedo ampliar las respuestas.';
    }

    function emergencyLabResponse(q) {
      const n = norm(q);
      if (!/\b(acido|corrosivo|reactivo|quimico|sustancia)\b/.test(n) || !/\b(?:derram\w*|salpic\w*|cay\w*|caig\w*|toc\w*|contacto|piel|mano|ojos?|quemadur\w*)\b/.test(n)) return '';
      return 'Si una sustancia química te salpicó la piel, alejate de la fuente, quitá con cuidado la ropa contaminada y enjuagá la zona con abundante agua corriente al menos 20 minutos. Buscá asistencia médica urgente y consultá la ficha de seguridad del producto. No uses neutralizantes ni cremas. Si afectó los ojos, lavalos inmediatamente con agua abundante y buscá atención urgente. Algunas sustancias, como el ácido fluorhídrico, requieren tratamiento especializado inmediato.';
    }

    async function showInventoryQuery(query, { openFirst = false, speak = false } = {}) {
      const q = String(query || '').trim();
      if (!q) return { ok: false, error: 'Consulta vacía', data: { results: [] } };
      setView('inventory');
      const input = $('#inventorySearch');
      if (input) { input.value = q; $('#locationFilter').value = ''; $('#statusFilter').value = ''; ctx.renderInventory(); input.focus(); }
      const hits = ctx.searchLocal(q);
      if (openFirst && hits[0]) {
        ctx.openItem(hits[0].r.id);
        if (speak) ctx.speakText(`Abrí ${hits[0].r.name}.`);
        return { ok: true, data: { results: hits.slice(0, 8).map(x => ({ id: x.r.id, name: x.r.name, formula: x.r.formula, physicalState: x.r.physicalState, location: x.r.location, score: x.score })) } };
      }
      if (speak) ctx.speakText(hits.length ? `Encontré ${hits.length} coincidencias en el inventario.` : 'No encontré coincidencias en el inventario.');
      return { ok: true, data: { count: hits.length, results: hits.slice(0, 12).map(x => ({ id: x.r.id, name: x.r.name, formula: x.r.formula, physicalState: x.r.physicalState, location: x.r.location, notes: x.r.notes, score: x.score })) } };
    }

    async function searchAndOpenDocument(query, { openFirst = false, speak = false } = {}) {
      const q = String(query || '').trim();
      if (!q) return { ok: false, error: 'Consulta vacía', data: { results: [] } };
      const hits = ctx.documentSearch(q);
      setView('documents');
      ctx.renderDocuments();
      const list = $('#documentList');
      list.innerHTML = hits.length ? `<div class="notice">${hits.length} documentos relacionados con ${escapeHtml(q)}.</div>` + hits.map(h => ctx.documentSummary(h.d)).join('') : '<div class="notice">No hay documentos relacionados con ' + escapeHtml(q) + '.</div>';
      $$('[data-open-doc]').forEach(b => { b.onclick = () => ctx.openDocumentViewer(b.dataset.openDoc); });
      if (openFirst && hits[0]) {
        await ctx.openDocumentViewer(hits[0].d.path);
        if (speak) ctx.speakText(`Abrí ${hits[0].d.name}.`);
        return { ok: true, data: { results: hits.slice(0, 8).map(h => ({ name: h.d.name, path: h.d.path, score: h.score, excerpt: h.chunk.slice(0, 800) })) } };
      }
      if (speak) ctx.speakText(hits.length ? `Encontré ${hits.length} documentos relacionados.` : 'No encontré ese archivo en los documentos indexados.');
      return { ok: true, data: { count: hits.length, results: hits.slice(0, 10).map(h => ({ name: h.d.name, path: h.d.path, score: h.score, excerpt: h.chunk.slice(0, 1200) })) } };
    }

    function normalizeVoiceCommand(text) {
      return String(text ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[¿?¡!.,;:]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^(?:(?:eh+|emm+|bueno|este|a\s+ver|che|oye|ey|hola|por favor|porfa|porfavor)\s+)+/, '')
        .replace(/^(?:nexus(?:[- ]?x)?|nexo|nexos)\s+/, '')
        .replace(/^(?:(?:eh+|emm+|bueno|che|oye|ey|por favor|porfa|porfavor|quiero que|necesito que|me podes|podes|me podrias|podrias)\s+)+/, '')
        .trim();
    }

    function stripWakePreservingText(raw) {
      return String(raw ?? '')
        .trim()
        .replace(/^(?:(?:eh+|emm+|bueno|este|a\s+ver|che|oye|ey|hola|por\s+favor|porfa)[,:\s]+)*(?:nexus(?:[- ]?x)?|nexo|nexos)[,:\s]*/i, '')
        .replace(/^(?:(?:eh+|emm+|bueno|che|oye|ey|por\s+favor|porfa)[,:\s]+)+/i, '')
        .replace(/^[¿¡]+/, '')
        .replace(/[.!?]+$/, '')
        .trim();
    }

    /* Orden de prioridad de intenciones de voz en NEXUS-X:
     * 1) Acciones contextuales de cámara (Lens/QR), navegación directa e investigación documental.
     * 2) Notas y recordatorios con disparadores explícitos (recuérdame, recordame, haceme acordar,
     *    anotá, guardá nota, guardá que) — evita capturar movimientos físicos ("guardá el ácido en el armario").
     * 3) Calendario natural con fecha explícita.
     * 4) Lenguaje natural v4 (sensores y focos ESP32 BLE) y negaciones.
     * 5) Herramientas del sistema: Drive, modo Internet (solo si menciona internet/web/red/conexión), exportaciones.
     * 6) Fallback conversacional hacia NEXUS IA (OpenRouter o motor local). */
    function parseVoiceReminderOrNote(raw) {
      const cleaned = stripWakePreservingText(raw);
      if (!cleaned) return null;
      // Solo disparadores explícitos de nota/recordatorio; "guardá <objeto> en <lugar>" NO crea nota.
      const m = cleaned.match(/^(?:recu[eé]rdame|recordame|record[aá]me|haceme\s+acordar(?:\s+(?:de|que))?|hazme\s+acordar(?:\s+(?:de|que))?|anotame|anot[aá]|anotar|guard[aá]\s+(?:una\s+)?nota(?:\s+(?:de|que))?|guardar\s+(?:una\s+)?nota(?:\s+(?:de|que))?|guard[aá]\s+que|guardar\s+que)\s+(.+)$/i);
      if (!m) return null;
      let body = m[1].trim().replace(/^(?:que\s+|de\s+)/i, '').trim();
      if (!body) return null;
      const date = root.NexusCalendarDomain?.resolveNaturalCalendarDate?.(body) || '';
      const timeMatch = body.match(/\ba\s+las\s+(\d{1,2}(?::\d{2})?(?:\s*(?:hs|horas|am|pm))?)\b/i);
      const time = timeMatch ? timeMatch[1].trim() : '';
      if (date) {
        const taskText = root.NexusCalendarDomain?.cleanCalendarTaskText?.(body) || body;
        return { action: 'create_calendar_event', date, text: taskText || body };
      }
      return { action: 'create_note', text: body, ...(time ? { time } : {}) };
    }

    function contextualLocalPlan(q) {
      const n = normalizeVoiceCommand(q);
      if (!n || /^(?:como|por que|que ocurre|que pasa|explica|explicame)\b/.test(n)) return null;
      const start = /^(?:inicia|iniciar|arranca|arrancar|activa|activar|enciende|encender|prende|prender|prendi|pone|poneme|pone en marcha|abri|abre|abrir|quiero iniciar|quiero activar|mostrame|muestrame)\s+(?:(?:la|el|una)\s+)?(?:camara|video|escanner|escaner)(?:\s+(?:(?:de|del|en)\s+)?(?:nexus\s+)?(lens|lente|qr|codigo qr|vision))?$/;
      const stop = /^(?:deten|detene|detener|frena|frenar|apaga|apagar|para|parar|cerrar|cerra|cierra)\s+(?:(?:la|el)\s+)?(?:camara|video|escanner|escaner)(?:\s+(?:(?:de|del|en)\s+)?(?:nexus\s+)?(lens|lente|qr|codigo qr|vision))?$/;
      const startMatch = n.match(start), stopMatch = n.match(stop);
      if (startMatch || stopMatch) {
        const rawTarget = (startMatch || stopMatch)[1] || state.view;
        if (['lens', 'lente', 'vision'].includes(rawTarget)) return { action: startMatch ? 'start_lens_camera' : 'stop_lens_camera' };
        if (rawTarget === 'qr' || rawTarget === 'codigo qr') return { action: startMatch ? 'start_camera' : 'stop_camera' };
        return { clarification: '¿Querés usar la cámara de NEXUS Lens o el escáner QR? Decime «iniciá cámara Lens» o «iniciá cámara QR».' };
      }
      const navigate = n.match(/^(?:ir|ve|volver|volve|abrir|abre|abri|abrime|llevame|lleva|poneme|pone|mostrame|muestrame|mostrar|quiero ver|necesito ver|entrar|entra|anda)\s+(?:(?:a|al|el|la|los|las)\s+)?(inventario|documentos|archivos|calendario|agenda|lens|qr|inicio|home|panel|dashboard|ajustes|configuracion|informes)$/);
      if (navigate) {
        const views = {
          inventario: 'inventory',
          documentos: 'documents',
          archivos: 'documents',
          inicio: 'dashboard',
          home: 'dashboard',
          panel: 'dashboard',
          dashboard: 'dashboard',
          ajustes: 'settings',
          configuracion: 'settings',
          informes: 'reports'
        };
        if (navigate[1] === 'lens') return { action: 'open_lens' };
        if (navigate[1] === 'qr') return { action: 'open_qr' };
        if (['calendario', 'agenda'].includes(navigate[1])) return { action: 'open_calendar' };
        return { action: 'open_view', query: views[navigate[1]] };
      }
      const investigateDocs = n.match(/^(?:investiga|investigar)\s+(?:(?:sobre|acerca de|de)\s+)?(.+)$/) ||
        n.match(/^(?:busca|buscar|buscame)\s+(?:sobre|acerca de)\s+(.+)$/);
      if (investigateDocs && investigateDocs[1]?.trim()) {
        return { action: 'search_documents', query: investigateDocs[1].trim() };
      }
      const locationMatch = n.match(/^(?:donde (?:guardamos|tenemos|esta|se encuentra)|en que lugar (?:guardamos|esta))\s+(?:el|la|los|las)?\s*(.+)$/);
      if (locationMatch && locationMatch[1]) return { action: 'search_inventory', query: locationMatch[1] };
      const search = n.match(/^(?:busca|buscar|buscame|encontrame|encontra|encontrar|mostrame)\s+(.+)$/);
      if (search && state.view === 'inventory') return { action: 'search_inventory', query: search[1] };
      if (search && state.view === 'documents') return { action: 'search_documents', query: search[1] };
      return null;
    }

    function parseLocalAssistantAction(q) {
      const raw = String(q || '').trim();
      let n = normalizeVoiceCommand(raw);
      if (!n) return null;
      const chainParts = n.split(/\s+y\s+/).map(x => x.trim()).filter(Boolean);
      if (chainParts.length > 1) {
        const plans = chainParts.map(part => parseLocalAssistantAction(part));
        if (plans.every(Boolean)) return { action: 'sequence', steps: plans };
      }
      let docMatch = n.match(/^(?:muestra|mostrame|muestrame|mostrar|busca|buscar|encontra|consulta)\s+(?:los?\s+)?(?:documentos?|archivos?|ficheros?)\s+(?:(?:sobre|de|acerca de|relacionados con)\s+)?(.+)$/);
      if (docMatch) return { action: 'search_documents', query: docMatch[1].trim() };
      docMatch = n.match(/^(?:que|cuales)\s+documentos?\s+(?:tenemos|hay)\s+(?:sobre|de)\s+(.+)$/);
      if (docMatch) return { action: 'search_documents', query: docMatch[1].trim() };
      docMatch = n.match(/^(?:investiga|investigar)\s+(?:(?:sobre|acerca de|de)\s+)?(.+)$/) ||
        n.match(/^(?:busca|buscar|buscame)\s+(?:sobre|acerca de)\s+(.+)$/);
      if (docMatch && docMatch[1]?.trim()) return { action: 'search_documents', query: docMatch[1].trim() };
      if (/^(?:(?:decime|dime|muestra|mostrame)\s+)?(?:el\s+)?estado(?:\s+del\s+sistema)?$/.test(n)) return { action: 'status' };
      const openPrefix = '(?:abrir|abre|abri|abrime|ir a|ir al|ve a|ve al|anda a|anda al|entrar a|entrar al|entra a|entra al|mostrar|mostrame|muestrame|volver a|volver al|volve a|volve al)';
      const targetPrefix = '(?:el|la|los|las|al|a|del|de)?\\s*';
      const views = { inicio: 'dashboard', home: 'dashboard', panel: 'dashboard', dashboard: 'dashboard', inventario: 'inventory', material: 'inventory', materiales: 'inventory', stock: 'inventory', investigacion: 'research', investigar: 'research', ia: 'ai', 'nexus ia': 'ai', asistente: 'ai', 'asistente ia': 'ai', qr: 'qr', 'codigo qr': 'qr', codigo: 'qr', escaner: 'qr', scanner: 'qr', camara: 'qr', documentos: 'documents', archivos: 'documents', ficheros: 'documents', informes: 'reports', reportes: 'reports', ajustes: 'settings', configuracion: 'settings' };
      for (const [label, view] of Object.entries(views)) {
        const m = n.match(new RegExp('^' + openPrefix + '\\s+' + targetPrefix + '(' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')$'));
        if (m) return view === 'qr' ? { action: 'open_qr' } : { action: 'open_view', query: view };
      }
      if (/^(?:volver|volve|anda|ir)\s+(?:(?:a|al)\s+)?inicio$/.test(n)) return { action: 'open_view', query: 'dashboard' };
      let m = n.match(/^(?:buscar|busca|encontra|encontrar|consulta|consultar|mostrame|muestrame|mostrar)\s+(?:en\s+)?(?:el\s+)?inventario\s+(?:la|el)?\s*(.+)$/);
      if (m) return { action: 'search_inventory', query: m[1].trim() };
      m = n.match(/^(?:buscar|busca|encontra|encontrar|consulta|consultar)\s+(?:la|el)?\s*formula\s+(?:de\s+)?(.+)$/);
      if (m) return { action: 'search_inventory', query: m[1].trim() };
      m = n.match(/^que\s+formula\s+(?:tiene|es)\s+(.+)$/);
      if (m) return { action: 'search_inventory', query: m[1].trim() };
      m = n.match(/^donde\s+(?:esta|se encuentra)\s+(?:el|la|los|las)?\s*(.+)$/);
      if (m) return { action: 'search_inventory', query: m[1].trim() };
      m = n.match(/^(?:abrir|abre|abri|abrime|mostrar|muestra|mostrame)\s+(?:la\s+)?(?:sustancia|material|ficha)\s+(.+)$/);
      if (m) return { action: 'open_item', query: m[1].trim() };
      m = n.match(/^(?:buscar|busca|encontra|encontrar|consulta|consultar)\s+(?:el\s+)?(?:archivo|documento|fichero)\s+(.+)$/);
      if (m) return { action: 'search_documents', query: m[1].trim() };
      m = n.match(/^(?:abrir|abre|abri|abrime|mostrar|muestra|mostrame)\s+(?:el\s+)?(?:archivo|documento|fichero)\s+(.+)$/);
      if (m) return { action: 'open_document', query: m[1].trim() };
      m = n.match(/^(?:identifica|identificar|resolver|resolve|buscar|busca)\s+(?:el\s+)?codigo\s+((?:nexus[- ]?x|nx)[- :#]*\d{1,6})$/);
      if (m) return { action: 'identify_lens_code', code: m[1].trim() };
      if (/^(?:abrir|abre|abri|abrime|mostrar|mostrame|muestra)\s+(?:el\s+)?(?:modulo\s+de\s+)?(?:nexus\s+)?(?:lens|lente|vision)$/.test(n)) return { action: 'open_lens' };
      if (/^(?:inicia|iniciar|enciende|prende|prender|activar|activa|abre|abrir)\s+(?:la\s+)?camara\s+(?:(?:de|del|en)\s+)?(?:nexus\s+)?(?:lens|lente|vision)$/.test(n)) return { action: 'start_lens_camera' };
      if (/^(?:deten|detener|detene|apagar|apaga|cerrar|cerra|cierra|parar|para)\s+(?:la\s+)?camara\s+(?:(?:de|del|en)\s+)?(?:nexus\s+)?(?:lens|lente|vision)$/.test(n)) return { action: 'stop_lens_camera' };
      if (/^(?:inicia|iniciar|empieza|enciende|prende|prender|activar|activa|abre|abrir)\s+(?:la\s+)?(?:camara|escaner|scanner)\s+(?:(?:de|del|en)\s+)?(?:codigo\s+)?qr$/.test(n)) return { action: 'start_camera' };
      if (/^(?:deten|detener|detene|apagar|apaga|cerrar|cerra|cierra|parar|para)\s+(?:la\s+)?(?:camara|escaner|scanner)\s+(?:(?:de|del|en)\s+)?(?:codigo\s+)?qr$/.test(n)) return { action: 'stop_camera' };
      if (/^(?:analiza|analizar|escanea|escanear|escane)\s+(?:lo\s+que\s+ve|la\s+camara)\s+(?:de\s+)?(?:nexus\s+)?(?:lens|vision)$/.test(n)) return { action: 'analyze_lens_camera' };
      if (/^(?:abrir|abre|abrime|mostrar|mostrame|muestra)\s+(?:el\s+)?(?:calendario|agenda)$/.test(n)) return { action: 'open_calendar' };
      m = n.match(/^(?:crear|crea|agrega|agregar|anade|anadir)\s+(?:un\s+)?(?:evento|recordatorio)\s+(?:el\s+)?(\d{4}-\d{2}-\d{2})\s+(?:de\s+)?(.+)$/);
      if (m) return { action: 'create_calendar_event', date: m[1], text: m[2].trim() };
      m = n.match(/^(?:confirmo\s+)?(?:elimina|eliminar|borra|borrar|quita|quitar)\s+(?:el\s+)?(?:evento|recordatorio)\s+(?:del\s+)?(\d{4}-\d{2}-\d{2})\s+(.+)\s+confirm(?:o|ar)?$/);
      if (m) return { action: 'delete_calendar_event', date: m[1], text: m[2].trim().replace(/\s+confirm(?:o|ar)?$/, ''), confirm: true };
      if (/^(?:abrir|abre|abrime)\s+(?:la\s+)?busqueda(?:\s+de\s+internet|web)?$/.test(n)) return { action: 'open_view', query: 'research' };
      if (/^(?:no|nunca|jamas|evita|evitar)\b/.test(n)) return null;
      const v4 = globalThis.NexusVoiceLanguage?.plan?.(n);
      if (v4) return v4;
      const hw = globalThis.NexusHardware?.parseCommand?.(n);
      if (hw) return hw;
      const singleLed = n.match(/^(apaga|apagar|desactiva|desactivar|corta|cortar|prende|prender|enciende|encender|encende|activa|activar)\s+(?:el|la)?\s*(?:foco|luz|led)$/);
      if (singleLed) return { action: 'set_hardware_led', id: 1, state: /^(?:prende|prender|enciende|encender|encende|activa|activar)$/.test(singleLed[1]) ? 'on' : 'off' };
      m = n.match(/^(?:buscar|busca|consulta|consultar)\s+(.+)$/);
      if (m) return { action: 'research', query: m[1].trim() };
      if (/^(?:(?:sincroniza|sincronizar|respalda|respaldar|subi|subir|sube)\s+(?:(?:los\s+)?documentos?|ahora|(?:en\s+|con\s+)?(?:google\s+)?drive)|sincronizacion\s+(?:de\s+)?(?:documentos|drive))$/.test(n)) return { action: 'sync_drive' };
      if (/^(?:sincroniza|sincronizar|actualiza|actualizar)\s+(?:el\s+)?repositorio/.test(n)) return { action: 'sync_repository' };
      if (/^(?:exporta|exportar|descarga|descargar)\s+(?:el\s+)?inventario/.test(n)) return { action: 'export_inventory' };
      if (/^(?:exporta|exportar|descarga|descargar)\s+(?:el\s+)?(?:informe|reporte)/.test(n)) return { action: 'export_report' };
      // Red/Internet: "apagar/activar" solo afecta el modo Internet si menciona explícitamente internet, web, red o conexión.
      if (/\b(?:desactiva|desactivar|apaga|apagar|desconecta|desconectar|corta|cortar)\s+(?:(?:el\s+)?modo\s+|el\s+|la\s+)?(?:internet|web|red|conexion)\b/.test(n) || /^(?:modo\s+)?(?:internet|web|red|conexion)\s+off$/.test(n)) return { action: 'toggle_web', enabled: false };
      if (/\b(?:activa|activar|enciende|encender|encende|prende|prender|habilita|habilitar|conecta|conectar)\s+(?:(?:el\s+)?modo\s+|el\s+|la\s+)?(?:internet|web|red|conexion)\b/.test(n) || /^(?:modo\s+)?(?:internet|web|red|conexion)\s+on$/.test(n)) return { action: 'toggle_web', enabled: true };
      if (/^(?:estado|diagnostico|integridad)$/.test(n)) return { action: 'status' };
      if (/^(?:inicia|iniciar|empieza|enciende|prende|abrir|abre)\s+(?:la\s+)?(?:camara|scanner|escaner)$/.test(n)) return { action: 'start_camera' };
      if (/^(?:deten|detene|detener|apaga|apagar|cerrar|cerra|cierra|para|parar)\s+(?:la\s+)?(?:camara|scanner|escaner)$/.test(n)) return { action: 'stop_camera' };
      if (/^(?:analiza|analizar|escanea|escanear|mira|mirar)\s+(?:lo\s+que\s+ves|la\s+camara|lo\s+que\s+tiene\s+enfrente|el\s+envase|esto|lo\s+que\s+hay\s+enfrente)/.test(n)) return { action: 'analyze_camera' };
      if (/^(?:activa|activar|enciende|encender)\s+(?:la\s+)?(?:escucha|vigilancia|voz)$/.test(n)) return { action: 'start_voice' };
      if (/^(?:deten|detener|apaga|apagar|silencia|silenciar)\s+(?:la\s+)?(?:escucha|vigilancia|voz)$/.test(n)) return { action: 'stop_voice' };
      if (/^(?:limpia|limpiar|reinicia|reiniciar)\s+(?:la\s+)?conversacion$/.test(n)) return { action: 'clear_chat' };
      m = n.match(/^(?:elimina|eliminar|borra|borrar|quita|quitar)\s+(?:del\s+)?inventario\s+(.+)\s+(?:confirmo|confirmar)$|^(?:confirmo|confirmar)\s+(?:eliminar|borrar|quitar)\s+(.+)$/);
      if (m) return { action: 'delete_inventory_item', query: (m[1] || m[2]).trim(), confirm: true };
      m = n.match(/^(?:actualiza|actualizar|modifica|modificar)\s+(.+?)\s+formula\s+(.+)$/);
      if (m) return { action: 'update_inventory_item', query: m[1].trim(), formula: raw.match(/(?:formula|fórmula)\s+(.+)$/i)?.[1]?.trim() || m[2].trim() };
      return null;
    }

    function fastAgentPlan(q) {
      const raw = String(q || '').trim();
      if (!raw) return null;
      const contextual = contextualLocalPlan(raw);
      if (contextual) return contextual;
      const reminderNote = parseVoiceReminderOrNote(raw);
      if (reminderNote) return reminderNote;
      const calendarDraft = parseNaturalCalendarDraft(raw);
      if (calendarDraft?.date && calendarDraft.text) return { action: 'create_calendar_event', date: calendarDraft.date, text: calendarDraft.text };
      const sequenceRaw = raw.replace(/^(?:nexus(?:[- ]?x)?|nexo|nexos)[,;:\s]+/i, '');
      const parts = sequenceRaw.split(/\s+(?:y|luego|despues|después|tambien|también)\s+|[,;]\s*(?=(?:busca|buscar|buscá|abrir|abrí|abre|abrime|mostrame|inicia|iniciá|prende|prendé|detene|detené|agendá|recordame|recuérdame)(?:\s|$))/i).map(x => x.trim()).filter(Boolean);
      if (parts.length > 1) {
        const steps = parts.map(parseLocalAssistantAction);
        if (steps.every(Boolean) && steps.length <= 8) {
          const seq = steps.map((step, i) => {
            if (i > 0 && step.action === 'research' && steps[i - 1]?.action === 'open_view' && steps[i - 1]?.query === 'inventory') return { action: 'search_inventory', query: step.query };
            if (i > 0 && ['start_camera', 'stop_camera', 'analyze_camera'].includes(step.action) && (steps[i - 1]?.action === 'open_lens' || steps[i - 1]?.action === 'start_lens_camera')) {
              return { action: ({ start_camera: 'start_lens_camera', stop_camera: 'stop_lens_camera', analyze_camera: 'analyze_lens_camera' })[step.action] };
            }
            return step;
          });
          return { action: 'sequence', steps: seq };
        }
      }
      const a = parseLocalAssistantAction(raw);
      if (a?.action === 'research' && a.query && ctx.searchLocal(a.query).length) return { action: 'search_inventory', query: a.query };
      if (a) return a;
      let n = norm(raw).replace(/[¿?¡!.,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
      n = n.replace(/^(por favor|porfa|porfavor)\s+/, '').replace(/^(nexus(?:[- ]?x)?)[,;:\s]+/, '').trim();
      let m = n.match(/^(?:que|qué)\s+(?:tenemos|hay|poseemos)\s+(?:de|sobre)\s+(.+)$/);
      if (m) return { action: 'search_inventory', query: m[1].trim() };
      m = n.match(/^(?:cual|cuál)\s+(?:es\s+)?(?:la\s+)?(?:formula|fórmula)\s+(?:de|del)\s+(.+)$/);
      if (m) return { action: 'search_inventory', query: m[1].trim() };
      m = n.match(/^(?:donde|dónde)\s+(?:esta|está|se encuentra)\s+(?:el|la|los|las)?\s*(.+)$/);
      if (m) return { action: 'search_inventory', query: m[1].trim() };
      m = n.match(/^(?:que|qué)\s+document(?:o|os)\s+(?:tiene|habla|menciona)\s+(?:sobre\s+)?(.+)$/);
      if (m) return { action: 'search_documents', query: m[1].trim() };
      return null;
    }

    function fastAgentAnswer(action, result) {
      if (!result) return 'No se recibió un resultado de la operación.';
      if (!result.ok) return result.error || 'No pude completar la orden.';
      if (['status', 'diagnostics'].includes(action.action)) return `El sistema está ${result.data.integrity.ok ? 'correcto' : 'para revisar'}. Hay ${result.data.integrity.recordCount} registros y ${state.docs.length} documentos locales.`;
      if (action.action === 'search_inventory') {
        const rows = result.data?.results || [];
        if (!rows.length) return 'No encontré coincidencias en el inventario local.';
        const top = rows[0];
        let a = `Encontré ${rows.length} coincidencia${rows.length === 1 ? '' : 's'}. La mejor es ${top.name}`;
        if (top.formula) a += `, fórmula ${top.formula}`;
        if (top.location) a += `, ubicada en ${top.location}`;
        return a + '.';
      }
      if (action.action === 'search_documents') {
        const rows = result.data?.results || [];
        if (!rows.length) return 'No encontré documentos relacionados en el índice local.';
        return `Encontré ${rows.length} documento${rows.length === 1 ? '' : 's'} relacionado${rows.length === 1 ? '' : 's'}. ${rows.slice(0, 3).map(r => r.name).join(', ')}.`;
      }
      if (action.action === 'open_item') return result.data?.name ? `Listo. Abrí la ficha de ${result.data.name}.` : 'Listo. Abrí la ficha solicitada.';
      if (action.action === 'open_document') return result.data?.name ? `Listo. Abrí ${result.data.name}.` : 'Listo. Abrí el documento solicitado.';
      if (action.action === 'open_calendar') return 'Abrí tu calendario.';
      if (action.action === 'create_calendar_event') { const row = result.result || action; return `Listo. Agendé ${row.text} para ${calendarDateLabel(row.date)}.`; }
      if (action.action === 'create_note') { const row = result.result || action; return `Anotado: ${row.text}${row.time ? ' (' + row.time + ')' : ''}.`; }
      if (action.action === 'delete_calendar_event') return 'Listo. Eliminé el evento del calendario.';
      if (action.action === 'research') return 'Listo. Inicié la investigación local.';
      if (action.action === 'open_qr') return 'Abrí el escáner QR.';
      if (action.action === 'open_lens') return 'NEXUS Lens está listo.';
      if (action.action === 'start_camera') return result.ok ? 'Cámara QR iniciada.' : 'No pude iniciar la cámara QR.';
      if (action.action === 'stop_camera') return 'Cámara QR detenida.';
      if (action.action === 'start_lens_camera') return result.ok ? 'Cámara NEXUS Lens iniciada.' : 'No pude iniciar la cámara NEXUS Lens.';
      if (action.action === 'stop_lens_camera') return 'Cámara NEXUS Lens detenida.';
      if (action.action === 'open_view') {
        const names = { dashboard: 'inicio', inventory: 'inventario', research: 'investigación', ai: 'NEXUS IA', documents: 'documentos', reports: 'informes', settings: 'ajustes' };
        return `Listo. Abrí ${names[action.view || action.query] || 'el módulo solicitado'}.`;
      }
      if (action.action === 'read_hardware_sensor') {
        const d = result.data;
        if (!d) return 'La ESP32 no devolvió una lectura.';
        const labels = { temperature: 'temperatura', pressure: 'presión atmosférica', humidity: 'humedad relativa' };
        const value = String(d.value).replace('.', ',');
        return `La ${labels[d.metric] || 'medición'} medida por la ESP32 es ${value} ${d.unit}.`;
      }
      if (action.action === 'set_hardware_led') {
        const d = result.data;
        return d ? `Foco ${d.id} ${d.on ? 'encendido' : 'apagado'} y confirmado por la ESP32.` : 'La ESP32 no confirmó el cambio del foco.';
      }
      if (action.action === 'sync_drive') {
        const d = result.data || {};
        return `Sincronización con Google Drive completada: ${d.pushed || 0} subido(s), ${d.pulled || 0} recibido(s).`;
      }
      if (action.action === 'toggle_web') {
        const unchanged = Boolean(result.data?.unchanged);
        const enabled = Boolean(result.result);
        return unchanged
          ? (enabled ? 'Internet ya está activado.' : 'Internet ya está desactivado.')
          : (enabled ? 'Internet activado.' : 'Internet desactivado.');
      }
      if (action.action === 'sequence') return result.ok ? 'Listo. Ejecuté toda la secuencia.' : 'No pude completar toda la secuencia.';
      return result.ok ? 'Listo.' : 'No pude completar la orden.';
    }

    const NEXUS_AGENT_ACTIONS = new Set(['open_view', 'search_inventory', 'open_item', 'search_documents', 'open_document', 'research', 'open_qr', 'start_camera', 'stop_camera', 'analyze_camera', 'open_lens', 'start_lens_camera', 'stop_lens_camera', 'analyze_lens_camera', 'identify_lens_code', 'get_lens_context', 'open_calendar', 'create_calendar_event', 'delete_calendar_event', 'create_note', 'generate_experiment', 'sync_repository', 'sync_drive', 'export_inventory', 'export_report', 'toggle_web', 'status', 'diagnostics', 'clear_chat', 'start_voice', 'stop_voice', 'web_search', 'get_inventory', 'create_inventory_item', 'update_inventory_item', 'delete_inventory_item', 'get_documents', 'get_activity', 'get_state', 'read_hardware_sensor', 'set_hardware_led', 'sequence']);
    const NEXUS_AGENT_TOOL_DEFS = [
      { name: 'open_view', description: 'Abrir cualquier módulo de NEXUS-X.', parameters: { type: 'object', properties: { view: { type: 'string', enum: ['dashboard', 'inventory', 'research', 'experiments', 'ai', 'qr', 'lens', 'documents', 'reports', 'settings'] } }, required: ['view'] } },
      { name: 'search_inventory', description: 'Buscar sustancias, materiales, fórmulas, IDs o ubicaciones en el inventario local.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'open_item', description: 'Buscar y abrir una ficha del inventario.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'search_documents', description: 'Buscar en documentos indexados.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'open_document', description: 'Buscar y abrir un documento indexado.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'research', description: 'Ejecutar una investigación local-first.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'open_qr', description: 'Abrir QR/cámara.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'start_camera', description: 'Abrir QR e iniciar cámara.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'stop_camera', description: 'Detener cámara.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'analyze_camera', description: 'Capturar una imagen y analizarla mediante NEXUS LENS.', parameters: { type: 'object', properties: { expand: { type: 'boolean' } }, required: [] } },
      { name: 'open_lens', description: 'Abrir NEXUS LENS.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
      { name: 'start_lens_camera', description: 'Solicitar permiso e iniciar la cámara de NEXUS LENS.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
      { name: 'stop_lens_camera', description: 'Detener la cámara de NEXUS LENS.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
      { name: 'analyze_lens_camera', description: 'Capturar una imagen y resolverla local-first; expand permite ampliar un resultado exacto bajo petición.', parameters: { type: 'object', properties: { expand: { type: 'boolean' } }, required: [] } },
      { name: 'identify_lens_code', description: 'Resolver un código NEXUS contra IndexedDB, inventario, catálogo y documentos locales.', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } },
      { name: 'get_lens_context', description: 'Consultar el último contexto normalizado generado por NEXUS LENS.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
      { name: 'open_calendar', description: 'Abrir calendario.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'create_calendar_event', description: 'Crear evento local.', parameters: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' }, text: { type: 'string' } }, required: ['date', 'text'] } },
      { name: 'create_note', description: 'Guardar recordatorio o nota pendiente en almacenamiento local.', parameters: { type: 'object', properties: { text: { type: 'string' }, time: { type: 'string' } }, required: ['text'] } },
      { name: 'generate_experiment', description: 'Generar propuesta de experimento cruzando el tema con el inventario real.', parameters: { type: 'object', properties: { topic: { type: 'string' }, level: { type: 'string' }, duration: { type: 'string' } }, required: ['topic'] } },
      { name: 'delete_calendar_event', description: 'Eliminar evento local por fecha y texto. Requiere confirm:true solo después de una confirmación explícita del usuario.', parameters: { type: 'object', properties: { date: { type: 'string' }, text: { type: 'string' }, confirm: { type: 'boolean' } }, required: ['date', 'text'] } },
      { name: 'sync_repository', description: 'Buscar actualizaciones del catálogo publicado de la app.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'sync_drive', description: 'Sincronizar con Google Drive (documentos indexados y notas locales en appDataFolder privado).', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'export_inventory', description: 'Exportar inventario CSV.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'export_report', description: 'Exportar informe.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'toggle_web', description: 'Activar o desactivar Internet/búsqueda web.', parameters: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'] } },
      { name: 'web_search', description: 'Buscar información externa actual cuando sea necesario o solicitado.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'get_inventory', description: 'Consultar inventario local.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: [] } },
      { name: 'create_inventory_item', description: 'Crear un registro de inventario con los datos proporcionados.', parameters: { type: 'object', properties: { name: { type: 'string' }, formula: { type: 'string' }, physicalState: { type: 'string' }, presentation: { type: 'string' }, originalPackage: { type: 'string' }, expiry: { type: 'string' }, location: { type: 'string' }, notes: { type: 'string' }, originalNumber: { type: 'string' } }, required: ['name'] } },
      { name: 'update_inventory_item', description: 'Actualizar campos de una ficha existente por ID o nombre.', parameters: { type: 'object', properties: { query: { type: 'string' }, name: { type: 'string' }, formula: { type: 'string' }, physicalState: { type: 'string' }, presentation: { type: 'string' }, originalPackage: { type: 'string' }, expiry: { type: 'string' }, location: { type: 'string' }, notes: { type: 'string' }, originalNumber: { type: 'string' } }, required: ['query'] } },
      { name: 'delete_inventory_item', description: 'Eliminar una ficha existente. Requiere confirm:true solo después de una confirmación explícita del usuario.', parameters: { type: 'object', properties: { query: { type: 'string' }, confirm: { type: 'boolean' } }, required: ['query'] } },
      { name: 'get_documents', description: 'Consultar documentos indexados.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: [] } },
      { name: 'get_activity', description: 'Consultar actividad reciente.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'get_state', description: 'Consultar estado actual.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'status', description: 'Ejecutar diagnóstico de integridad.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'diagnostics', description: 'Mostrar diagnóstico detallado.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'clear_chat', description: 'Limpiar conversación.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'start_voice', description: 'Activar vigilancia global de voz.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'stop_voice', description: 'Detener vigilancia global de voz.', parameters: { type: 'object', properties: {}, required: [] } },
      { name: 'read_hardware_sensor', description: 'Leer temperatura, presión o humedad desde la ESP32 por Bluetooth local.', parameters: { type: 'object', properties: { metric: { type: 'string', enum: ['temperature', 'pressure', 'humidity'] } }, required: ['metric'] } },
      { name: 'set_hardware_led', description: 'Encender o apagar el foco 1 o foco 2 de la ESP32 por Bluetooth local.', parameters: { type: 'object', properties: { id: { type: 'number', enum: [1, 2] }, state: { type: 'string', enum: ['on', 'off'] } }, required: ['id', 'state'] } }
    ];

    const ACTION_PERMISSIONS = {
      write: new Set(['create_inventory_item', 'update_inventory_item', 'delete_inventory_item', 'create_calendar_event', 'delete_calendar_event', 'create_note']),
      destructive: new Set(['delete_inventory_item', 'delete_calendar_event']),
      hardware: new Set(['start_camera', 'start_lens_camera', 'start_voice', 'read_hardware_sensor', 'set_hardware_led']),
      external: new Set(['web_search', 'sync_repository', 'sync_drive']),
      conditionalExternal: new Set(['analyze_camera', 'analyze_lens_camera'])
    };

    const ActionRegistry = new Map(NEXUS_AGENT_TOOL_DEFS.map(def => [def.name, Object.freeze({
      id: def.name,
      description: def.description,
      parameters: def.parameters,
      permissions: ACTION_PERMISSIONS.write.has(def.name) ? ['local:write']
        : ACTION_PERMISSIONS.hardware.has(def.name) ? ['device:permission']
        : ACTION_PERMISSIONS.external.has(def.name) ? ['network']
        : ACTION_PERMISSIONS.conditionalExternal.has(def.name) ? ['local:read', 'network:conditional']
        : ['local:read'],
      response: '{ok, action, duration, data?, result?, error?}',
      errors: ['INVALID_PARAMETERS', 'UNKNOWN_ACTION', 'NOT_AUTHORIZED', 'CONFIRMATION_REQUIRED', 'OPERATION_FAILED'],
      execute: (action, options) => executeRegisteredAction(action, options)
    })]));
    ActionRegistry.set('sequence', Object.freeze({
      id: 'sequence',
      description: 'Ejecutar hasta ocho acciones validadas, en orden.',
      parameters: { type: 'object', required: ['steps'] },
      permissions: ['local:read'],
      response: '{ok, results}',
      errors: ['INVALID_PARAMETERS', 'OPERATION_FAILED'],
      execute: (action, options) => executeRegisteredAction(action, options)
    }));

    function validateAction(action, depth = 0) {
      if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error('Acción inválida');
      if (depth > 3) throw new Error('Secuencia demasiado anidada');
      if (typeof action.action !== 'string' || !ActionRegistry.has(action.action)) throw new Error('Acción no disponible');
      if (Object.keys(action).some(k => ['__proto__', 'constructor', 'prototype'].includes(k))) throw new Error('Parámetros no permitidos');
      if (action.action === 'sequence') {
        if (!Array.isArray(action.steps) || action.steps.length < 1 || action.steps.length > 8) throw new Error('La secuencia debe contener entre 1 y 8 acciones');
        if (Object.keys(action).some(k => !['action', 'steps'].includes(k))) throw new Error('Parámetro de secuencia no admitido');
        action.steps.forEach(x => validateAction(x, depth + 1));
        return action;
      }
      const entry = ActionRegistry.get(action.action);
      const schema = entry.parameters;
      const params = { ...action };
      if (params.action === 'open_view' && params.view === undefined) { params.view = params.query; delete params.query; }
      if (params.target !== undefined && params.query === undefined) { params.query = params.target; delete params.target; }
      for (const key of schema.required || []) if (params[key] === undefined) throw new Error('Falta el parámetro ' + key);
      for (const [key, value] of Object.entries(params)) {
        if (key === 'action') continue;
        const rule = schema.properties?.[key];
        if (!rule) throw new Error('Parámetro no admitido: ' + key);
        if (typeof value !== rule.type) throw new Error('Tipo inválido para ' + key);
        if (rule.type === 'string' && ((!value.trim() && (schema.required || []).includes(key)) || value.length > 10000)) throw new Error('Valor inválido para ' + key);
        if (rule.enum && !rule.enum.includes(value)) throw new Error('Valor no disponible para ' + key);
      }
      if (params.date && !isValidCalendarDate(params.date)) throw new Error('Fecha de calendario inválida');
      return params;
    }

    function resolveUniqueInventoryHit(query) {
      const q = String(query || '').trim();
      if (!q) return { ok: false, error: 'Consulta vacía' };
      const hits = ctx.searchLocal(q);
      if (!hits.length) return { ok: false, error: 'No encontré el registro solicitado', hits };
      const nq = norm(q);
      const exact = hits.filter(x => norm(x.r.id) === nq || norm(x.r.name) === nq);
      if (exact.length === 1) return { ok: true, record: exact[0].r, hits };
      if (exact.length > 1) return { ok: false, error: 'La consulta coincide con más de un registro', hits };
      const top = hits[0], second = hits[1];
      const clear = top.score >= 45 && (!second || top.score > second.score);
      return clear ? { ok: true, record: top.r, hits } : { ok: false, error: 'La coincidencia no es suficientemente precisa', hits };
    }

    function resolveUniqueDocumentHit(query) {
      const q = String(query || '').trim();
      if (!q) return { ok: false, error: 'Consulta vacía' };
      const hits = ctx.documentSearch(q);
      if (!hits.length) return { ok: false, error: 'No encontré el documento solicitado', hits };
      const nq = norm(q);
      const exact = hits.filter(x => norm(x.d.name) === nq || norm(x.d.path) === nq);
      if (exact.length === 1) return { ok: true, doc: exact[0].d, hits };
      if (exact.length > 1) return { ok: false, error: 'La consulta coincide con más de un documento', hits };
      return hits.length === 1 ? { ok: true, doc: hits[0].d, hits } : { ok: false, error: 'La coincidencia documental no es suficientemente precisa', hits };
    }

    function agentActionResult(action, result, startedAt) {
      const base = { ok: Boolean(result?.ok), action: norm(action?.action || ''), duration: Math.max(0, Math.round(performance.now() - startedAt)) };
      if (result?.result !== undefined) base.result = result.result;
      if (result?.data !== undefined) base.data = result.data;
      if (result?.results !== undefined) base.results = result.results;
      if (result?.error) base.error = String(result.error);
      state.agentAudit = Array.isArray(state.agentAudit) ? state.agentAudit : [];
      state.agentAudit.unshift({ at: new Date().toISOString(), action: base.action, ok: base.ok, duration: base.duration, error: base.error || null });
      state.agentAudit = state.agentAudit.slice(0, 40);
      return base;
    }

    function nexusAgentToolResult(action) {
      const a = action?.action || '';
      if (a === 'get_inventory') {
        const q = String(action.query || '').trim();
        const hits = q ? ctx.searchLocal(q).slice(0, 15) : state.inventory.slice(0, 20).map(r => ({ r, score: 0 }));
        return { count: state.inventory.length, results: hits.map(x => ({ id: x.r.id, name: x.r.name, formula: x.r.formula, physicalState: x.r.physicalState, location: x.r.location, notes: x.r.notes })) };
      }
      if (a === 'get_documents') {
        const q = String(action.query || '').trim();
        return q
          ? { results: ctx.documentSearch(q).slice(0, 10).map(h => ({ name: h.d.name, path: h.d.path, score: h.score, excerpt: h.chunk.slice(0, 1200) })) }
          : { count: state.docs.length, documents: state.docs.slice(0, 30).map(d => ({ name: d.name, type: d.type, path: d.path, chunks: d.chunks?.length || 0 })) };
      }
      if (a === 'get_lens_context') return state.lensLastContext;
      if (a === 'get_activity') return state.activity;
      if (a === 'get_state') return { view: state.view, inventory: state.inventory.length, documents: state.docs.length, camera: Boolean(state.stream || state.lensStream), lens: state.lensLastContext?.status || 'idle', voice: Boolean(ctx.isVoiceMonitoring?.()), web: state.web, online: navigator.onLine, audit: state.agentAudit.slice(0, 10) };
      if (a === 'status' || a === 'diagnostics') return { integrity: ctx.runIntegrity(), state: nexusAgentToolResult({ action: 'get_state' }), openrouter: Boolean(ctx.isOpenRouterConnected?.()) };
      return null;
    }

    async function executeAssistantAction(action, { speak = true, origin = 'local' } = {}) {
      const startedAt = performance.now();
      try {
        if (!['local', 'ui', 'voice'].includes(origin)) throw new Error('Los servicios externos no tienen permiso para ejecutar acciones locales.');
        const checked = validateAction(action);
        if (ACTION_PERMISSIONS.destructive.has(checked.action)) {
          if (checked.confirm !== true) throw new Error('Se necesita una orden explícita y confirmación antes de eliminar.');
          const hit = checked.action === 'delete_inventory_item' ? resolveUniqueInventoryHit(checked.query) : null;
          if (hit && !hit.ok) throw new Error(hit.error);
          const target = hit ? `${hit.record.id} · ${hit.record.name}` : `${checked.date} · ${checked.text}`;
          if (!confirm('¿Confirmás eliminar ' + target + '?')) throw new Error('Eliminación cancelada; los datos se conservaron.');
        }
        return await ActionRegistry.get(checked.action).execute(checked, { speak });
      } catch (e) {
        return agentActionResult(action, { ok: false, error: e.message || 'No se pudo completar la acción' }, startedAt);
      }
    }

    async function executeRegisteredAction(action, { speak = true } = {}) {
      const startedAt = performance.now();
      if (!action || typeof action !== 'object') return agentActionResult({ action: '' }, { ok: false, error: 'Acción inválida' }, startedAt);
      const type = norm(action.action || '');
      if (type === 'sequence') {
        const steps = Array.isArray(action.steps) ? action.steps : [];
        if (!steps.length) return agentActionResult(action, { ok: false, error: 'Secuencia vacía' }, startedAt);
        const results = [];
        for (const step of steps) {
          const stepType = norm(step?.action || '');
          if (!NEXUS_AGENT_ACTIONS.has(stepType)) { results.push({ ok: false, action: stepType, error: `Acción no disponible: ${stepType}` }); break; }
          results.push(await executeAssistantAction(step, { speak: false }));
          if (!results.at(-1)?.ok) break;
        }
        const ok = results.length === steps.length && results.every(x => x?.ok);
        if (speak) ctx.speakText(ok ? 'Listo. Ejecuté la secuencia completa.' : 'La secuencia se detuvo porque una acción no pudo completarse.');
        return agentActionResult(action, { ok, results }, startedAt);
      }
      if (!NEXUS_AGENT_ACTIONS.has(type)) return agentActionResult(action, { ok: false, error: `Acción no disponible: ${type}` }, startedAt);
      const q = String(action.query || action.target || '').trim();
      if (['get_inventory', 'get_documents', 'get_lens_context', 'get_activity', 'get_state', 'status', 'diagnostics'].includes(type)) return agentActionResult(action, { ok: true, data: nexusAgentToolResult(action) }, startedAt);
      if (type === 'open_view') {
        const v = norm(action.view || q);
        if (!['dashboard', 'inventory', 'research', 'experiments', 'ai', 'qr', 'lens', 'documents', 'reports', 'settings'].includes(v)) return agentActionResult(action, { ok: false, error: 'Módulo desconocido' }, startedAt);
        setView(v); if (speak) ctx.speakText('Módulo abierto.'); return agentActionResult(action, { ok: true, result: v }, startedAt);
      }
      if (type === 'search_inventory') { const r = await showInventoryQuery(q, { speak: false }); if (speak) ctx.speakText(r.data?.results?.length ? `Encontré ${r.data.results.length} coincidencias en el inventario.` : 'No encontré coincidencias en el inventario.'); return agentActionResult(action, r, startedAt); }
      if (type === 'create_inventory_item') {
        const r = normalizeRecord({ id: ctx.nextId(), originalNumber: action.originalNumber || '', name: action.name || '', formula: action.formula || '', physicalState: action.physicalState || '', presentation: action.presentation || '', originalPackage: action.originalPackage || '', expiry: action.expiry || '', location: action.location || '', notes: action.notes || '' }, state.inventory.length + 1);
        if (!r.name) return agentActionResult(action, { ok: false, error: 'Falta el nombre del registro' }, startedAt);
        if (state.inventory.some(x => norm(x.name) === norm(r.name) && (!r.formula || norm(x.formula) === norm(r.formula)))) return agentActionResult(action, { ok: false, error: 'Ya existe un registro con el mismo nombre y fórmula' }, startedAt);
        if (!ctx.saveInventory([...state.inventory, r])) return agentActionResult(action, { ok: false, error: state.inventoryError }, startedAt);
        saveActivity(`Registro creado por NEXUS IA: ${r.id}`); ctx.renderAll(); if (speak) ctx.speakText(`Creé ${r.name}.`); return agentActionResult(action, { ok: true, result: r }, startedAt);
      }
      if (type === 'update_inventory_item') {
        const hit = resolveUniqueInventoryHit(q);
        if (!hit.ok) return agentActionResult(action, { ok: false, error: hit.error }, startedAt);
        const r = { ...hit.record };
        for (const f of ['name', 'formula', 'physicalState', 'presentation', 'originalPackage', 'expiry', 'location', 'notes', 'originalNumber']) if (action[f] !== undefined) r[f] = String(action[f] ?? '');
        if (!ctx.saveInventory(state.inventory.map(x => (x.id === r.id ? r : x)), { backup: true })) return agentActionResult(action, { ok: false, error: state.inventoryError }, startedAt);
        saveActivity(`Registro actualizado por NEXUS IA: ${r.id}`); ctx.renderAll(); if (speak) ctx.speakText(`Actualicé ${r.name}.`); return agentActionResult(action, { ok: true, result: r }, startedAt);
      }
      if (type === 'delete_inventory_item') {
        if (action.confirm !== true) return agentActionResult(action, { ok: false, error: 'Confirmación requerida: enviá la misma orden con confirm=true para eliminar.' }, startedAt);
        const hit = resolveUniqueInventoryHit(q);
        if (!hit.ok) return agentActionResult(action, { ok: false, error: hit.error }, startedAt);
        const r = hit.record;
        if (!ctx.saveInventory(state.inventory.filter(x => x.id !== r.id), { backup: true })) return agentActionResult(action, { ok: false, error: state.inventoryError }, startedAt);
        saveActivity(`Registro eliminado por NEXUS IA: ${r.id}`); ctx.renderAll(); if (speak) ctx.speakText(`Eliminé ${r.name}.`); return agentActionResult(action, { ok: true, result: r.id }, startedAt);
      }
      if (type === 'open_item') { const hit = resolveUniqueInventoryHit(q); if (!hit.ok) return agentActionResult(action, { ok: false, error: hit.error }, startedAt); ctx.openItem(hit.record.id); if (speak) ctx.speakText(`Abrí ${hit.record.name}.`); return agentActionResult(action, { ok: true, data: { id: hit.record.id, name: hit.record.name, formula: hit.record.formula, location: hit.record.location } }, startedAt); }
      if (type === 'search_documents') { const r = await searchAndOpenDocument(q, { speak: false }); if (speak) ctx.speakText(r.data?.results?.length ? `Encontré ${r.data.results.length} documentos relacionados.` : 'No encontré documentos relacionados.'); return agentActionResult(action, r, startedAt); }
      if (type === 'open_document') { const hit = resolveUniqueDocumentHit(q); if (!hit.ok) return agentActionResult(action, { ok: false, error: hit.error }, startedAt); await ctx.openDocumentViewer(hit.doc.path); if (speak) ctx.speakText(`Abrí ${hit.doc.name}.`); return agentActionResult(action, { ok: true, data: { name: hit.doc.name, path: hit.doc.path } }, startedAt); }
      if (type === 'research') { setView('research'); $('#researchInput').value = q; const hits = ctx.searchLocal(q), docHits = ctx.documentSearch(q); ctx.runResearch({ allowExternal: false }); if (speak) ctx.speakText('Iniciando investigación.'); return agentActionResult(action, { ok: true, data: { query: q, inventoryHits: hits.slice(0, 8).map(x => ({ id: x.r.id, name: x.r.name, formula: x.r.formula, location: x.r.location, score: x.score })), documentHits: docHits.slice(0, 8).map(h => ({ name: h.d.name, path: h.d.path, excerpt: h.chunk.slice(0, 700), score: h.score })), webEnabled: state.web } }, startedAt); }
      if (type === 'open_qr') { setView('qr'); if (speak) ctx.speakText('Escáner QR abierto.'); return agentActionResult(action, { ok: true }, startedAt); }
      if (type === 'start_camera') { setView('qr'); const ok = await ctx.startQr(); if (speak) ctx.speakText(ok ? 'Cámara iniciada.' : 'No pude iniciar la cámara.'); return agentActionResult(action, { ok: Boolean(ok) }, startedAt); }
      if (type === 'stop_camera') { ctx.stopQr(); if (speak) ctx.speakText('Cámara detenida.'); return agentActionResult(action, { ok: true }, startedAt); }
      if (type === 'analyze_camera' || type === 'analyze_lens_camera') { setView('lens'); const r = await ctx.analyzeCurrentLensCamera({ expand: Boolean(action.expand) }); return agentActionResult(action, r, startedAt); }
      if (type === 'open_lens') { setView('lens'); if (speak) ctx.speakText('NEXUS LENS abierto.'); return agentActionResult(action, { ok: true }, startedAt); }
      if (type === 'start_lens_camera') { const ok = await ctx.requestLensCameraPermission(); if (!ok) return agentActionResult(action, { ok: false, error: 'Permiso de cámara no concedido' }, startedAt); const started = await ctx.startLensCamera(); if (speak) ctx.speakText(started ? 'Cámara NEXUS LENS iniciada.' : 'No pude iniciar la cámara NEXUS LENS.'); return agentActionResult(action, { ok: Boolean(started) }, startedAt); }
      if (type === 'stop_lens_camera') { ctx.stopLensCamera(); if (speak) ctx.speakText('Cámara NEXUS LENS detenida.'); return agentActionResult(action, { ok: true }, startedAt); }
      if (type === 'identify_lens_code') { const context = await ctx.identifyLensCode(action.code); if (speak) ctx.speakText(context.status === 'confirmed' ? 'Código NEXUS confirmado localmente.' : 'El código no tiene una coincidencia local confirmada.'); return agentActionResult(action, { ok: true, data: context }, startedAt); }
      if (type === 'open_calendar') { openCalendar(); if (speak) ctx.speakText('Abriendo calendario.'); return agentActionResult(action, { ok: true }, startedAt); }
      if (type === 'create_calendar_event') { const date = String(action.date || ''), text = String(action.text || '').trim(); if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !text) return agentActionResult(action, { ok: false, error: 'Fecha o texto inválidos' }, startedAt); const events = calendarEvents(); events.push({ date, text }); events.sort((a, b) => a.date.localeCompare(b.date)); saveCalendarEvents(events); renderCalendar(); saveActivity(`Evento agregado: ${text}`); if (speak) ctx.speakText('Evento agregado.'); return agentActionResult(action, { ok: true, result: { date, text } }, startedAt); }
      if (type === 'create_note') {
        const text = String(action.text || '').trim();
        if (!text) return agentActionResult(action, { ok: false, error: 'Texto de nota vacío' }, startedAt);
        const nowIso = new Date().toISOString();
        const note = normalizeNoteRecord({
          id: 'n_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
          texto: text,
          time: String(action.time || '').trim(),
          createdAt: nowIso,
          updatedAt: nowIso,
          deleted: false
        }, nowIso);
        const notes = allLocalNotesWithTombstones();
        notes.unshift(note);
        saveLocalNotes(notes);
        saveActivity(`Anotado: ${text}`);
        const msg = `Anotado: ${text}${note.time ? ' (' + note.time + ')' : ''}.`;
        if (speak) ctx.speakText(msg);
        return agentActionResult(action, { ok: true, result: note }, startedAt);
      }
      if (type === 'generate_experiment') {
        if (typeof ctx.generateExperiment !== 'function') return agentActionResult(action, { ok: false, error: 'Módulo de experimentos no disponible' }, startedAt);
        const r = await ctx.generateExperiment({ topic: action.topic, level: action.level || '', duration: action.duration || '' });
        return agentActionResult(action, r?.ok ? { ok: true, data: r.proposal } : { ok: false, error: r?.error || 'No se pudo generar el experimento' }, startedAt);
      }
      if (type === 'delete_calendar_event') { if (action.confirm !== true) return agentActionResult(action, { ok: false, error: 'Confirmación requerida para eliminar un evento.' }, startedAt); const date = String(action.date || ''), text = norm(action.text || ''), events = calendarEvents(), next = events.filter(e => !(e.date === date && norm(e.text) === text)); if (next.length === events.length) return agentActionResult(action, { ok: false, error: 'Evento no encontrado' }, startedAt); saveCalendarEvents(next); renderCalendar(); if (speak) ctx.speakText('Evento eliminado.'); return agentActionResult(action, { ok: true, result: { date, text: action.text } }, startedAt); }
      if (type === 'sync_repository') { const r = await ctx.syncRepository(); if (speak) ctx.speakText(r?.ok ? 'Sincronización completada.' : r?.indexed ? 'Sincronización parcial.' : 'No pude completar la sincronización.'); return agentActionResult(action, r || { ok: false, error: 'Sin resultado de sincronización' }, startedAt); }
      if (type === 'sync_drive') {
        if (!state.web) {
          const msg = 'Internet está desactivado. Primero activá internet diciendo «Nexus, activar internet» o desde la barra superior.';
          if (speak) ctx.speakText(msg);
          return agentActionResult(action, { ok: false, error: msg }, startedAt);
        }
        const driveMeta = ctx.getSyncMeta?.();
        if (!driveMeta?.connected) {
          const msg = 'Google Drive no está conectado. Conectá tu cuenta primero desde la sección Documentos.';
          if (speak) ctx.speakText(msg);
          return agentActionResult(action, { ok: false, error: msg }, startedAt);
        }
        if (typeof ctx.syncNow !== 'function') {
          return agentActionResult(action, { ok: false, error: 'Módulo de sincronización con Google Drive no disponible.' }, startedAt);
        }
        const r = await ctx.syncNow({ interactive: false, reason: 'voice' });
        if (r?.needsAuth || r?.sessionExpired) {
          const msg = 'Tu sesión de Google Drive expiró. Tocá «Reconectar sesión» en Documentos para renovar.';
          if (speak) ctx.speakText(msg);
          return agentActionResult(action, { ok: false, error: msg }, startedAt);
        }
        if (r?.offline) {
          const msg = 'El dispositivo está sin conexión. Tus cambios siguen en cola para sincronizarse automáticamente.';
          if (speak) ctx.speakText(msg);
          return agentActionResult(action, { ok: false, error: msg }, startedAt);
        }
        if (!r?.ok) {
          const msg = r?.error || 'No pude completar la sincronización con Google Drive.';
          if (speak) ctx.speakText(msg);
          return agentActionResult(action, { ok: false, error: msg }, startedAt);
        }
        const res = agentActionResult(action, { ok: true, data: r }, startedAt);
        if (speak) ctx.speakText(fastAgentAnswer(action, res));
        return res;
      }
      if (type === 'export_inventory') { ctx.exportCsv(); if (speak) ctx.speakText('Inventario exportado.'); return agentActionResult(action, { ok: true }, startedAt); }
      if (type === 'export_report') { ctx.exportReport(); if (speak) ctx.speakText('Informe exportado.'); return agentActionResult(action, { ok: true }, startedAt); }
      if (type === 'toggle_web') {
        const next = Boolean(action.enabled);
        const already = Boolean(state.web) === next;
        if (!already) {
          const btn = $('#webToggle');
          if (btn && typeof btn.click === 'function' && typeof btn.onclick === 'function') {
            btn.click();
          } else {
            await setInternetMode(next, { source: 'voice', runLastQuery: false });
          }
          if (typeof btn?.dispatchEvent === 'function' && typeof Event === 'function') {
            try { btn.dispatchEvent(new Event('change')); } catch {}
          }
        } else {
          renderInternetToggle();
        }
        const msg = already
          ? (next ? 'Internet ya está activado.' : 'Internet ya está desactivado.')
          : (next ? 'Internet activado.' : 'Internet desactivado.');
        if (speak) ctx.speakText(msg);
        return agentActionResult(action, { ok: true, result: state.web, data: { enabled: state.web, unchanged: already } }, startedAt);
      }
      if (type === 'web_search') { if (!state.web) return agentActionResult(action, { ok: false, error: 'Internet desactivado' }, startedAt); return agentActionResult(action, { ok: true, data: await ctx.searchWebSources(q) }, startedAt); }
      if (type === 'clear_chat') { state.agentHistory = []; nexusLocalContext = { entityId: '', documentPath: '', at: 0 }; $('#aiChat').innerHTML = '<div class="msg bot">Conversación reiniciada.</div>'; if (speak) ctx.speakText('Conversación reiniciada.'); return agentActionResult(action, { ok: true }, startedAt); }
      if (type === 'start_voice') { const ok = await ctx.startVoiceRecognition(); if (speak) ctx.speakText(ok ? 'Vigilancia activada.' : 'No pude activar la vigilancia.'); return agentActionResult(action, { ok: Boolean(ok) }, startedAt); }
      if (type === 'stop_voice') { ctx.stopVoiceRecognition(); if (speak) ctx.speakText('Vigilancia detenida.'); return agentActionResult(action, { ok: true }, startedAt); }
      if (type === 'read_hardware_sensor') {
        if (!globalThis.NexusHardware) return agentActionResult(action, { ok: false, error: 'Módulo BLE no disponible' }, startedAt);
        const reading = await globalThis.NexusHardware.readMetric(action.metric);
        const res = agentActionResult(action, { ok: true, data: reading }, startedAt);
        if (speak) ctx.speakText(fastAgentAnswer(action, res));
        return res;
      }
      if (type === 'set_hardware_led') {
        if (!globalThis.NexusHardware) return agentActionResult(action, { ok: false, error: 'Módulo BLE no disponible' }, startedAt);
        const result = await globalThis.NexusHardware.setLed(action.id, action.state === 'on');
        const res = agentActionResult(action, { ok: true, data: result }, startedAt);
        if (speak) ctx.speakText(fastAgentAnswer(action, res));
        return res;
      }
      return agentActionResult(action, { ok: false, error: 'No implementado' }, startedAt);
    }

    function resolveIntent(text) {
      const q = String(text || '').trim(), n = norm(q), followup = nexusFollowupKind(q);
      if (followup) return { kind: 'LOCAL', local: null, followup };
      const planned = fastAgentPlan(q);
      if (planned?.clarification) return { kind: 'LOCAL', local: null, clarification: planned.clarification };
      const external = /\b(internet|web|actuales|actualizada?s?|actualidad|recientes?|noticias|hoy)\b/.test(n);
      const augmentable = new Set(['research', 'search_inventory', 'search_documents']);
      if (planned) {
        if (planned.action === 'web_search') return { kind: 'EXTERNO', externalQuery: q };
        if (external && augmentable.has(planned.action) && state.web && navigator.onLine) return { kind: 'HÍBRIDO', local: planned, externalQuery: q };
        return { kind: 'LOCAL', local: planned };
      }
      const split = q.match(/^(.+?)\s+y\s+(.+)$/i);
      if (external && split && state.web && navigator.onLine) {
        const local = fastAgentPlan(split[1].replace(/\b(nuestro|nuestra|nuestros|nuestras)\s+/gi, ''));
        if (local?.action) return { kind: 'HÍBRIDO', local, externalQuery: split[2] };
      }
      if (nexusHelpQuestion(q) || /\b(?:muchas gracias|gracias)\b/.test(n)) return { kind: 'LOCAL', local: null };
      if (!external && localEvidenceLookup(q)) return { kind: 'LOCAL', local: null };
      if (external) return state.web && navigator.onLine ? { kind: 'EXTERNO', externalQuery: q } : { kind: 'LOCAL', local: null };
      if (/(?:que es|explica|explicame|como funciona|informacion externa)/.test(n)) return state.web && navigator.onLine ? { kind: 'EXTERNO', externalQuery: q } : { kind: 'LOCAL', local: null };
      if (state.web && navigator.onLine) return { kind: 'EXTERNO', externalQuery: q };
      return { kind: 'LOCAL', local: null };
    }

    function updateAgentTelemetry(data = {}) {
      state.agentTelemetry = { ...(state.agentTelemetry || {}), ...data, at: new Date().toISOString() };
      const m = $('#agentMode'), l = $('#agentLatency'), a = $('#agentActions');
      if (m) m.textContent = data.mode || state.agentTelemetry.mode || '—';
      if (l) l.textContent = Number(data.ms || 0) ? `${data.ms} ms` : '—';
      if (a) a.textContent = String(data.actions ?? state.agentTelemetry.actions ?? 0);
    }

    async function nexusAgentTurn(userText, { speak = false, localOnly = false, allowOpenRouterChat = false } = {}) {
      const q = String(userText || '').trim();
      if (!q) return { answer: '', actions: [], fast: true };
      const t0 = performance.now();
      const resolved = resolveIntent(q);
      const actions = [];
      let answer = '', localResult;
      const blockedVoiceActions = new Set(['web_search', 'sync_repository', 'delete_inventory_item', 'delete_calendar_event']);
      const unsafeVoicePlan = plan => !!plan && (blockedVoiceActions.has(plan.action) || (plan.action === 'sequence' && plan.steps?.some(unsafeVoicePlan)));
      let route = resolved;
      if (localOnly) {
        if (unsafeVoicePlan(resolved.local)) route = { kind: 'LOCAL', local: null, clarification: 'Esa acción no se ejecuta por voz. Abrí el módulo correspondiente y confirmala desde la pantalla.' };
        else if (resolved.kind === 'HÍBRIDO') route = { kind: 'LOCAL', local: resolved.local };
        else if (resolved.kind === 'EXTERNO') {
          const canUseOpenRouter = Boolean(allowOpenRouterChat && state.web && navigator.onLine && ctx.isOpenRouterConnected?.() && typeof ctx.askOpenRouter === 'function');
          if (!canUseOpenRouter) {
            const evidence = localEvidenceAnswer(q);
            route = { kind: 'LOCAL', local: null, clarification: evidence || 'No encontré evidencia local suficiente para responder. Activá Internet y conectá OpenRouter en Ajustes para ampliar.' };
          }
        }
      }
      const emergency = emergencyLabResponse(q);
      if (emergency) {
        answer = 'LOCAL · ' + emergency;
        state.agentHistory.push({ role: 'user', text: q }, { role: 'assistant', text: answer });
        state.agentHistory = state.agentHistory.slice(-12);
        if (speak) ctx.speakText(answer);
        return { answer, actions, fast: true, route: 'SEGURIDAD_LOCAL' };
      }
      if (route.local) {
        localResult = await executeAssistantAction(route.local, { speak: false });
        actions.push({ name: route.local.action, args: route.local, result: localResult });
        rememberNexusAction(route.local, localResult);
        answer = 'LOCAL · ' + fastAgentAnswer(route.local, localResult);
      }
      if (route.followup) answer = 'LOCAL · ' + answerNexusFollowup(route.followup);
      if (route.kind === 'LOCAL' && !route.local && !route.followup) answer = 'LOCAL · ' + (route.clarification || localAssistantResponse(q));
      let engineUsed = 'Motor local';
      if (route.kind !== 'LOCAL') {
        nexusLocalContext = { entityId: '', documentPath: '', at: 0 };
        if (!state.web) answer += (answer ? '\n\n' : '') + 'EXTERNA · Activá Internet y conectá OpenRouter en Ajustes para consultas externas. Los resultados locales ya están disponibles.';
        else if (!ctx.isOpenRouterConnected?.() || typeof ctx.askOpenRouter !== 'function') {
          answer += (answer ? '\n\n' : '') + 'EXTERNA · Conectá OpenRouter en Ajustes para ampliar con IA externa. ' + localAvailabilityMessage();
        } else {
          try {
            const lensSummary = state.lensLastContext ? `Última captura NEXUS Lens: ${state.lensLastContext.identity?.record?.name || state.lensLastContext.evidenceGroups?.visualHypotheses?.[0]?.value?.hypothesis || state.lensLastContext.status}` : '';
            const context = [
              route.kind === 'HÍBRIDO' ? (localResult?.data?.results || []).slice(0, 3).map(x => [x.name, x.formula].filter(Boolean).join(' · ')).join('\n') : '',
              lensSummary
            ].filter(Boolean).join('\n');
            const out = await ctx.askOpenRouter(stripWakePreservingText(route.externalQuery) || route.externalQuery, { context });
            if (out.timedOut) {
              const thinkingEl = $('#aiThinking');
              if (thinkingEl) {
                thinkingEl.hidden = false;
                thinkingEl.textContent = 'Tiempo de espera agotado en OpenRouter · respondiendo con Motor local…';
              }
              answer += (answer ? '\n\n' : '') + `TIMEOUT OPENROUTER · ${out.error}\n\nLOCAL (Motor local) · ` + localAssistantResponse(q);
              engineUsed = 'Motor local (fallback por timeout)';
            } else if (!out.ok) {
              throw new Error(out.error || 'Sin respuesta externa');
            } else {
              engineUsed = `OpenRouter (${out.model})`;
              answer += (answer ? '\n\n' : '') + `EXTERNA (${engineUsed}) · ` + out.answer;
            }
          } catch (e) {
            answer += (answer ? '\n\n' : '') + 'EXTERNA NO DISPONIBLE · ' + e.message + '\n\nLOCAL (Motor local) · ' + localAssistantResponse(q);
            engineUsed = 'Motor local (fallback)';
          }
        }
      }
      const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
      state.agentHistory.push({ role: 'user', text: q }, { role: 'assistant', text: answer });
      state.agentHistory = state.agentHistory.slice(-12);
      updateAgentTelemetry({ mode: route.kind, ms: elapsedMs, actions: actions.filter(x => x.result.ok).length });
      if (speak) ctx.speakText(answer);
      return { answer, actions, fast: route.kind === 'LOCAL', route: route.kind, engine: engineUsed, elapsedMs };
    }

    function startThinkingTimer(targetEl, prefix = 'Pensando…') {
      const started = performance.now();
      const render = () => {
        if (!targetEl) return;
        const secs = ((performance.now() - started) / 1000).toFixed(1).replace('.', ',');
        targetEl.hidden = false;
        targetEl.textContent = `${prefix} · ${secs} s`;
      };
      render();
      const id = setInterval(render, 100);
      return () => {
        clearInterval(id);
        if (targetEl) {
          targetEl.textContent = '';
          targetEl.hidden = true;
        }
      };
    }

    async function assistantAsk(q, { speak = false } = {}) {
      q = String(q || '').trim();
      if (!q) return '';
      if (state.assistantBusy) return 'Hay una consulta en curso.';
      state.assistantBusy = true;
      $('#aiBtn').disabled = true;
      if (state.view !== 'ai') setView('ai');
      $('#aiInput').value = '';
      $('#aiChat').insertAdjacentHTML('beforeend', `<div class="msg user">${escapeHtml(q)}</div>`);
      const stopThinking = startThinkingTimer($('#aiThinking'), 'Pensando…');
      try {
        const out = await nexusAgentTurn(q, { speak });
        const done = out.actions?.filter(x => x.result?.ok).length || 0;
        const engineTag = out.engine ? ` · ${escapeHtml(out.engine)}` : '';
        const timeTag = Number.isFinite(out.elapsedMs) ? ` · ${(out.elapsedMs / 1000).toFixed(1).replace('.', ',')} s` : '';
        const note = `<div class="footer-note">⚙ ${out.actions?.length ? `${done}/${out.actions.length} acciones` : 'Respuesta'}${engineTag}${timeTag}</div>`;
        $('#aiChat').insertAdjacentHTML('beforeend', `<div class="msg bot">${escapeHtml(out.answer || 'Sin respuesta.')}${note}</div>`);
        $('#aiChat').scrollTop = $('#aiChat').scrollHeight;
        return out.answer || '';
      } catch (e) {
        const msg = `No pude completar la orden: ${e.message || e}`;
        $('#aiChat').insertAdjacentHTML('beforeend', `<div class="msg bot">${escapeHtml(msg)}</div>`);
        if (speak) ctx.speakText(msg);
        return msg;
      } finally {
        stopThinking();
        state.assistantBusy = false;
        $('#aiBtn').disabled = false;
      }
    }

    async function aiQuery() { return assistantAsk($('#aiInput').value.trim()); }

    return {
      CAL_KEY,
      NOTES_KEY,
      normalizeNoteRecord,
      allLocalNotesWithTombstones,
      localNotes,
      saveLocalNotes,
      deleteLocalNote,
      mergeLocalNotes,
      parseVoiceReminderOrNote,
      renderInternetToggle,
      setInternetMode,
      handleNetworkChange,
      calendarEvents,
      saveCalendarEvents,
      renderCalendar,
      openCalendar,
      shiftCalendarMonth,
      resetCalendarToday,
      addCalendarEvent,
      ActionRegistry,
      validateAction,
      executeAssistantAction,
      fastAgentPlan,
      fastAgentAnswer,
      nexusAgentTurn,
      assistantAsk,
      aiQuery
    };
  }

  root.NexusAgentCalendar = Object.freeze({ createAgentCalendarModule });
})(globalThis);
