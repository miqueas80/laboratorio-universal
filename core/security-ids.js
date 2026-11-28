/* NEXUS-X · Seguridad, normalización de IDs/QR/OCR y exportación CSV segura.
 * Módulo puro sin acceso a DOM, red ni almacenamiento. */
(function (root) {
  'use strict';

  function escapeHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c]));
  }

  function norm(v) {
    return String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  }

  function safeExternalUrl(value) {
    try {
      const url = new URL(value);
      return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
    } catch {
      return '';
    }
  }

  const NEXUS_ID_REGEX = /^NEXUS-X-(?:\d{4}|[1-9]\d{4,5})$/;

  function canonicalId(v) {
    const s = String(v ?? '').trim();
    const m = s.match(/(?:NEXUS[-_:]?X|X|NX)[-_: ]*(\d{1,6})$/i) || s.match(/^(\d{1,6})$/);
    return m ? `NEXUS-X-${String(Number(m[1])).padStart(4, '0')}` : s;
  }

  function validId(v) {
    return NEXUS_ID_REGEX.test(String(v || ''));
  }

  function qrExtractId(raw) {
    const text = String(raw ?? '').trim();
    const m = text.match(/(?:NEXUS[-_:]?X|NX)[-_: ]*(\d{1,6})/i);
    return m
      ? `NEXUS-X-${String(Number(m[1])).padStart(4, '0')}`
      : canonicalId(text.replace(/[?#].*$/, '').replace(/\/+$/, ''));
  }

  function normalizeLensNexusCode(text) {
    const source = String(text || '').toUpperCase();
    const match = source.match(/(?:NEXUS\s*-\s*X|NEXUS\s+X|NX)\s*[-_: ]*\s*([0-9OI]{1,6})\b/);
    if (!match) return '';
    const digits = match[1].replace(/O/g, '0').replace(/I/g, '1');
    if (!/^\d{1,6}$/.test(digits)) return '';
    return `NEXUS-X-${String(Number(digits)).padStart(4, '0')}`;
  }

  function csvCell(value) {
    const s = String(value ?? '');
    return /^[\s]*[=+@-]|^[\t\r\n]/.test(s) ? "'" + s : s;
  }

  const INVENTORY_CSV_HEADERS = Object.freeze([
    'ID_NEXUS_X',
    'Nº_Original',
    'Sustancia_Mezcla_Material',
    'Formula',
    'Estado_Fisico',
    'Presentacion',
    'Envase_Original',
    'Fecha_Envasado_Vencimiento',
    'Ubicacion_Armario',
    'Observaciones'
  ]);

  function buildInventoryCsv(records) {
    const map = r => [
      r.id,
      r.originalNumber,
      r.name,
      r.formula,
      r.physicalState,
      r.presentation,
      r.originalPackage,
      r.expiry,
      r.location,
      r.notes
    ];
    const rows = Array.isArray(records) ? records : [];
    const csv = [INVENTORY_CSV_HEADERS, ...rows.map(map)]
      .map(row => row.map(v => '"' + csvCell(v).replace(/"/g, '""') + '"').join(','))
      .join('\n');
    return '\uFEFF' + csv;
  }

  root.NexusSecurityIds = Object.freeze({
    escapeHtml,
    norm,
    safeExternalUrl,
    canonicalId,
    validId,
    qrExtractId,
    normalizeLensNexusCode,
    csvCell,
    INVENTORY_CSV_HEADERS,
    buildInventoryCsv
  });
})(globalThis);
