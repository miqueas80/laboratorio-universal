/* NEXUS-X · Reglas de dominio de inventario, integridad y respaldos previos a borrar/restaurar.
 * Módulo puro; el almacenamiento con INSTALL_SCOPE se inyecta desde app.js. */
(function (root) {
  'use strict';

  function securityIds() {
    const mod = root.NexusSecurityIds;
    if (!mod) throw new Error('Falta core/security-ids.js antes de core/inventory-domain.js');
    return mod;
  }

  function validateInventory(records, expected = null) {
    const { validId } = securityIds();
    if (!Array.isArray(records)) throw new Error('La base no contiene un arreglo de registros.');
    if (records.some(r => !r || typeof r !== 'object' || !String(r.name || '').trim())) {
      throw new Error('Hay registros sin nombre válido.');
    }
    const ids = records.map(x => x.id);
    const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
    if (dup.length) throw new Error(`IDs duplicados: ${[...new Set(dup)].join(', ')}`);
    const bad = records.filter(x => !validId(x.id));
    if (bad.length) throw new Error(`Hay ${bad.length} IDs con formato inválido.`);
    if (expected !== null && records.length !== expected) {
      throw new Error(`Se esperaban ${expected} registros y llegaron ${records.length}.`);
    }
    return true;
  }

  function normalizeRecord(r, fallbackIndex) {
    const { canonicalId } = securityIds();
    const id = canonicalId(r.id || r.ID_NEXUS_X || r.codigo || r.ID || '');
    return {
      id,
      record: Number(r.record || fallbackIndex || 0),
      originalNumber: String(r.originalNumber ?? r.Nº_Original ?? ''),
      name: String(r.name ?? r.Sustancia_Mezcla_Material ?? r.nombre ?? ''),
      formula: String(r.formula ?? r.Formula ?? ''),
      physicalState: String(r.physicalState ?? r.Estado_Fisico ?? ''),
      presentation: String(r.presentation ?? r.Presentacion ?? ''),
      originalPackage: String(r.originalPackage ?? r.Envase_Original ?? ''),
      expiry: String(r.expiry ?? r.Fecha_Envasado_Vencimiento ?? ''),
      location: String(r.location ?? r.Ubicacion_Armario ?? ''),
      notes: String(r.notes ?? r.Observaciones ?? ''),
      source: String(r.source ?? '')
    };
  }

  function nextId(records) {
    let max = 0;
    for (const r of Array.isArray(records) ? records : []) {
      const m = String(r?.id || '').trim().match(/^NEXUS-X-(\d{4,6})$/);
      if (m) max = Math.max(max, Number(m[1]));
    }
    const next = max + 1;
    if (next > 999999) throw new Error('Se alcanzó el límite máximo de IDs NEXUS-X (999999).');
    return `NEXUS-X-${String(next).padStart(4, '0')}`;
  }

  function inventoryStatus(r, now = new Date()) {
    const { norm } = securityIds();
    const s = norm(r?.expiry);
    if (!s || s.includes('no presenta') || s.includes('desconoce')) return ['ok', 'SIN VENCIMIENTO'];
    const d = new Date(r.expiry);
    if (Number.isNaN(d.getTime())) return ['warn', 'REVISAR FECHA'];
    const days = Math.ceil((d - now) / 86400000);
    return days < 0
      ? ['danger', 'VENCIDO']
      : days <= 30
        ? ['danger', `URGENTE · ${days} d`]
        : days <= 90
          ? ['warn', `PRÓXIMO · ${days} d`]
          : ['ok', `VIGENTE · ${days} d`];
  }

  function runIntegrity(records) {
    const { validId } = securityIds();
    const ids = (Array.isArray(records) ? records : []).map(x => String(x?.id || '').trim().toUpperCase());
    const unique = new Set(ids);
    const duplicates = ids.filter((x, i) => x && ids.indexOf(x) !== i);
    const valid = ids.every(Boolean) && ids.every(validId) && unique.size === ids.length;
    return {
      ok: valid,
      recordCount: ids.length,
      first: ids[0] || null,
      last: ids.at(-1) || null,
      uniqueIds: unique.size,
      duplicateIds: [...new Set(duplicates)],
      identityRule: '1 registro = 1 ID NEXUS-X'
    };
  }

  function commitInventorySnapshot({
    records,
    expectedRaw,
    readOnly = false,
    backup = false,
    readStorage,
    writeStorage,
    dbKey,
    recoveryKey
  }) {
    if (readOnly) {
      throw new Error('Inventario en modo de lectura: recuperá el respaldo antes de modificar.');
    }
    validateInventory(records, null);
    const previous = readStorage(dbKey);
    if (previous !== (expectedRaw ?? null)) {
      throw new Error('El inventario cambió en otra pestaña. Recargá antes de guardar para no sobrescribirlo.');
    }
    if (backup && previous !== null) {
      writeStorage(recoveryKey, previous);
    }
    const raw = JSON.stringify(records);
    writeStorage(dbKey, raw);
    return { records, raw };
  }

  function restoreInventorySnapshot({
    rawBackup,
    expectedRaw,
    readStorage,
    writeStorage,
    dbKey,
    recoveryKey,
    beforeRestoreKey = 'nexus_x_before_restore_v1',
    onRecoveryWarning = null
  }) {
    const records = JSON.parse(rawBackup);
    validateInventory(records, null);
    const current = readStorage(dbKey);
    if (current !== expectedRaw) {
      throw new Error('El inventario cambió en otra pestaña. Recargá antes de recuperar.');
    }
    // Guardar ambos estados antes de reemplazar; esta copia permite recuperarse de una interrupción.
    writeStorage(beforeRestoreKey, current ?? '[]');
    writeStorage(dbKey, rawBackup);
    try {
      writeStorage(recoveryKey, current ?? '[]');
    } catch (e) {
      if (typeof onRecoveryWarning === 'function') {
        onRecoveryWarning('La versión previa permanece en ' + beforeRestoreKey + ': ' + e.message);
      }
    }
    return { records, raw: rawBackup };
  }

  root.NexusInventoryDomain = Object.freeze({
    validateInventory,
    normalizeRecord,
    nextId,
    inventoryStatus,
    runIntegrity,
    commitInventorySnapshot,
    restoreInventorySnapshot
  });
})(globalThis);
