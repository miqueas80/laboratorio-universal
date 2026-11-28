/* NEXUS-X · Helpers de calendario y parser de fechas naturales en español.
 * Módulo puro sin acceso a DOM ni almacenamiento. */
(function (root) {
  'use strict';

  function norm(v) {
    if (root.NexusSecurityIds?.norm) return root.NexusSecurityIds.norm(v);
    return String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  }

  const NEXUS_CALENDAR_MONTHS = Object.freeze({
    enero: 0,
    febrero: 1,
    marzo: 2,
    abril: 3,
    mayo: 4,
    junio: 5,
    julio: 6,
    agosto: 7,
    septiembre: 8,
    setiembre: 8,
    octubre: 9,
    noviembre: 10,
    diciembre: 11
  });

  const NEXUS_CALENDAR_WEEKDAYS = Object.freeze({
    domingo: 0,
    lunes: 1,
    martes: 2,
    miercoles: 3,
    jueves: 4,
    viernes: 5,
    sabado: 6
  });

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function isoDate(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function isValidCalendarDate(date) {
    return (
      /^\d{4}-\d{2}-\d{2}$/.test(String(date)) &&
      !Number.isNaN(Date.parse(date)) &&
      new Date(date + 'T12:00:00Z').toISOString().slice(0, 10) === date
    );
  }

  function filterValidCalendarEvents(rows) {
    return Array.isArray(rows)
      ? rows.filter(e => e && typeof e.text === 'string' && isValidCalendarDate(e.date))
      : [];
  }

  function validateCalendarEvents(events) {
    if (!Array.isArray(events) || events.some(e => !isValidCalendarDate(e?.date) || !String(e?.text || '').trim())) {
      throw new Error('Evento inválido');
    }
    return true;
  }

  function calendarLocalNoon(value = new Date()) {
    return new Date(value.getFullYear(), value.getMonth(), value.getDate(), 12, 0, 0, 0);
  }

  function calendarAddDays(value, days) {
    const d = calendarLocalNoon(value);
    d.setDate(d.getDate() + days);
    return d;
  }

  function calendarDateFromParts(year, month, day) {
    const d = new Date(year, month, day, 12, 0, 0, 0);
    return d.getFullYear() === year && d.getMonth() === month && d.getDate() === day ? d : null;
  }

  function resolveNaturalCalendarDate(input, now = new Date()) {
    const n = norm(input).replace(/[¿?¡!,;]+/g, ' ').replace(/\s+/g, ' ').trim();
    const today = calendarLocalNoon(now);
    let m;
    m = n.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
    if (m) {
      const d = calendarDateFromParts(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return d ? isoDate(d) : null;
    }
    if (/\bpasado\s+manana\b/.test(n)) return isoDate(calendarAddDays(today, 2));
    if (/\bmanana\b/.test(n)) return isoDate(calendarAddDays(today, 1));
    if (/\bhoy\b/.test(n)) return isoDate(today);
    m = n.match(/\b(\d{1,2})[\/.](\d{1,2})(?:[\/.](\d{2,4}))?\b/);
    if (m) {
      let y = m[3] ? Number(m[3]) : today.getFullYear();
      if (y < 100) y += 2000;
      let d = calendarDateFromParts(y, Number(m[2]) - 1, Number(m[1]));
      if (d && !m[3] && d < today) d = calendarDateFromParts(y + 1, Number(m[2]) - 1, Number(m[1]));
      return d ? isoDate(d) : null;
    }
    m = n.match(/\b(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)(?:\s+de\s+(\d{4}))?\b/);
    if (m) {
      let y = m[3] ? Number(m[3]) : today.getFullYear();
      const month = NEXUS_CALENDAR_MONTHS[m[2]];
      let d = calendarDateFromParts(y, month, Number(m[1]));
      if (d && !m[3] && d < today) d = calendarDateFromParts(y + 1, month, Number(m[1]));
      return d ? isoDate(d) : null;
    }
    m = n.match(/\b(?:(proximo|proxima)\s+)?(domingo|lunes|martes|miercoles|jueves|viernes|sabado)\b/);
    if (m) {
      let delta = (NEXUS_CALENDAR_WEEKDAYS[m[2]] - today.getDay() + 7) % 7;
      if (m[1] && delta === 0) delta = 7;
      return isoDate(calendarAddDays(today, delta));
    }
    return null;
  }

  function removeNaturalCalendarDateText(input) {
    let s = norm(input).replace(/[¿?¡!,;]+/g, ' ').replace(/\s+/g, ' ').trim();
    for (const p of [
      /\bpasado\s+manana\b/g,
      /\bmanana\b/g,
      /\bhoy\b/g,
      /\b\d{4}-\d{1,2}-\d{1,2}\b/g,
      /\b\d{1,2}[\/.]\d{1,2}(?:[\/.]\d{2,4})?\b/g,
      /\b\d{1,2}\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)(?:\s+de\s+\d{4})?\b/g,
      /\b(?:(?:proximo|proxima)\s+)?(?:domingo|lunes|martes|miercoles|jueves|viernes|sabado)\b/g
    ]) {
      s = s.replace(p, ' ');
    }
    return s.replace(/\s+/g, ' ').trim();
  }

  function cleanCalendarTaskText(input) {
    return removeNaturalCalendarDateText(input)
      .replace(/^(?:para|el|la|de|del|a)\s+/, '')
      .replace(/^(?:un|una)\s+/, '')
      .replace(/^(?:la\s+|el\s+)?(?:tarea|evento|recordatorio)\b\s*(?:de\s+)?/, '')
      .replace(/^(?:para|el|la|de|del|a)\s+/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseNaturalCalendarDraft(input, now = new Date()) {
    const n = norm(input)
      .replace(/[¿?¡!.,;:]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^(?:por favor|porfa|porfavor)\s+/, '')
      .replace(/^(?:nexus(?:[- ]?x)?|nexo|nexos)\s+/, '')
      .trim();
    let m = n.match(/^(agendame|agenda|agendar|recordame|recuerdame|programame|programa|programar)\b\s*(.*)$/);
    const clearVerb = Boolean(m);
    if (!m) m = n.match(/^(agrega|agregar|anade|anadir|crea|crear|anota|anotar)\b\s*(.*)$/);
    if (!m) return null;
    let rest = m[2] || '';
    const date = resolveNaturalCalendarDate(rest, now);
    const hasNoun = /\b(?:tarea|evento|recordatorio)\b/.test(rest);
    if (!clearVerb && !hasNoun && !date) return null;
    rest = rest.replace(/^(?:(?:un|una)\s+)?(?:tarea|evento|recordatorio)\b\s*/, '').trim();
    const text = cleanCalendarTaskText(rest);
    return { kind: 'calendar-create', date: date || '', text };
  }

  function calendarDateLabel(date) {
    if (!isValidCalendarDate(date)) return String(date || '');
    return new Intl.DateTimeFormat('es-AR', {
      weekday: 'long',
      day: 'numeric',
      month: 'long'
    }).format(new Date(date + 'T12:00:00'));
  }

  root.NexusCalendarDomain = Object.freeze({
    NEXUS_CALENDAR_MONTHS,
    NEXUS_CALENDAR_WEEKDAYS,
    pad2,
    isoDate,
    isValidCalendarDate,
    filterValidCalendarEvents,
    validateCalendarEvents,
    calendarLocalNoon,
    calendarAddDays,
    calendarDateFromParts,
    resolveNaturalCalendarDate,
    removeNaturalCalendarDateText,
    cleanCalendarTaskText,
    parseNaturalCalendarDraft,
    calendarDateLabel
  });
})(globalThis);
