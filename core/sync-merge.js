/* NEXUS-X · Fusión pura de documentos/notas para sincronización Drive (sin red ni DOM). */
(function (root) {
  'use strict';

  function stableHash(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function docIdForPath(path) {
    const clean = String(path || '').trim();
    const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'doc';
    return `${slug}_${stableHash(clean)}`;
  }

  function scopeKeyShort(scopeId) {
    return stableHash(String(scopeId || '/'));
  }

  function manifestFileName(scopeId) {
    return `manifest_${scopeKeyShort(scopeId)}.json`;
  }

  function driveDocFileName(scopeId, docId) {
    return `doc_${scopeKeyShort(scopeId)}_${String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
  }

  function notesFileName(scopeId) {
    return `notes_${scopeKeyShort(scopeId)}.json`;
  }

  function mergeNotesState(localNotes = [], remoteNotes = []) {
    const byId = new Map();
    const ingest = list => {
      for (const item of Array.isArray(list) ? list : []) {
        if (!item || typeof item !== 'object' || !item.id) continue;
        const texto = String(item.texto ?? item.text ?? '').trim();
        const deleted = Boolean(item.deleted);
        if (!texto && !deleted) continue;
        const normalized = {
          id: String(item.id),
          texto,
          text: texto,
          time: String(item.time || '').trim(),
          createdAt: String(item.createdAt || item.updatedAt || new Date().toISOString()),
          updatedAt: String(item.updatedAt || item.createdAt || new Date().toISOString()),
          deleted
        };
        const cur = byId.get(normalized.id);
        if (!cur) {
          byId.set(normalized.id, normalized);
          continue;
        }
        const curMs = parseTimeMs(cur.updatedAt || cur.createdAt);
        const nextMs = parseTimeMs(normalized.updatedAt || normalized.createdAt);
        if (nextMs > curMs || (nextMs === curMs && normalized.deleted && !cur.deleted)) {
          byId.set(normalized.id, normalized);
        }
      }
    };
    ingest(localNotes);
    ingest(remoteNotes);
    return [...byId.values()].sort((a, b) => parseTimeMs(b.updatedAt) - parseTimeMs(a.updatedAt));
  }

  function parseTimeMs(iso) {
    const t = Date.parse(String(iso || ''));
    return Number.isFinite(t) ? t : 0;
  }

  function normalizeSyncDocMeta(doc, prevDoc = null, { scopeId = '', deleted = false, now = new Date().toISOString() } = {}) {
    const path = String(doc?.path || prevDoc?.path || doc?.name || '').trim();
    const docId = String(doc?.docId || prevDoc?.docId || docIdForPath(path));
    const prevVersion = Math.max(0, Math.floor(Number(prevDoc?.version || 0)));
    const incomingVersion = Math.max(0, Math.floor(Number(doc?.version || 0)));
    const nextVersion = Math.max(prevVersion + 1, incomingVersion || 1);
    const updatedAt = String(now);
    const deletedAt = deleted ? String(doc?.deletedAt || updatedAt) : null;
    return {
      ...doc,
      docId,
      path,
      scopeId: String(doc?.scopeId || prevDoc?.scopeId || scopeId || ''),
      version: nextVersion,
      updatedAt,
      deletedAt
    };
  }

  function buildConflictCopy(doc, now = new Date().toISOString()) {
    const stamp = String(now).replace(/[:.]/g, '-').slice(0, 19);
    const baseName = String(doc?.name || doc?.path || 'documento');
    const dot = baseName.lastIndexOf('.');
    const conflictName = dot > 0
      ? `${baseName.slice(0, dot)} (conflicto ${stamp})${baseName.slice(dot)}`
      : `${baseName} (conflicto ${stamp})`;
    const basePath = String(doc?.path || baseName);
    const pDot = basePath.lastIndexOf('.');
    const conflictPath = pDot > 0
      ? `${basePath.slice(0, pDot)}__conflicto_${stamp}${basePath.slice(pDot)}`
      : `${basePath}__conflicto_${stamp}`;
    return {
      ...doc,
      name: conflictName,
      path: conflictPath,
      docId: docIdForPath(conflictPath),
      version: 1,
      updatedAt: now,
      deletedAt: null,
      source: 'Conflicto de sincronización'
    };
  }

  /**
   * Resuelve la fusión determinista entre versión local y remota respetando tombstones (deletedAt)
   * y creando copia de conflicto cuando hubo edición concurrente para evitar pérdida de datos.
   */
  function mergeDocumentState(localDoc, remoteDoc, { now = new Date().toISOString() } = {}) {
    if (!localDoc && !remoteDoc) return { winner: 'none', doc: null, conflictCopy: null };
    if (!localDoc) return { winner: 'remote', doc: remoteDoc, conflictCopy: null };
    if (!remoteDoc) return { winner: 'local', doc: localDoc, conflictCopy: null };

    const localVer = Math.max(0, Math.floor(Number(localDoc.version || 0)));
    const remoteVer = Math.max(0, Math.floor(Number(remoteDoc.version || 0)));
    const localMs = parseTimeMs(localDoc.updatedAt || localDoc.indexedAt);
    const remoteMs = parseTimeMs(remoteDoc.updatedAt || remoteDoc.indexedAt);
    const localDeleted = Boolean(localDoc.deletedAt);
    const remoteDeleted = Boolean(remoteDoc.deletedAt);

    // Mismo estado exacto (misma versión, mismo borrado y mismo contenido/huella)
    const sameContent =
      localDeleted === remoteDeleted &&
      (localDoc.fingerprint && remoteDoc.fingerprint
        ? localDoc.fingerprint === remoteDoc.fingerprint
        : String(localDoc.text || '') === String(remoteDoc.text || ''));
    if (localVer === remoteVer && sameContent) {
      return { winner: 'equal', doc: localMs >= remoteMs ? localDoc : remoteDoc, conflictCopy: null };
    }

    // Regla de tombstones: un borrado con versión >= o más reciente no revive;
    // si hubo edición concurrente en la otra copia no borrada, guardamos copia de conflicto.
    if (localDeleted && remoteDeleted) {
      return { winner: remoteVer > localVer || (remoteVer === localVer && remoteMs > localMs) ? 'remote' : 'local', doc: remoteVer >= localVer ? remoteDoc : localDoc, conflictCopy: null };
    }
    if (localDeleted && !remoteDeleted) {
      if (remoteVer > localVer || (remoteVer === localVer && remoteMs > localMs)) {
        return { winner: 'remote', doc: remoteDoc, conflictCopy: null };
      }
      return { winner: 'local', doc: localDoc, conflictCopy: null };
    }
    if (!localDeleted && remoteDeleted) {
      if (localVer > remoteVer || (localVer === remoteVer && localMs > remoteMs)) {
        // Local editó después del borrado remoto: gana local
        return { winner: 'local', doc: localDoc, conflictCopy: null };
      }
      // Remoto borró con versión >= local: prevalece el tombstone para que no reviva
      return { winner: 'remote', doc: remoteDoc, conflictCopy: null };
    }

    // Ambos activos con contenido diferente
    const concurrentSameVersion = localVer === remoteVer && !sameContent;
    if (remoteVer > localVer) {
      return { winner: 'remote', doc: remoteDoc, conflictCopy: null };
    }
    if (localVer > remoteVer) {
      return { winner: 'local', doc: localDoc, conflictCopy: null };
    }
    // Empate de versión con contenido distinto: gana el más reciente y se guarda copia de conflicto del perdedor
    if (concurrentSameVersion) {
      if (remoteMs > localMs) {
        return {
          winner: 'remote',
          doc: { ...remoteDoc, version: remoteVer + 1 },
          conflictCopy: buildConflictCopy(localDoc, now)
        };
      }
      return {
        winner: 'local',
        doc: { ...localDoc, version: localVer + 1 },
        conflictCopy: buildConflictCopy(remoteDoc, now)
      };
    }
    return { winner: 'local', doc: localDoc, conflictCopy: null };
  }

  function serializeDocForDrive(doc) {
    const clean = {
      docId: doc.docId || docIdForPath(doc.path),
      path: doc.path,
      name: doc.name,
      type: doc.type || '',
      size: Number(doc.size || 0),
      source: doc.source || 'local',
      scopeId: doc.scopeId || '',
      version: Math.max(1, Math.floor(Number(doc.version || 1))),
      updatedAt: doc.updatedAt || doc.indexedAt || new Date().toISOString(),
      deletedAt: doc.deletedAt || null,
      indexedAt: doc.indexedAt || doc.updatedAt || new Date().toISOString(),
      fingerprint: doc.fingerprint || '',
      revision: doc.revision || '',
      mime: doc.mime || '',
      text: doc.deletedAt ? '' : String(doc.text || ''),
      chunks: doc.deletedAt ? [] : (Array.isArray(doc.chunks) ? doc.chunks : []),
      relations: doc.deletedAt ? [] : (Array.isArray(doc.relations) ? doc.relations : [])
    };
    return clean;
  }


  root.NexusSyncMerge = Object.freeze({
    stableHash, docIdForPath, scopeKeyShort, manifestFileName, driveDocFileName, notesFileName,
    mergeNotesState, parseTimeMs, normalizeSyncDocMeta, buildConflictCopy, mergeDocumentState, serializeDocForDrive
  });
})(globalThis);
