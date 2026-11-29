/* NEXUS-X · Módulo de visión local-first (NEXUS Lens: QR/OCR/MobileCLIP) y voz local (Vosk WASM + TTS).
 * Conserva el criterio estricto: nunca afirma identidad química por similitud visual. */
(function (root) {
  'use strict';

  function createLensVoiceModule(ctx) {
    const {
      DOM, $, location, navigator, state, DOC_DB, DOC_STORE,
      writeStorage, removeStorage, toast, showModal, hideModal, saveActivity, fetchTimeout, setView
    } = ctx;

    const { escapeHtml, norm, safeExternalUrl, qrExtractId, normalizeLensNexusCode } = root.NexusSecurityIds;
    const { resolveNaturalCalendarDate, parseNaturalCalendarDraft, cleanCalendarTaskText } = root.NexusCalendarDomain;

    const LENS_EXTERNAL_CACHE_TTL = 30 * 60 * 1000;
    const LENS_EXTERNAL_CACHE_LIMIT = 20;
    const lensExternalCache = new Map();
    const lensExternalPending = new Map();
    let lensLastEmbedding = null;

    // --- NEXUS LENS ---
    async function requestLensCameraPermission({ silent = false } = {}) {
      if (!navigator.mediaDevices?.getUserMedia) {
        const msg = 'La cámara no está disponible. Usá HTTPS o un navegador compatible.';
        if (!silent) toast(msg);
        if ($('#lensStatus')) $('#lensStatus').textContent = msg;
        return false;
      }
      try {
        if (navigator.permissions?.query) {
          try {
            const p = await navigator.permissions.query({ name: 'camera' });
            if (p.state === 'denied') {
              const msg = 'Permiso de cámara bloqueado para NEXUS-X.';
              if (!silent) toast(msg);
              if ($('#lensStatus')) $('#lensStatus').textContent = msg;
              return false;
            }
          } catch {}
        }
        const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        s.getTracks().forEach(t => t.stop());
        if ($('#lensStatus')) $('#lensStatus').textContent = 'Permiso de cámara concedido.';
        return true;
      } catch (e) {
        const msg = e.name === 'NotAllowedError' ? 'Permiso de cámara denegado.'
          : e.name === 'NotFoundError' ? 'No se encontró una cámara.'
          : `No se pudo acceder a la cámara: ${e.message || e}`;
        if (!silent) toast(msg);
        if ($('#lensStatus')) $('#lensStatus').textContent = msg;
        return false;
      }
    }

    async function openLensStream() {
      if (!navigator.mediaDevices?.getUserMedia) return null;
      const devices = await ctx.listCameraDevices();
      ctx.renderCameraChoices(devices, 'lensCameraSelect');
      const labeled = devices.filter(d => d.label);
      const preferred = $('#lensCameraSelect')?.value || [...labeled].sort((a, b) => ctx.cameraLabelScore(b) - ctx.cameraLabelScore(a))[0]?.deviceId || null;
      const constraints = preferred
        ? { video: { deviceId: { exact: preferred }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }
        : { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false };
      return navigator.mediaDevices.getUserMedia(constraints);
    }

    function setLensUiState(kind, label, detail = '') {
      const stateEl = $('#lensState');
      const labelEl = $('#lensStateLabel');
      const detailEl = $('#lensStateDetail');
      const camera = $('#lensCameraState');
      if (stateEl) {
        stateEl.dataset.state = kind;
        labelEl.textContent = label;
        detailEl.textContent = detail;
      }
      if (camera) {
        camera.dataset.state = kind;
        camera.innerHTML = '<i></i>' + escapeHtml(
          kind === 'analyzing' ? 'Analizando captura'
          : kind === 'expanding' ? 'Ampliando evidencia'
          : kind === 'local' ? 'Contexto local listo'
          : kind === 'unavailable' ? 'Servicio externo no disponible'
          : kind === 'offline' ? 'Modo local'
          : state.lensStream ? 'Cámara activa' : 'Cámara detenida'
        );
      }
    }

    function stopLensCamera() {
      if (state.lensStream) {
        state.lensStream.getTracks().forEach(t => t.stop());
        state.lensStream = null;
      }
      const v = $('#lensVideo');
      if (v) v.srcObject = null;
      $('#lensStage')?.classList.add('black');
      if ($('#lensStatus')) $('#lensStatus').textContent = 'Cámara NEXUS LENS detenida.';
      const camera = $('#lensCameraState');
      const hint = $('#lensFrameHint');
      if (camera) { camera.dataset.state = 'offline'; camera.innerHTML = '<i></i>Cámara detenida'; }
      if (hint) hint.textContent = 'Sin imagen seleccionada';
      if (!state.lensLastContext) setLensUiState('offline', 'Modo local · cámara detenida', 'Podés analizar una foto sin iniciar la cámara.');
    }

    async function startLensCamera() {
      if (!navigator.mediaDevices?.getUserMedia) {
        toast('La cámara no está disponible en este navegador/contexto.');
        return false;
      }
      stopLensCamera();
      try {
        setView('lens');
        state.lensStream = await openLensStream();
        const v = $('#lensVideo');
        if (!v) throw new Error('Módulo NEXUS LENS no disponible.');
        v.srcObject = state.lensStream;
        await v.play();
        $('#lensStage')?.classList.remove('black');
        if ($('#lensStatus')) $('#lensStatus').textContent = 'Cámara NEXUS LENS activa · lista para identificar.';
        const camera = $('#lensCameraState');
        const hint = $('#lensFrameHint');
        if (camera) { camera.dataset.state = 'ready'; camera.innerHTML = '<i></i>Cámara activa'; }
        if (hint) hint.textContent = 'Centrar objeto, etiqueta o código';
        if (!state.lensLastContext) {
          setLensUiState(
            navigator.onLine ? 'ready' : 'offline',
            navigator.onLine ? 'Cámara lista · modo local' : 'Modo local · sin conexión',
            navigator.onLine ? 'Apuntá y tocá Analizar para capturar una imagen.' : 'La cámara y las búsquedas locales siguen disponibles.'
          );
        }
        return true;
      } catch (e) {
        stopLensCamera();
        toast('No se pudo iniciar la cámara NEXUS LENS: ' + (e.message || e));
        return false;
      }
    }

    function createLensEvidence({ source, type, value, confidence = 0, local = true, metadata = {}, boundingBox, runtime } = {}) {
      const score = Math.max(0, Math.min(100, Math.round(Number(confidence) || 0)));
      const evidence = {
        source: String(source || 'unknown'),
        type: String(type || 'observation'),
        value: value ?? null,
        confidence: score,
        local: Boolean(local),
        metadata: metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
      };
      const box = boundingBox ?? evidence.metadata.boundingBox;
      const engine = runtime ?? evidence.metadata.runtime;
      if (box != null) evidence.boundingBox = box;
      if (engine) evidence.runtime = String(engine);
      return evidence;
    }

    function mergeLensEvidence(...sets) {
      const out = [];
      const seen = new Set();
      for (const evidence of sets.flat()) {
        if (!evidence) continue;
        const recordId = evidence.metadata?.record?.id || '';
        const path = evidence.value?.path || '';
        const value = typeof evidence.value === 'string'
          ? evidence.value.slice(0, 240)
          : evidence.value?.id || evidence.value?.hypothesis || '';
        const key = [evidence.source, evidence.type, recordId, path, value, evidence.metadata?.match || ''].join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(evidence);
      }
      return out;
    }

    function lensMatchesFromText(records, text) {
      const nq = norm(text || '');
      if (!nq) return [];
      const tokens = [...new Set(nq.split(/[^a-z0-9áéíóúüñ]+/i).filter(t => t.length >= 3))];
      return records.map(r => {
        const fields = [r.id, r.name, r.formula, r.manufacturer, r.model, r.originalPackage, r.presentation, r.notes].map(norm).filter(Boolean);
        const hay = fields.join(' ');
        let score = 0;
        let exactField = false;
        if (r.name && nq.includes(norm(r.name))) { score += 180; exactField = true; }
        if (r.formula && nq.includes(norm(r.formula))) { score += 150; exactField = true; }
        if (r.id && nq.includes(norm(r.id))) { score += 200; exactField = true; }
        if (r.originalPackage && nq.includes(norm(r.originalPackage))) score += 80;
        const nameTokens = norm(r.name).split(/[^a-z0-9áéíóúüñ]+/i).filter(t => t.length >= 3);
        for (const t of nameTokens) if (tokens.includes(t)) score += 24;
        for (const t of tokens) if (t.length >= 5 && hay.includes(t)) score += 4;
        return { r, score, exactField };
      }).filter(x => x.score >= 45).sort((a, b) => b.score - a.score).slice(0, 8);
    }

    async function ensureLensIndexedDocuments() {
      try {
        if (!state.docIndexReady) await ctx.loadCachedDocumentIndex();
        return createLensEvidence({ source: 'indexeddb', type: 'index-state', value: 'ready', confidence: 100, metadata: { database: DOC_DB, store: DOC_STORE, count: state.docs.length } });
      } catch (e) {
        return createLensEvidence({ source: 'indexeddb', type: 'index-state', value: 'unavailable', confidence: 0, metadata: { database: DOC_DB, store: DOC_STORE, error: e.message || String(e) } });
      }
    }

    function searchLensDocuments(query) {
      if (!String(query || '').trim()) return [];
      return ctx.documentSearch(query).slice(0, 8).map(hit => createLensEvidence({
        source: 'indexeddb',
        type: 'document-context',
        value: { name: hit.d.name, path: hit.d.path, excerpt: hit.chunk.slice(0, 700) },
        confidence: Math.min(90, 45 + Number(hit.score || 0)),
        metadata: { path: hit.d.path, score: hit.score, index: hit.index, count: hit.count || 1 }
      }));
    }

    function buildNexusLensContext(evidences, { expanded = false } = {}) {
      const rows = mergeLensEvidence(Array.isArray(evidences) ? evidences.filter(e => e && typeof e === 'object') : []);
      const identities = rows.filter(e => e.type === 'identity' && e.metadata?.record);
      const confirmed = identities.find(e => e.metadata.match === 'exact-code' && e.confidence === 100 && e.local);
      const ocrCode = identities.find(e => e.metadata.match === 'ocr-code' && e.local);
      const ocrText = identities.find(e => e.metadata.match === 'ocr-text' && e.local && e.confidence >= 85);
      const visualReference = identities.find(e => e.metadata.match === 'visual-reference' && e.local);
      const hasLocalVision = rows.some(e => e.source === 'local-vision' && e.type === 'visual-hypothesis');
      const eligible = hasLocalVision ? identities.filter(e => e.metadata.localVision || e.metadata.match === 'exact-code' || e.metadata.match === 'label-agreement') : identities;
      const candidate = confirmed || ocrCode || ocrText || visualReference || eligible.sort((a, b) => Number(b.metadata.localVision === true) - Number(a.metadata.localVision === true) || b.confidence - a.confidence)[0] || null;
      const visual = rows.filter(e => e.type === 'visual-hypothesis');
      const externalInformation = rows.filter(e => e.type === 'external-information');
      const identified = Boolean(ocrCode || ocrText || (candidate?.metadata?.match === 'label-agreement' && candidate.confidence >= 85));
      const status = confirmed ? 'confirmed' : identified ? 'identified' : candidate && !candidate.metadata.localVision ? 'candidate' : visual.length || candidate ? 'hypothesis' : 'unknown';
      const classification = confirmed ? 'confirmed-local' : identified ? 'identified-local' : candidate && !candidate.metadata.localVision ? 'probable-match' : visual.length || candidate ? 'visual-hypothesis' : externalInformation.length ? 'external-information' : 'unresolved';
      const documents = rows.filter(e => e.type === 'document-context');
      const trusted = confirmed || ocrCode || ocrText;
      const trustedRecord = trusted?.metadata?.record;
      const contradictions = [
        ...identities.filter(e => confirmed && e.value.id !== confirmed.value.id).map(e => ({ source: e.source, id: e.value.id, reason: 'Discrepa con el código QR local confirmado' })),
        ...rows.filter(e => !e.local && e.type === 'visual-hypothesis' && trustedRecord).flatMap(e => {
          const claim = [e.value?.hypothesis, ...(e.value?.objects || []), ...(e.value?.formulaCandidates || [])].filter(Boolean).join(' ');
          const conflict = [...state.inventory, ...state.catalog].find(r => r.id !== trustedRecord.id && [r.name, r.formula].filter(Boolean).some(term => norm(term).length >= 3 && norm(claim).includes(norm(term))));
          return conflict ? [{ source: e.source, id: conflict.id, reason: 'Opinión externa contradice evidencia local prioritaria' }] : [];
        }),
        ...rows.filter(e => !e.local && e.type === 'visual-rejection' && trustedRecord && e.value?.rejectedClaims?.length).map(e => ({ source: e.source, id: trustedRecord.id, reason: 'Se descartó una afirmación química externa frente a evidencia local prioritaria' }))
      ];
      const externalRows = rows.filter(e => !e.local);
      return {
        ok: true,
        status,
        classification,
        identity: candidate ? { source: candidate.source, record: candidate.metadata.record, confidence: candidate.confidence, confirmed: Boolean(confirmed) } : null,
        evidences: rows,
        evidenceGroups: {
          contradictions,
          confirmedLocal: confirmed ? [confirmed] : [],
          probableMatches: identities.filter(e => e !== confirmed),
          visualHypotheses: visual,
          externalInformation
        },
        documents,
        local: externalRows.length === 0,
        localFirst: true,
        external: {
          requested: externalRows.length > 0,
          allowed: !confirmed || expanded,
          blocked: Boolean(confirmed && !expanded),
          reason: confirmed && !expanded ? 'Coincidencia exacta de código NEXUS en datos locales.' : 'La evidencia local no produjo una identificación exacta o se solicitó ampliación.'
        }
      };
    }

    function parseLensOcrResult(result) {
      const rows = Array.isArray(result?.lines) ? result.lines : [];
      const evidences = [];
      for (const row of rows) {
        const text = String(typeof row === 'string' ? row : row?.text || '').trim().slice(0, 500);
        if (!text) continue;
        const rawConfidence = Number(row?.confidence) || 0;
        const confidence = Math.max(0, Math.min(100, Math.round(rawConfidence <= 1 ? rawConfidence * 100 : rawConfidence)));
        const metadata = {
          runtime: String(result.runtime || 'PP-OCRv6 Tiny'),
          backend: String(result.backend || 'unknown'),
          boundingBox: Array.isArray(row?.boundingBox) || (row?.boundingBox && typeof row.boundingBox === 'object') ? row.boundingBox : null
        };
        const code = normalizeLensNexusCode(text);
        if (code) {
          evidences.push(createLensEvidence({ source: 'local-ocr', type: 'code-observation', value: code, confidence, metadata: { ...metadata, raw: text } }));
        } else {
          evidences.push(createLensEvidence({ source: 'local-ocr', type: 'text-observation', value: text, confidence, metadata }));
          if (/\b(?:HNO3|H2SO4|HCl|NaOH|NaCl|H3PO4|NH3|CH3COOH)\b/i.test(text) || /\b(?:[A-Z][a-z]?\d*){2,}\b/.test(text)) {
            evidences.push(createLensEvidence({ source: 'local-ocr', type: 'formula-observation', value: text, confidence, metadata }));
          }
        }
      }
      return {
        evidences,
        code: evidences.find(e => e.type === 'code-observation')?.value || '',
        text: evidences.filter(e => e.type === 'text-observation').map(e => e.value).join(' '),
        runtime: String(result?.runtime || 'PP-OCRv6 Tiny'),
        backend: String(result?.backend || 'unknown')
      };
    }

    function resolveLensLocalSignals({ code = '', text = '', textQuality = 0, ocrResult = null, indexEvidence = null, extraEvidence = [], expanded = false } = {}) {
      const evidences = [];
      if (indexEvidence) evidences.push(indexEvidence);
      evidences.push(...extraEvidence);
      const ocr = ocrResult ? parseLensOcrResult(ocrResult) : { evidences: [], code: '', text: '' };
      evidences.push(...ocr.evidences);
      const rawCode = String(code || '').trim();
      const id = rawCode ? qrExtractId(rawCode) : '';
      const ocrId = ocr.code || normalizeLensNexusCode(text);
      if (rawCode) evidences.push(createLensEvidence({ source: 'camera', type: 'code-observation', value: id || rawCode, confidence: 100, metadata: { raw: rawCode, format: 'qr' } }));
      if (text) evidences.push(createLensEvidence({ source: 'camera', type: 'text-hypothesis', value: String(text).slice(0, 2500), confidence: textQuality, metadata: { auxiliary: true } }));
      const observedText = [ocr.text, text].filter(Boolean).join(' ').slice(0, 2500);
      const inventoryExact = id ? state.inventory.find(r => r.id === id) : null;
      if (inventoryExact) {
        evidences.push(createLensEvidence({ source: 'inventory', type: 'identity', value: { id: inventoryExact.id, name: inventoryExact.name, formula: inventoryExact.formula }, confidence: 100, metadata: { match: 'exact-code', record: inventoryExact } }));
      } else if (ocrId) {
        const record = state.inventory.find(r => r.id === ocrId);
        if (record) evidences.push(createLensEvidence({ source: 'inventory', type: 'identity', value: { id: record.id, name: record.name, formula: record.formula }, confidence: 95, metadata: { match: 'ocr-code', record, localOCR: true } }));
      } else {
        for (const hit of lensMatchesFromText(state.inventory, observedText).slice(0, 3)) {
          const observed = ocr.evidences.find(e => e.local && (norm(e.value).includes(norm(hit.r.name)) || (hit.r.formula && norm(e.value).includes(norm(hit.r.formula)))));
          const confidence = Math.min(95, Math.round((observed?.confidence || textQuality) * .7 + Math.min(hit.score, 200) * .12));
          const exactOcr = ocr.evidences.some(e => e.local && e.confidence >= 85 && (norm(e.value).includes(norm(hit.r.name)) || (hit.r.formula && norm(e.value).includes(norm(hit.r.formula)))));
          if (exactOcr && hit.exactField && confidence >= 65) {
            evidences.push(createLensEvidence({ source: 'inventory', type: 'identity', value: { id: hit.r.id, name: hit.r.name, formula: hit.r.formula }, confidence, metadata: { match: 'ocr-text', score: hit.score, record: hit.r, localOCR: true } }));
          }
        }
      }
      const catalogExact = id ? state.catalog.find(r => r.id === id || norm(r.originalNumber) === norm(rawCode)) : null;
      if (catalogExact) {
        evidences.push(createLensEvidence({ source: 'catalog', type: 'identity', value: { id: catalogExact.id, name: catalogExact.name, formula: catalogExact.formula }, confidence: 100, metadata: { match: 'exact-code', record: catalogExact } }));
      } else if (ocrId) {
        const record = state.catalog.find(r => r.id === ocrId);
        if (record) evidences.push(createLensEvidence({ source: 'catalog', type: 'identity', value: { id: record.id, name: record.name, formula: record.formula }, confidence: 95, metadata: { match: 'ocr-code', record, localOCR: true } }));
      } else {
        for (const hit of lensMatchesFromText(state.catalog, observedText).slice(0, 3)) {
          const exactOcr = ocr.evidences.some(e => e.local && e.confidence >= 85 && (norm(e.value).includes(norm(hit.r.name)) || (hit.r.formula && norm(e.value).includes(norm(hit.r.formula)))));
          const evidence = ocr.evidences.find(e => e.local && e.confidence >= 85 && (norm(e.value).includes(norm(hit.r.name)) || (hit.r.formula && norm(e.value).includes(norm(hit.r.formula)))));
          const confidence = Math.min(92, Math.round((evidence?.confidence || textQuality) * .65 + Math.min(hit.score, 200) * .12));
          if (exactOcr && hit.exactField && confidence >= 65) {
            evidences.push(createLensEvidence({ source: 'catalog', type: 'identity', value: { id: hit.r.id, name: hit.r.name, formula: hit.r.formula }, confidence, metadata: { match: 'ocr-text', score: hit.score, record: hit.r, localOCR: true } }));
          }
        }
      }
      const identity = evidences.filter(e => e.type === 'identity').sort((a, b) => b.confidence - a.confidence)[0];
      const query = [id, ocrId, observedText, identity?.metadata?.record?.name, identity?.metadata?.record?.formula].filter(Boolean).join(' ');
      evidences.push(...searchLensDocuments(query));
      return buildNexusLensContext(evidences, { expanded });
    }

    function captureLensFrame(source) {
      const sourceWidth = source?.naturalWidth || source?.videoWidth || source?.width;
      const sourceHeight = source?.naturalHeight || source?.videoHeight || source?.height;
      if (!sourceWidth || !sourceHeight) throw new Error('La imagen no tiene dimensiones válidas.');
      const scale = Math.min(1, 1024 / Math.max(sourceWidth, sourceHeight));
      const canvas = DOM.createElement('canvas');
      canvas.width = Math.max(1, Math.round(sourceWidth * scale));
      canvas.height = Math.max(1, Math.round(sourceHeight * scale));
      canvas.getContext('2d', { willReadFrequently: true }).drawImage(source, 0, 0, canvas.width, canvas.height);
      return canvas;
    }

    function analyzeLensImageQuality(canvas) {
      const sample = DOM.createElement('canvas');
      const scale = Math.min(1, 96 / Math.max(canvas.width, canvas.height));
      sample.width = Math.max(1, Math.round(canvas.width * scale));
      sample.height = Math.max(1, Math.round(canvas.height * scale));
      const ctx2d = sample.getContext('2d', { willReadFrequently: true });
      ctx2d.drawImage(canvas, 0, 0, sample.width, sample.height);
      const data = ctx2d.getImageData(0, 0, sample.width, sample.height).data;
      let lum = 0, lum2 = 0;
      for (let i = 0; i < data.length; i += 4) {
        const l = .299 * data[i] + .587 * data[i + 1] + .114 * data[i + 2];
        lum += l;
        lum2 += l * l;
      }
      const pixels = Math.max(1, data.length / 4);
      const brightness = Math.round(lum / pixels);
      const contrast = Math.round(Math.sqrt(Math.max(0, lum2 / pixels - (lum / pixels) ** 2)));
      const issues = [];
      if (brightness < 28) issues.push('Imagen demasiado oscura');
      if (brightness > 235) issues.push('Imagen sobreexpuesta');
      if (contrast < 18) issues.push('Contraste insuficiente');
      return createLensEvidence({
        source: 'camera',
        type: 'image-quality',
        value: { width: canvas.width, height: canvas.height, brightness, contrast, usable: !issues.length, issues },
        confidence: 100,
        metadata: { capturedOnce: true, imageStored: false, qualityOnly: true }
      });
    }

    function lensImageDataUrl(canvas) { return canvas.toDataURL('image/jpeg', 0.8); }

    async function lensImageFingerprint(dataUrl) {
      const body = String(dataUrl).split(',')[1] || String(dataUrl);
      if (globalThis.crypto?.subtle) {
        const bytes = new TextEncoder().encode(body);
        const hash = await crypto.subtle.digest('SHA-256', bytes);
        return [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, '0')).join('');
      }
      let hash = 2166136261;
      for (let i = 0; i < body.length; i += 97) hash = Math.imul(hash ^ body.charCodeAt(i), 16777619);
      return (hash >>> 0).toString(16);
    }

    function trimLensExternalCache() {
      const now = Date.now();
      for (const [key, item] of lensExternalCache) if (item.expires <= now) lensExternalCache.delete(key);
      while (lensExternalCache.size > LENS_EXTERNAL_CACHE_LIMIT) lensExternalCache.delete(lensExternalCache.keys().next().value);
    }

    async function cachedLensExternal(kind, key, producer) {
      trimLensExternalCache();
      const cacheKey = kind + ':' + key;
      const hit = lensExternalCache.get(cacheKey);
      if (hit) return { ...hit.value, cacheHit: true };
      if (lensExternalPending.has(cacheKey)) return lensExternalPending.get(cacheKey);
      const task = (async () => {
        const value = await producer();
        lensExternalCache.set(cacheKey, { value, expires: Date.now() + LENS_EXTERNAL_CACHE_TTL });
        trimLensExternalCache();
        return { ...value, cacheHit: false };
      })().finally(() => lensExternalPending.delete(cacheKey));
      lensExternalPending.set(cacheKey, task);
      return task;
    }

    function configuredLensVisionProxy() {
      const raw = String(globalThis.NEXUS_CONFIG?.lensVisionProxy || '').trim();
      if (!raw) return '';
      try {
        const url = new URL(raw, location.href);
        if (url.protocol !== 'https:' || url.username || url.password || url.search) return '';
        return url.href;
      } catch {
        return '';
      }
    }

    function parseLensVisionPayload(value) {
      let raw = value;
      if (typeof raw === 'string') {
        const clean = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
        const start = clean.indexOf('{');
        const end = clean.lastIndexOf('}');
        if (start < 0 || end <= start) throw new Error('El proveedor visual no devolvió JSON válido.');
        raw = JSON.parse(clean.slice(start, end + 1));
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Respuesta visual inválida.');
      const list = val => [...(Array.isArray(val) ? val : [])].map(x => String(x || '').trim()).filter(Boolean).slice(0, 12);
      const categories = new Set(['reactivo', 'frasco', 'instrumental', 'equipo', 'componente', 'codigo', 'formula', 'etiqueta', 'pictograma', 'objeto-general', 'desconocido']);
      return {
        category: categories.has(raw.category) ? raw.category : 'desconocido',
        hypothesis: String(raw.hypothesis || '').trim().slice(0, 300),
        confidence: Math.max(0, Math.min(100, Math.round(Number(raw.confidence) || 0))),
        objects: list(raw.objects),
        visibleText: list(raw.visibleText),
        formulaCandidates: list(raw.formulaCandidates),
        codes: list(raw.codes),
        pictograms: list(raw.pictograms),
        manufacturer: String(raw.manufacturer || '').trim().slice(0, 160),
        model: String(raw.model || '').trim().slice(0, 160),
        observableEvidence: list(raw.observableEvidence),
        limitations: list(raw.limitations)
      };
    }

    function lensVisionPrompt() {
      return 'Actuás como SEGUNDA OPINIÓN visual de NEXUS LENS sobre UNA fotografía. Devolvé exclusivamente JSON válido, sin markdown, con: category (reactivo|frasco|instrumental|equipo|componente|codigo|formula|etiqueta|pictograma|objeto-general|desconocido), hypothesis, confidence (0-100), objects[], visibleText[], formulaCandidates[], codes[], pictograms[], manufacturer, model, observableEvidence[], limitations[]. REGLAS ESTRICTAS: hypothesis describe únicamente la CLASE DE OBJETO visible, nunca la identidad química, composición, concentración o contenido. No infieras ingredientes por color, envase, marca, forma o contexto. Si leés texto de una etiqueta, copialo literalmente sólo en visibleText y/o formulaCandidates; no lo conviertas por sí solo en identidad. Si el objeto está fuera del dominio de laboratorio o la evidencia es insuficiente, category debe ser desconocido y confidence bajo. No completes huecos creativamente. Un pictograma sólo se informa si está claramente visible.';
    }

    function lensContextForProvider(context) {
      const local = (context.evidenceGroups?.probableMatches || []).slice(0, 4).map(e => ({ source: e.source, id: e.metadata?.record?.id, name: e.metadata?.record?.name, formula: e.metadata?.record?.formula, confidence: e.confidence }));
      const localVisual = (context.evidenceGroups?.visualHypotheses || []).find(e => e.local);
      const documents = (context.documents || []).slice(0, 4).map(e => ({ name: e.value?.name, excerpt: e.value?.excerpt?.slice(0, 240) }));
      return JSON.stringify({
        localVisual: localVisual ? { hypothesis: localVisual.value?.hypothesis, category: localVisual.value?.category, confidence: localVisual.confidence } : null,
        localCandidates: local,
        documents,
        rules: [
          'La evidencia local tiene prioridad.',
          'No confirmar sustancias químicas por apariencia.',
          'Si no hay evidencia suficiente responder desconocido.',
          'Tu función es contrastar, no reemplazar, la decisión local.'
        ]
      });
    }

    function getLensVisionProvider() {
      const proxy = configuredLensVisionProxy();
      if (proxy) {
        return {
          id: 'secure-proxy',
          async analyze({ imageDataUrl, context }) {
            const response = await fetchTimeout(proxy, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ task: 'nexus-lens-lab-v1', image: imageDataUrl, context, prompt: lensVisionPrompt() })
            }, 25000);
            if (!response.ok) throw new Error('Proxy visual HTTP ' + response.status);
            const data = await response.json();
            return { analysis: parseLensVisionPayload(data.analysis ?? data), model: String(data.model || 'proxy'), provider: 'secure-proxy' };
          }
        };
      }
      if (ctx.isOpenRouterConnected?.() && typeof ctx.analyzeImageWithOpenRouter === 'function') {
        return {
          id: 'openrouter-vision',
          async analyze({ imageDataUrl, ocrText = '', context = '' }) {
            const res = await ctx.analyzeImageWithOpenRouter({ imageDataUrl, ocrText, localContext: context });
            if (!res.ok) {
              const err = new Error(res.error || 'Visión multimodal OpenRouter no disponible');
              err.fallbackToLocal = true;
              throw err;
            }
            return { analysis: res.analysis, model: res.model, provider: 'openrouter-vision', multimodal: true };
          }
        };
      }
      return null;
    }

    function lensProviderChemicalClaim(text) {
      const q = norm(text || '');
      if (!q) return false;
      if (/\b(acido|hidroxido|fosfato|nitrato|sulfato|cloruro|carbonato|oxido|peroxido|hipoclorito|amonio|amoniaco|acetona|etanol|metanol)\b/.test(q)) return true;
      const records = [...state.inventory, ...state.catalog].filter(r => String(r.formula || '').trim());
      return records.some(r => {
        const name = norm(r.name);
        const formula = norm(r.formula);
        return Boolean((name && name.length >= 4 && q.includes(name)) || (formula && formula.length >= 2 && q.includes(formula)));
      });
    }

    function sanitizeLensProviderAnalysis(raw) {
      const analysis = {
        ...raw,
        objects: [...(raw.objects || [])],
        visibleText: [...(raw.visibleText || [])],
        formulaCandidates: [...(raw.formulaCandidates || [])],
        limitations: [...(raw.limitations || [])]
      };
      const generatedClaim = [analysis.hypothesis, ...analysis.objects].filter(Boolean).join(' ');
      if (lensProviderChemicalClaim(generatedClaim)) {
        analysis.rejectedClaims = [analysis.hypothesis, ...analysis.objects].filter(item => lensProviderChemicalClaim(item)).slice(0, 8);
        analysis.limitations = [...analysis.limitations, 'NEXUS descartó una identidad química inferida sólo por imagen.'];
        analysis.hypothesis = (analysis.category === 'frasco' || analysis.category === 'reactivo')
          ? 'Frasco o recipiente de laboratorio'
          : (analysis.objects.find(item => !lensProviderChemicalClaim(item)) || 'Objeto de laboratorio no confirmado');
        analysis.objects = analysis.objects.filter(item => !lensProviderChemicalClaim(item));
        analysis.confidence = Math.min(49, analysis.confidence);
      }
      analysis.uncertain = analysis.category === 'desconocido' || analysis.confidence < 55;
      return analysis;
    }

    function lensVisionEvidence(providerResult) {
      const analysis = providerResult.analysis;
      if (analysis.uncertain) {
        return [createLensEvidence({
          source: providerResult.provider,
          type: 'visual-rejection',
          value: { hypothesis: analysis.hypothesis || '', category: analysis.category, reason: 'provider-uncertain', rejectedClaims: analysis.rejectedClaims || [] },
          confidence: analysis.confidence,
          local: false,
          metadata: { tier: 'second-opinion', model: providerResult.model, cacheHit: Boolean(providerResult.cacheHit), chemicalCertainty: false }
        })];
      }
      const evidence = [createLensEvidence({
        source: providerResult.provider,
        type: 'visual-hypothesis',
        value: analysis,
        confidence: Math.min(85, analysis.confidence),
        local: false,
        metadata: { tier: 'second-opinion', model: providerResult.model, cacheHit: Boolean(providerResult.cacheHit), chemicalCertainty: false }
      })];
      for (const pictogram of analysis.pictograms) {
        evidence.push(createLensEvidence({
          source: providerResult.provider,
          type: 'pictogram-observation',
          value: pictogram,
          confidence: Math.min(80, analysis.confidence),
          local: false,
          metadata: { visibleOnly: true, chemicalCertainty: false }
        }));
      }
      return evidence;
    }

    function lensVisionQuery(analysis) {
      return [analysis.hypothesis, ...analysis.objects, analysis.manufacturer, analysis.model].filter(Boolean).join(' ').slice(0, 600);
    }

    function fuseLensVisualContext(localContext, providerResult, { expanded = false } = {}) {
      const analysis = sanitizeLensProviderAnalysis(providerResult.analysis);
      const safeResult = { ...providerResult, analysis };
      const query = lensVisionQuery(analysis);
      const evidence = mergeLensEvidence(localContext.evidences, lensVisionEvidence(safeResult));
      // Internet sólo aporta una segunda opinión visual y contexto documental.
      // Nunca convierte una respuesta generativa en identidad de inventario/catálogo.
      if (query && !analysis.uncertain) evidence.push(...searchLensDocuments(query));
      return buildNexusLensContext(evidence, { expanded });
    }

    function buildLensExternalQuery(context, analysis) {
      const record = context.identity?.record;
      return [record?.name, record?.formula, analysis ? lensVisionQuery(analysis) : '', context.evidences.find(e => e.type === 'code-observation')?.value].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 420);
    }

    function shouldSearchLensWeb(context, { expanded = false } = {}) {
      return expanded || (context.status !== 'confirmed' && context.evidenceGroups.visualHypotheses.some(e => e.value?.hypothesis || e.value?.objects?.length));
    }

    async function searchLensExternalEvidence(query) {
      if (!query || !state.web || !navigator.onLine) return [];
      const key = norm(query);
      const result = await cachedLensExternal('web', key, () => ctx.searchWebSources(query));
      return (result.results || []).slice(0, 6).map(item => createLensEvidence({
        source: 'web:' + String(result.provider || 'search'),
        type: 'external-information',
        value: { title: item.title, snippet: item.snippet, url: safeExternalUrl(item.url) },
        confidence: 40,
        local: false,
        metadata: { provider: result.provider, cacheHit: Boolean(result.cacheHit), identityClaim: false }
      }));
    }

    async function decodeLensCode(source) {
      const w = source?.naturalWidth || source?.videoWidth || source?.width;
      const h = source?.naturalHeight || source?.videoHeight || source?.height;
      if (!w || !h) return '';
      const canvas = DOM.createElement('canvas');
      const scale = Math.min(1, 1600 / Math.max(w, h));
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
      ctx2d.drawImage(source, 0, 0, canvas.width, canvas.height);
      if ('BarcodeDetector' in window) {
        try {
          const codes = await new BarcodeDetector({ formats: ['qr_code'] }).detect(canvas);
          if (codes[0]?.rawValue) return codes[0].rawValue;
        } catch {}
      }
      await ctx.loadQrFallback();
      const image = ctx2d.getImageData(0, 0, canvas.width, canvas.height);
      return window.jsQR?.(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })?.data || '';
    }

    function lensVisualEvidence(context) {
      const rows = context?.evidenceGroups?.visualHypotheses || [];
      return (rows.find(e => e.local) || rows[0])?.value || null;
    }

    function lensContextQuery(context = state.lensLastContext) {
      const record = context?.identity?.record;
      const visual = lensVisualEvidence(context);
      const code = context?.evidences?.find(e => e.type === 'code-observation')?.value;
      return [record?.id, record?.name, record?.formula, visual?.hypothesis, ...(visual?.objects || []), ...(visual?.visibleText || []), ...(visual?.formulaCandidates || []), code].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 420);
    }

    function lensSetContextActions(context) {
      const query = lensContextQuery(context);
      const record = context?.identity?.record;
      const inventoryRecord = record && state.inventory.some(r => r.id === record.id);
      const hasDocs = Boolean(context?.documents?.length);
      for (const [id, enabled] of [
        ['lensSearchBtn', Boolean(query)],
        ['lensInventoryBtn', Boolean(record || query)],
        ['lensDocumentsBtn', hasDocs || Boolean(query)],
        ['lensInternetBtn', Boolean(query)],
        ['lensFichaBtn', Boolean(inventoryRecord)]
      ]) {
        const button = $('#' + id);
        if (button) button.disabled = !enabled;
      }
    }

    function lensStateFromContext(context) {
      if (context.status === 'confirmed') return ['local', 'CONFIRMADO LOCALMENTE', 'Código NEXUS confirmado contra datos locales.'];
      if (context.status === 'identified') return ['local', 'IDENTIFICADO · etiqueta y datos locales', 'Verificá etiqueta/QR antes de manipular.'];
      const quality = context.evidences?.find(e => e.type === 'image-quality');
      if (context.status === 'unknown' && quality?.value?.usable === false) return ['empty', 'Captura inutilizable', quality.value.issues.join('. ') + '. Volvé a capturar la imagen.'];
      const unavailable = context.evidences?.some(e => e.type === 'provider-status' && e.value === 'unavailable');
      if (unavailable) return ['unavailable', 'Servicio externo no disponible', 'NEXUS conserva los resultados locales y no bloquea la operación.'];
      if (context.status === 'candidate') return ['local', 'Coincidencia local probable', 'Requiere verificación física antes de usar el material.'];
      if (context.status === 'hypothesis') {
        const visualRows = context.evidenceGroups?.visualHypotheses || [];
        const hasLocal = visualRows.some(e => e.local);
        return hasLocal
          ? ['hypothesis', 'Hipótesis visual local', 'La imagen aporta una propuesta; no confirma una identidad química.']
          : ['hypothesis', 'Hipótesis externa · NO CONFIRMADA', 'Un proveedor externo aporta una segunda opinión visual; no confirma identidad ni composición.'];
      }
      const rejected = context.evidences?.find(e => e.type === 'visual-rejection');
      if (context.status === 'unknown' && rejected) return ['empty', 'Sin evidencia suficiente', 'NEXUS rechazó la mejor coincidencia en lugar de inventar una identificación.'];
      const localError = context.evidences?.find(e => e.type === 'local-engine-status' || e.type === 'local-ocr-status');
      if (localError) return ['offline', 'Modelo local no disponible', localError.metadata.error];
      if (!navigator.onLine) return ['offline', 'Modo local · sin coincidencia suficiente', 'Ajustá el encuadre a un objeto soportado y volvé a analizar.'];
      const providerState = context.evidences?.find(e => e.type === 'provider-status' && ['not-configured', 'disabled'].includes(e.value));
      if (providerState) return ['unavailable', providerState.value === 'not-configured' ? 'Reconocimiento visual externo no configurado' : 'Reconocimiento visual externo desactivado', 'QR y conocimiento local siguen disponibles.'];
      return ['empty', 'Sin coincidencias', 'No se encontró evidencia suficiente para identificar el objeto.'];
    }

    function renderLensResult(result) {
      const box = $('#lensResult');
      const evidence = $('#lensEvidence');
      if (!box || !evidence) return;
      const record = result.identity?.record || null;
      const visual = lensVisualEvidence(result);
      const external = result.evidenceGroups?.externalInformation || [];
      const title = result.status === 'confirmed' ? 'CONFIRMADO LOCALMENTE'
        : result.status === 'identified' ? 'IDENTIFICADO'
        : result.status === 'candidate' ? 'Identificación propuesta'
        : result.status === 'hypothesis' ? 'HIPÓTESIS VISUAL' : 'Sin identificación';
      const proposal = record?.name || visual?.hypothesis || visual?.category || 'No se pudo proponer un objeto';
      const origin = result.status === 'confirmed' ? 'Coincidencia exacta de código NEXUS'
        : record ? `${result.identity?.source || 'local'} · coincidencia contextual`
        : visual ? 'Visión multimodal · hipótesis visual'
        : 'Sin identidad local; la calidad de imagen no identifica objetos';
      const confidence = record ? result.identity?.confidence : visual?.confidence || 0;
      const sourceHtml = external.length
        ? `<div class="lens-source-list"><strong class="muted">Fuentes externas</strong>${external.slice(0, 4).map(e => {
          const value = e.value || {};
          const url = safeExternalUrl(value.url);
          return `<div class="lens-source"><strong>${escapeHtml(value.title || e.source)}</strong>${value.snippet ? `<div>${escapeHtml(value.snippet).slice(0, 230)}</div>` : ''}${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Abrir fuente</a>` : ''}</div>`;
        }).join('')}</div>`
        : '';
      const visualScore = result.evidences.some(e => e.metadata?.scoreKind === 'cosine-similarity') && result.status === 'hypothesis';
      const usedLocalFallback = result.evidences.some(e => e.type === 'provider-status' && ['unavailable', 'not-configured', 'offline-fallback'].includes(e.value));
      const richDesc = visual?.description ? `<p style="margin:8px 0 4px;font-size:13px">${escapeHtml(visual.description)}</p>` : '';
      const richDetails = visual?.details ? `<div class="muted" style="font-size:12px;margin-bottom:6px">${escapeHtml(visual.details)}</div>` : '';
      const tagsHtml = Array.isArray(visual?.tags) && visual.tags.length
        ? `<div class="lens-meta" style="margin-top:6px">${visual.tags.slice(0, 6).map(t => `<span class="badge">${escapeHtml(t)}</span>`).join('')}</div>`
        : '';
      const warningsHtml = Array.isArray(visual?.safetyWarnings) && visual.safetyWarnings.length
        ? `<div class="notice warn section">${visual.safetyWarnings.map(w => escapeHtml(w)).join(' · ')}</div>`
        : '';
      const fallbackBadge = usedLocalFallback
        ? '<span class="badge warn">Análisis local sin conexión</span>'
        : '';
      const quickActionsHtml = (record || visual)
        ? '<div class="toolbar section"><button class="btn teal" id="lensAskAiBtn" type="button">✦ Seguir preguntando a NEXUS IA</button><button class="btn" id="lensSaveNoteBtn" type="button">＋ Guardar como nota</button></div>'
        : '';
      box.innerHTML = `<div class="badge ${result.status === 'confirmed' ? 'ok' : result.status === 'unknown' ? 'warn' : ''}">${escapeHtml(title)}</div><h3 class="lens-proposal">${escapeHtml(proposal)}</h3><div class="muted">${escapeHtml(origin)}</div>${richDesc}${richDetails}${tagsHtml}${warningsHtml}<div class="footer-note">${record?.location ? 'Ubicación: ' + escapeHtml(record.location) + ' · ' : ''}${result.evidences.filter(e => e.source === 'inventory' && e.type === 'identity').length} coincidencias de inventario · ${result.evidences.filter(e => e.source === 'catalog' && e.type === 'identity').length} de catálogo · ${result.documents.length} documentos</div><div class="lens-meta"><span class="badge">${visualScore ? 'Similitud visual · no es probabilidad calibrada' : 'Confianza ' + escapeHtml(String(confidence || 0)) + '%'}</span><span class="badge ${result.local ? 'ok' : 'warn'}">${result.local ? 'Evidencia local' : 'Visión multimodal'}</span>${fallbackBadge}${record?.id ? `<span class="badge">${escapeHtml(record.id)}</span>` : ''}</div>${quickActionsHtml}${record ? `<div class="footer-note">${result.status === 'confirmed' ? 'La identidad proviene de un código NEXUS exacto.' : 'No usar como confirmación química: verificá envase, etiqueta y ficha de seguridad.'}</div>` : visual ? `<div class="footer-note">La visión identifica rasgos visibles, no el contenido ni la composición del material.</div>` : '<div class="footer-note">Podés ajustar el encuadre, buscar un código o consultar los datos locales.</div>'}${sourceHtml}`;
      const askAiBtn = $('#lensAskAiBtn');
      if (askAiBtn) {
        askAiBtn.onclick = () => {
          setView('ai');
          const inp = $('#aiInput');
          if (inp) {
            inp.value = `Contame más detalles sobre: ${proposal}`;
            inp.focus();
          }
        };
      }
      const saveNoteBtn = $('#lensSaveNoteBtn');
      if (saveNoteBtn) {
        saveNoteBtn.onclick = () => {
          const summary = [proposal, visual?.description || ''].filter(Boolean).join(' — ').slice(0, 240);
          ctx.executeAssistantAction?.({ action: 'create_note', text: summary }, { speak: false, origin: 'ui' })
            .then(r => toast(r?.ok ? `Anotado: ${proposal}` : (r?.error || 'No se pudo guardar la nota.')));
        };
      }
      evidence.innerHTML = '<h3>Origen de la evidencia</h3>' + result.evidences.map(e => `<div class="result-card"><strong>${escapeHtml(e.source)} · ${escapeHtml(e.type)}</strong><div class="muted">${e.local ? 'local' : 'externa'} · ${e.metadata?.scoreKind === 'cosine-similarity' ? 'similitud no calibrada' : 'confianza ' + escapeHtml(String(e.confidence ?? 0)) + '%'}</div><div>${escapeHtml(typeof e.value === 'string' ? e.value : JSON.stringify(e.value))}</div></div>`).join('');
      const selected = $('#lensSelectedObject');
      const frameHint = $('#lensFrameHint');
      if (selected) selected.textContent = record?.name || visual?.hypothesis || 'Sin objeto confirmado';
      if (frameHint) frameHint.textContent = result.status === 'confirmed' ? 'Código local confirmado' : result.status === 'candidate' ? 'Coincidencia local' : result.status === 'hypothesis' ? 'Hipótesis visual' : 'Sin coincidencia';
      const [kind, label, detail] = lensStateFromContext(result);
      setLensUiState(kind, label, detail);
      lensSetContextActions(result);
    }

    function lensSearchInNexus() { const query = lensContextQuery(); if (query) return ctx.executeAssistantAction({ action: 'research', query }, { speak: false }); }
    async function lensOpenInventory() { const context = state.lensLastContext; const query = context?.identity?.record?.id || lensContextQuery(context); if (!query) return; return ctx.executeAssistantAction({ action: 'search_inventory', query }, { speak: false }); }
    async function lensOpenDocuments() { const context = state.lensLastContext; const query = lensContextQuery(context); if (!query) return; return ctx.executeAssistantAction({ action: 'search_documents', query }, { speak: false }); }
    function lensOpenFicha() { const record = state.lensLastContext?.identity?.record; if (record && state.inventory.some(r => r.id === record.id)) return ctx.executeAssistantAction({ action: 'open_item', query: record.id }, { speak: false }); }

    function finalizeLensContext(context, label) {
      state.lensLastContext = context;
      renderLensResult(context);
      saveActivity(`NEXUS LENS analizó ${label}: ${context.status}`);
      return context;
    }

    async function lensInvestigateInternet() {
      const context = state.lensLastContext;
      const query = lensContextQuery(context);
      if (!context || !query) return;
      if (!navigator.onLine) { setLensUiState('offline', 'Modo local · sin conexión', 'Internet no está disponible; el contexto local sigue abierto.'); return; }
      if (!state.web) { setLensUiState('ready', 'Internet OFF', 'Activá Internet con el interruptor para ampliar.'); return; }
      setLensUiState('expanding', 'Ampliando con Internet', 'Buscando información adicional sin reemplazar la evidencia local.');
      try {
        const external = await searchLensExternalEvidence(query);
        const next = buildNexusLensContext([...context.evidences, ...external], { expanded: true });
        if (!external.length) next.evidences.push(createLensEvidence({ source: 'web', type: 'provider-status', value: 'unavailable', confidence: 0, local: false, metadata: { reason: 'Sin resultados externos' } }));
        finalizeLensContext(buildNexusLensContext(next.evidences, { expanded: true }), 'ampliación web');
      } catch (e) {
        const next = buildNexusLensContext([...context.evidences, createLensEvidence({ source: 'web', type: 'provider-status', value: 'unavailable', confidence: 0, local: false, metadata: { error: e.message || String(e) } })], { expanded: true });
        finalizeLensContext(next, 'ampliación web');
      }
    }

    async function identifyLensCode(code, { render = true } = {}) {
      const indexEvidence = await ensureLensIndexedDocuments();
      const context = resolveLensLocalSignals({ code, indexEvidence });
      if (render) { setView('lens'); finalizeLensContext(context, 'código manual'); }
      return context;
    }

    function fuseLensLocalVision(context, result) {
      const best = result.candidates?.[0];
      const evidence = [...context.evidences];
      evidence.push(createLensEvidence({
        source: 'local-vision',
        type: 'runtime-status',
        value: result.accepted ? 'inference-complete' : 'rejected',
        metadata: { runtime: result.backend, model: result.model, durationMs: result.durationMs, margin: result.margin, rejectGap: result.rejectGap, multiView: result.multiView || null, rejectionReason: result.rejectionReason || '' }
      }));
      if (!result.accepted && best) {
        evidence.push(createLensEvidence({
          source: 'local-vision',
          type: 'visual-rejection',
          value: { candidate: best.label, similarity: best.similarity, reason: result.rejectionReason || 'insufficient-evidence' },
          confidence: Math.round(best.similarity * 100),
          metadata: { scoreKind: 'cosine-similarity', calibratedProbability: false, chemicalCertainty: false }
        }));
      }
      if (result.accepted && best) {
        const analysis = {
          hypothesis: best.label,
          category: best.group,
          objects: [best.label],
          confidence: Math.round(best.similarity * 100),
          visibleText: [],
          formulaCandidates: [],
          codes: [],
          pictograms: []
        };
        evidence.push(createLensEvidence({
          source: 'local-vision',
          type: 'visual-hypothesis',
          value: analysis,
          confidence: analysis.confidence,
          metadata: { model: result.model, runtime: result.backend, scoreKind: 'cosine-similarity', calibratedProbability: false, multiView: result.multiView || null, chemicalCertainty: false, localVision: true, candidates: result.candidates }
        }));
        // Una clase visual de recipiente químico NO identifica su contenido.
        if (!best.chemicalContainer) {
          for (const [source, records] of [['inventory', state.inventory], ['catalog', state.catalog]]) {
            for (const hit of lensMatchesFromText(records, best.label).slice(0, 3)) {
              evidence.push(createLensEvidence({
                source,
                type: 'identity',
                value: { id: hit.r.id, name: hit.r.name, formula: hit.r.formula },
                confidence: Math.min(80, analysis.confidence),
                metadata: { match: 'visual-category', record: hit.r, localVision: true, chemicalCertainty: false }
              }));
            }
          }
        }
        evidence.push(...searchLensDocuments(best.label));
      }
      for (const ref of result.references || []) {
        const record = state.inventory.find(r => r.id === ref.recordId);
        if (!record) continue;
        evidence.push(createLensEvidence({
          source: 'visual-reference',
          type: 'identity',
          value: { id: record.id, name: record.name },
          confidence: Math.min(90, Math.round(ref.similarity * 100)),
          metadata: { record, match: 'visual-reference', localVision: true, chemicalCertainty: false }
        }));
        evidence.push(...searchLensDocuments(record.name));
      }
      return buildNexusLensContext(evidence);
    }

    async function saveLensVisualReference() {
      const id = $('#lensReferenceRecord').value;
      const record = state.inventory.find(r => r.id === id);
      if (!record || !lensLastEmbedding) return;
      try {
        await globalThis.NexusOffline.saveReference({ recordId: id, label: record.name, embedding: lensLastEmbedding });
        toast('Referencia visual guardada localmente. El inventario no se modificó.');
      } catch (error) {
        toast(error.message);
      }
    }

    async function runNexusLensPipeline(source, label = 'imagen', { expand = false } = {}) {
      if (state.lensBusy) return { ok: false, error: 'NEXUS LENS ya está analizando una imagen.' };
      state.lensBusy = true;
      setLensUiState('analyzing', 'Analizando localmente', 'Comprobando captura y código NEXUS antes de usar servicios externos.');
      try {
        const frame = captureLensFrame(source);
        const quality = analyzeLensImageQuality(frame);
        const raw = await decodeLensCode(frame);
        const indexEvidence = await ensureLensIndexedDocuments();
        let ocrResult = null;
        let ocrFailure = null;
        if (!raw && quality.value.usable) {
          if (typeof globalThis.NexusOffline?.recognizeText !== 'function') {
            ocrFailure = 'Runtime PP-OCRv6 Tiny no disponible; Lens continúa sin afirmar lectura OCR.';
          } else {
            try { ocrResult = await globalThis.NexusOffline.recognizeText(frame); }
            catch (error) { ocrFailure = error.message || String(error); }
          }
        }
        let context = resolveLensLocalSignals({
          code: raw,
          ocrResult,
          indexEvidence,
          extraEvidence: [
            quality,
            ...(ocrFailure ? [createLensEvidence({ source: 'local-ocr', type: 'local-ocr-status', value: 'unavailable', metadata: { runtime: 'PP-OCRv6 Tiny', error: ocrFailure } })] : [])
          ],
          expanded: expand
        });
        lensLastEmbedding = null;
        $('#lensSaveReferenceBtn').disabled = true;
        if (context.status !== 'confirmed' && globalThis.NexusOffline) {
          setLensUiState('analyzing', 'Detectando categoría localmente', 'Modelo visual real · una captura · sin enviar imágenes.');
          try {
            const localVision = await globalThis.NexusOffline.analyze(frame);
            context = fuseLensLocalVision(context, localVision);
            lensLastEmbedding = localVision.embedding;
            $('#lensReferenceRecord').innerHTML = '<option value="">Asociar captura con un registro…</option>' + state.inventory.map(r => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.id + ' · ' + r.name)}</option>`).join('');
            $('#lensSaveReferenceBtn').disabled = false;
          } catch (error) {
            context = buildNexusLensContext([...context.evidences, createLensEvidence({ source: 'local-vision', type: 'local-engine-status', value: 'unavailable', metadata: { error: error.message } })]);
          }
        }
        // Publish local evidence before any optional external work starts.
        state.lensLastContext = context;
        renderLensResult(context);
        if (context.status === 'confirmed' && !expand) return finalizeLensContext(context, label);
        let analysis = null;
        const provider = getLensVisionProvider();
        const detectedOcrText = ocrResult?.text || '';
        if (!provider || !state.web || !navigator.onLine) {
          const reason = !state.web || !navigator.onLine
            ? 'Análisis local sin conexión (Internet OFF o dispositivo offline).'
            : 'Análisis local sin conexión (OpenRouter no conectado en Ajustes).';
          context = buildNexusLensContext([...context.evidences, createLensEvidence({ source: 'vision', type: 'provider-status', value: !state.web || !navigator.onLine ? 'offline-fallback' : 'not-configured', metadata: { message: reason } })], { expanded: expand });
        } else if (quality.value.usable) {
          setLensUiState('expanding', 'Analizando imagen con visión multimodal', 'Se envía una única fotografía comprimida (≤1024 px) a OpenRouter Vision.');
          const imageDataUrl = lensImageDataUrl(frame);
          const fingerprint = await lensImageFingerprint(imageDataUrl);
          try {
            const result = await cachedLensExternal('vision', provider.id + ':' + fingerprint, () => provider.analyze({ imageDataUrl, ocrText: detectedOcrText, context: lensContextForProvider(context) }));
            analysis = result.multimodal ? result.analysis : parseLensVisionPayload(result.analysis);
            if (result.multimodal && analysis?.title) {
              const sanitized = sanitizeLensProviderAnalysis(analysis);
              const richVisual = {
                ...sanitized,
                title: sanitized.hypothesis || analysis.title,
                description: analysis.description || '',
                details: analysis.details || '',
                tags: analysis.tags || [],
                safetyWarnings: analysis.safetyWarnings || []
              };
              const visEv = createLensEvidence({
                source: result.provider || provider.id,
                type: 'visual-hypothesis',
                value: richVisual,
                confidence: richVisual.confidence,
                local: false,
                metadata: { model: result.model, multimodal: true }
              });
              context = buildNexusLensContext([...context.evidences, visEv], { expanded: expand });
            } else if (lensVisionQuery(analysis)) {
              context = fuseLensVisualContext(context, { ...result, analysis, provider: result.provider || provider.id }, { expanded: expand });
            }
          } catch (e) {
            context = buildNexusLensContext([...context.evidences, createLensEvidence({ source: provider.id, type: 'provider-status', value: 'unavailable', confidence: 0, local: false, metadata: { error: e.message || String(e), fallback: 'local' } })], { expanded: expand });
          }
        }
        const externalQuery = buildLensExternalQuery(context, analysis);
        if (state.web && navigator.onLine && shouldSearchLensWeb(context, { expanded: expand }) && externalQuery) {
          setLensUiState('expanding', 'Ampliando con Internet', 'Buscando información a partir de la evidencia identificada.');
          try {
            const webEvidence = await searchLensExternalEvidence(externalQuery);
            context = buildNexusLensContext([...context.evidences, ...webEvidence], { expanded: expand });
          } catch (e) {
            context = buildNexusLensContext([...context.evidences, createLensEvidence({ source: 'web', type: 'provider-status', value: 'unavailable', confidence: 0, local: false, metadata: { error: e.message || String(e) } })], { expanded: expand });
          }
        }
        return finalizeLensContext(context, label);
      } catch (e) {
        const message = e.message || String(e);
        setLensUiState('unavailable', 'No se pudo completar el análisis', 'La cámara y las funciones locales siguen disponibles.');
        if ($('#lensStatus')) $('#lensStatus').textContent = 'NEXUS LENS no pudo completar el análisis.';
        toast('NEXUS LENS: ' + message);
        return { ok: false, error: message };
      } finally {
        state.lensBusy = false;
      }
    }

    async function analyzeCurrentLensCamera(options = {}) {
      const v = $('#lensVideo');
      if (!v || !state.lensStream || v.readyState < 2) {
        toast('Primero concedé el permiso e iniciá la cámara NEXUS LENS.');
        return { ok: false, error: 'Cámara NEXUS LENS no iniciada' };
      }
      return runNexusLensPipeline(v, 'cámara', options);
    }

    async function analyzeLensImageFile(file, options = {}) {
      if (!file) return { ok: false, error: 'No se recibió una imagen.' };
      const url = URL.createObjectURL(file);
      try {
        const image = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error('No se pudo abrir la imagen.'));
          img.src = url;
        });
        return await runNexusLensPipeline(image, file.name, options);
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    // --- VOZ LOCAL (Vosk WASM + TTS) ---
    const VOICE_WAKE = /\b(?:(?:che|oye|ey|hola)\s+)?(?:nexus(?:[- ]?x)?|nexo|nexos)\b/i;
    let voiceRecognition = null;
    let voiceListening = false;
    let voiceMonitoring = false;
    let voiceSpeaking = false;
    let voiceAwaitingCommand = false;
    let voiceWakeTimer = null;
    let voiceRestartTimer = null;
    let voicePendingIntent = null;
    let voicePendingTimer = null;
    let voiceCommandQueue = Promise.resolve();
    let voiceEngineMode = 'none';
    let voiceSessionEpoch = 0;
    let voiceSwitchTimer = null;
    let voiceCommandBusy = false;
    let voiceLastInputAt = 0;
    let voiceLastCommand = '';
    let voiceLastCommandAt = 0;
    let voiceASRConfidence = null;
    let voiceLastSpoken = '';
    let voiceUtteranceId = 0;
    let voicePartialInterrupted = false;
    let voiceEchoUntil = 0;
    const VOICE_NATIVE_CONSENT_KEY = 'nexus_voice_native_consent_session';
    let voiceNativeSessionChoice = '';

    function getNativeVoiceSessionChoice() {
      if (voiceNativeSessionChoice) return voiceNativeSessionChoice;
      try {
        const saved = globalThis.sessionStorage?.getItem?.(VOICE_NATIVE_CONSENT_KEY) || '';
        if (saved === 'allow' || saved === 'text-only') {
          voiceNativeSessionChoice = saved;
          return saved;
        }
      } catch {}
      return '';
    }

    function setNativeVoiceSessionChoice(choice) {
      voiceNativeSessionChoice = choice;
      try {
        if (choice) globalThis.sessionStorage?.setItem?.(VOICE_NATIVE_CONSENT_KEY, choice);
        else globalThis.sessionStorage?.removeItem?.(VOICE_NATIVE_CONSENT_KEY);
      } catch {}
    }

    function confirmNativeVoicePrivacy() {
      // Si Internet está ON, no hace falta advertencia de modo offline.
      if (state.web) return Promise.resolve(true);
      const saved = getNativeVoiceSessionChoice();
      if (saved === 'allow') return Promise.resolve(true);
      if (saved === 'text-only') {
        setView('ai');
        $('#aiInput')?.focus?.();
        return Promise.resolve(false);
      }
      const modal = $('#voicePrivacyModal');
      const continueBtn = $('#voicePrivacyContinueBtn');
      const textBtn = $('#voicePrivacyTextBtn');
      const closeBtn = $('#voicePrivacyCloseBtn');
      if (!modal || !continueBtn || !textBtn) {
        return Promise.resolve(false);
      }
      return new Promise(resolve => {
        let done = false;
        const finish = (choice, allow) => {
          if (done) return;
          done = true;
          DOM.removeEventListener?.('keydown', onKey);
          continueBtn.onclick = null;
          textBtn.onclick = null;
          if (closeBtn) closeBtn.onclick = null;
          if (choice) setNativeVoiceSessionChoice(choice);
          hideModal('voicePrivacyModal');
          if (!allow) {
            setView('ai');
            $('#aiInput')?.focus?.();
          }
          resolve(allow);
        };
        const onKey = e => {
          if (e.key === 'Escape') {
            e.preventDefault();
            finish('text-only', false);
          }
        };
        continueBtn.onclick = () => finish('allow', true);
        textBtn.onclick = () => finish('text-only', false);
        if (closeBtn) closeBtn.onclick = () => finish('text-only', false);
        DOM.addEventListener?.('keydown', onKey);
        showModal('voicePrivacyModal');
        textBtn.focus?.();
      });
    }

    function clearVoicePendingIntent({ keepAwaiting = false } = {}) {
      clearTimeout(voicePendingTimer);
      voicePendingTimer = null;
      voicePendingIntent = null;
      if (!keepAwaiting) voiceAwaitingCommand = false;
    }

    function voicePendingPrompt(pending = voicePendingIntent) {
      if (!pending?.text) return 'Claro. ¿Qué tarea querés agregar?';
      if (!pending?.date) return `Perfecto. ¿Para qué día querés agendar ${pending.text}?`;
      return '';
    }

    function setVoicePendingIntent(draft) {
      clearTimeout(voicePendingTimer);
      voicePendingIntent = { kind: 'calendar-create', text: String(draft?.text || '').trim(), date: String(draft?.date || ''), expiresAt: Date.now() + 30000 };
      voiceAwaitingCommand = true;
      voicePendingTimer = setTimeout(() => {
        voicePendingIntent = null;
        voicePendingTimer = null;
        voiceAwaitingCommand = false;
        if (voiceMonitoring && !voiceSpeaking) $('#voiceStatusText').textContent = 'Dormido · esperando “Nexus”';
      }, 30000);
      return voicePendingIntent;
    }

    async function handleVoicePendingTurn(input) {
      if (!voicePendingIntent) return false;
      const raw = String(input || '').trim();
      const n = norm(raw).replace(/[¿?¡!.,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (/^(?:cancela|cancelar|cancela eso|olvidalo|olvida|dejalo|deja eso|no importa)$/.test(n)) {
        clearVoicePendingIntent();
        speakText('De acuerdo. Cancelé la tarea pendiente.');
        return true;
      }
      const pending = { ...voicePendingIntent };
      const date = resolveNaturalCalendarDate(raw);
      if (!pending.date && date) pending.date = date;
      if (!pending.text && !date) {
        const text = cleanCalendarTaskText(raw);
        if (text) pending.text = text;
      }
      if (!pending.text || !pending.date) {
        setVoicePendingIntent(pending);
        speakText(voicePendingPrompt(pending));
        return true;
      }
      clearVoicePendingIntent();
      const action = { action: 'create_calendar_event', date: pending.date, text: pending.text };
      const result = await ctx.executeAssistantAction(action, { speak: false, origin: 'voice' });
      const answer = ctx.fastAgentAnswer(action, result);
      state.agentHistory.push({ role: 'user', text: raw }, { role: 'assistant', text: 'LOCAL · ' + answer });
      state.agentHistory = state.agentHistory.slice(-12);
      speakText(answer);
      return true;
    }

    async function executeVoiceCommand(q) {
      const raw = String(q || '').trim();
      if (!raw) return false;
      if (voicePendingIntent && await handleVoicePendingTurn(raw)) return true;
      const reminderOrNote = ctx.parseVoiceReminderOrNote?.(raw);
      if (!reminderOrNote) {
        const draft = parseNaturalCalendarDraft(raw);
        if (draft && !draft.text) {
          const pending = setVoicePendingIntent(draft);
          speakText(voicePendingPrompt(pending));
          return true;
        }
      }
      const details = $('#voiceResponse');
      const started = performance.now();
      let voiceThinkingTimer = null;
      if (details) {
        const tick = () => {
          const secs = ((performance.now() - started) / 1000).toFixed(1).replace('.', ',');
          details.textContent = `Pensando… · ${secs} s`;
        };
        tick();
        voiceThinkingTimer = setInterval(tick, 100);
      }
      let out;
      try {
        out = await ctx.nexusAgentTurn(raw, { speak: true, localOnly: true, allowOpenRouterChat: true });
      } finally {
        if (voiceThinkingTimer) clearInterval(voiceThinkingTimer);
      }
      const failed = out.actions?.filter(a => !a.result?.ok) || [];
      const engineLabel = out.engine ? ` (${out.engine})` : '';
      const response = (out.answer || 'No pude interpretar esa orden.') + engineLabel;
      const status = $('#voiceStatusText');
      if (details) details.textContent = response;
      if (status) {
        status.textContent = failed.length
          ? 'No pude completar la orden · ' + String(failed[0]?.result?.error || 'revisá el resultado').slice(0, 110)
          : (out.actions?.length ? 'Acción local ejecutada · Vosk escuchando' : 'NEXUS respondió · Vosk escuchando');
      }
      return failed.length === 0;
    }

    function stopVoiceRecognition({ manual = true } = {}) {
      ++voiceSessionEpoch;
      clearTimeout(voiceSwitchTimer);
      voiceSwitchTimer = null;
      voiceEngineMode = 'none';
      voiceASRConfidence = null;
      voiceMonitoring = false;
      voiceListening = false;
      voiceAwaitingCommand = false;
      voiceSpeaking = false;
      clearTimeout(voiceWakeTimer);
      clearTimeout(voiceRestartTimer);
      clearTimeout(voicePendingTimer);
      voicePendingTimer = null;
      voicePendingIntent = null;
      if (manual) removeStorage('nexus_voice_wake_enabled_v2');
      if (voiceRecognition) { try { voiceRecognition.onend = null; voiceRecognition.abort?.(); voiceRecognition.stop?.(); } catch {} }
      ++voiceUtteranceId;
      if (globalThis.speechSynthesis) globalThis.speechSynthesis.cancel();
      const s = $('#voiceStatus'), t = $('#voiceStatusText'), b = $('#voiceToggleBtn');
      if (s) s.classList.remove('active');
      if (t) t.textContent = manual ? 'Vigilancia de voz detenida' : 'Vigilancia de voz dormida';
      if (b) b.textContent = '🎙 Activar una vez';
      const pill = $('#agentStatePill');
      if (pill) pill.textContent = '● Agente en espera';
    }

    async function refreshLocalVoiceStatus() {
      const el = $('#localVoiceStatus');
      const button = $('#installVoiceLanguage');
      const engine = globalThis.NexusOffline;
      if (button) button.hidden = true;
      const cached = engine ? await engine.cacheStatus('voice') : { ready: false };
      if (el) el.textContent = cached.ready ? 'Voz local lista · VOSK' : 'Modelo Vosk no preparado · descargar voz local';
      return cached.ready ? 'wasm-ready' : 'unavailable';
    }

    async function installLocalVoiceLanguage() { return false; }

    async function prepareOfflineEngine(group) {
      const engine = globalThis.NexusOffline;
      if (!engine) { toast('No se cargó el motor local. Recargá NEXUS.'); return false; }
      const button = $('#' + (group === 'voice' ? 'prepareVoiceBtn' : 'prepareVisionBtn'));
      const status = $('#' + (group === 'voice' ? 'localVoiceStatus' : 'lensEngineStatus'));
      if (button) button.disabled = true;
      try {
        const result = await engine.prepare(group, progress => {
          if (status) status.textContent = `Preparando motor ${group === 'voice' ? 'de voz' : 'visual'} offline · ${Math.round(progress.done / progress.total * 100)} %`;
        });
        if (group === 'voice') { if (!voiceMonitoring) await engine.prepareVoice(); }
        else await engine.prepareVision();
        const lens = engine.diagnostics.lens;
        if (status) {
          status.textContent = `${group === 'voice' ? 'Voz local lista · VOSK' : `Vision · MobileCLIP-S0 ${lens.runtime} · OCR ${lens.ocr}${lens.ocrError ? ' · ' + lens.ocrError : ''}`}${result.controlled ? '' : ' · cerrá y reabrí NEXUS para habilitar el arranque offline'}`;
        }
        if (!result.persistent) toast('Modelos guardados. El navegador no garantizó almacenamiento persistente; verificá modo avión antes de la expo.');
        return true;
      } catch (error) {
        if (status) status.textContent = 'Error recuperable · ' + error.message;
        return false;
      } finally {
        if (button) button.disabled = false;
      }
    }

    function voiceTextIsEcho(text) {
      const n = norm(text).replace(/[^a-z0-9 ]/g, '').trim();
      return (voiceSpeaking || Date.now() < voiceEchoUntil) && n.length > 8 && norm(voiceLastSpoken).replace(/[^a-z0-9 ]/g, '').includes(n);
    }

    function receiveVoicePartial(text) {
      voiceLastInputAt = Date.now();
      if (voiceMonitoring && voiceSpeaking && VOICE_WAKE.test(text) && !voiceTextIsEcho(text)) {
        ++voiceUtteranceId;
        globalThis.speechSynthesis?.cancel();
        voiceSpeaking = false;
        voicePartialInterrupted = true;
        voiceAwaitingCommand = true;
        $('#voiceStatusText').textContent = 'Nexus interrumpido · te escucho';
      }
    }

    function receiveVoiceTranscript(text) {
      voiceLastInputAt = Date.now();
      if (!voiceMonitoring) return;
      const transcript = String(text || '').trim().replace(/^nexos?\b/i, 'Nexus').replace(/\b(abrir|abre|abrí|abri)\s+(?:el\s+)?inventario\s+(busca|buscar|buscá)\b/i, '$1 inventario y $2');
      if (!transcript || voiceTextIsEcho(transcript)) return;
      $('#voiceTranscript').textContent = transcript;
      const wake = VOICE_WAKE.exec(transcript);
      let command = '';
      if (voiceSpeaking) {
        if (!wake) return;
        ++voiceUtteranceId;
        globalThis.speechSynthesis?.cancel();
        voiceSpeaking = false;
      }
      if (wake) {
        command = transcript.slice(wake.index + wake[0].length).replace(/^[\s,:;-]+/, '').trim();
        voiceAwaitingCommand = false;
        clearTimeout(voiceWakeTimer);
        if (!command) {
          voiceAwaitingCommand = true;
          voiceWakeTimer = setTimeout(() => {
            voiceAwaitingCommand = false;
            if (voiceMonitoring) $('#voiceStatusText').textContent = 'Dormido · esperando “Nexus”';
          }, 12000);
          if (!voicePartialInterrupted) speakText('Te escucho.');
          voicePartialInterrupted = false;
          return;
        }
      } else if (voiceAwaitingCommand) {
        command = transcript;
        voiceAwaitingCommand = false;
        clearTimeout(voiceWakeTimer);
      }
      voicePartialInterrupted = false;
      if (!command) return;
      const normalizedCommand = norm(command);
      const now = Date.now();
      if (normalizedCommand === voiceLastCommand && now - voiceLastCommandAt < 2500) return;
      voiceLastCommand = normalizedCommand;
      voiceLastCommandAt = now;
      $('#voiceStatusText').textContent = 'Nexus activo · ejecutando orden…';
      voiceCommandQueue = voiceCommandQueue.then(async () => {
        if (!voiceMonitoring) return;
        voiceCommandBusy = true;
        try { await executeVoiceCommand(command); }
        finally { voiceCommandBusy = false; scheduleVoiceEngineAlignment(); }
      }).catch(error => {
        const status = $('#voiceStatusText');
        const response = $('#voiceResponse');
        if (status) status.textContent = 'No pude completar la orden.';
        if (response) response.textContent = 'Error al ejecutar la orden: ' + String(error?.message || 'Error recuperable');
        if (!speakText('No pude completar esa orden. Revisá el resultado en pantalla.')) console.warn('Voice command failed', error?.name || 'error');
      });
      return voiceCommandQueue;
    }

    function voiceVocabulary() {
      return [...state.inventory, ...state.catalog].flatMap(r => [r.name, r.formula].filter(Boolean));
    }

    function setVoiceActiveUi(label) {
      voiceListening = true;
      writeStorage('nexus_voice_wake_enabled_v2', '1');
      $('#voiceStatus')?.classList.add('active');
      $('#voiceStatusText').textContent = label;
      $('#voiceToggleBtn').textContent = '■ Detener vigilancia';
      const pill = $('#agentStatePill');
      if (pill) pill.textContent = '● Agente activo · esperando Nexus';
    }

    async function startOfflineVoice(engine, { forceWasm = false } = {}) {
      const session = voiceSessionEpoch;
      voiceRecognition = engine.createVoice({
        vocabulary: voiceVocabulary(),
        onTranscript: text => (session === voiceSessionEpoch ? receiveVoiceTranscript(text) : undefined),
        onPartial: text => (session === voiceSessionEpoch ? receiveVoicePartial(text) : undefined),
        onStatus: patch => {
          if (session !== voiceSessionEpoch) return;
          if (patch.error) { voiceListening = false; $('#voiceStatusText').textContent = 'Voz local: error recuperable.'; }
          else $('#voiceStatusText').textContent = patch.state;
        }
      });
      const current = voiceRecognition;
      await current.start({ forceWasm });
      if (!voiceMonitoring || current !== voiceRecognition || session !== voiceSessionEpoch) return false;
      voiceEngineMode = 'offline';
      setVoiceActiveUi('Vosk local activo · esperando “Nexus”');
      return true;
    }

    function desiredVoiceEngine() { return 'offline'; }
    function voiceRuntimeStatus() {
      return {
        active: voiceMonitoring,
        engine: voiceEngineMode,
        recognizer: 'Vosk WASM',
        externalResponses: 'text-only',
        textExternalAvailable: Boolean(state.web && navigator.onLine !== false),
        preferred: desiredVoiceEngine(),
        busy: voiceCommandBusy,
        confidence: voiceASRConfidence,
        lastTranscriptAt: voiceLastInputAt
      };
    }

    function scheduleVoiceEngineAlignment() {
      if (!voiceMonitoring || voiceEngineMode !== 'offline' || voiceSpeaking || voiceAwaitingCommand || voiceCommandBusy) return;
      const target = $('#voiceStatusText');
      if (target && target.textContent?.startsWith('Vosk local activo')) {
        target.textContent = 'NEXUS IA local · Vosk activo · esperando “Nexus”';
      }
    }

    async function requestMicrophonePermission({ silent = false } = {}) {
      if (!navigator.mediaDevices?.getUserMedia) {
        const msg = 'Este navegador no expone el micrófono. Usá Chrome/Edge sobre HTTPS.';
        $('#voiceStatusText').textContent = msg;
        if (!silent) toast(msg);
        return false;
      }
      try {
        if (navigator.permissions?.query) {
          try {
            const p = await navigator.permissions.query({ name: 'microphone' });
            if (p.state === 'denied') {
              const msg = 'Micrófono bloqueado para este sitio. Permitilo en los permisos de Chrome.';
              $('#voiceStatusText').textContent = msg;
              if (!silent) toast(msg);
              return false;
            }
            if (p.state === 'granted' && silent) return true;
          } catch {}
        }
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
        stream.getTracks().forEach(t => t.stop());
        $('#voiceStatusText').textContent = 'Micrófono permitido. Vigilancia lista.';
        return true;
      } catch (e) {
        const map = {
          NotAllowedError: 'Micrófono bloqueado. Permitilo para este sitio en Chrome.',
          PermissionDeniedError: 'Permiso de micrófono denegado.',
          NotFoundError: 'No se encontró un micrófono.',
          NotReadableError: 'El micrófono está ocupado por otra aplicación.'
        };
        const msg = map[e.name] || `No se pudo acceder al micrófono: ${e.message || e}`;
        $('#voiceStatusText').textContent = msg;
        if (!silent) toast(msg);
        return false;
      }
    }

    async function startVoiceRecognition({ automatic = false, preferNative = false } = {}) {
      if (voiceMonitoring) return true;
      const engine = globalThis.NexusOffline;
      if (!engine) { $('#voiceStatusText').textContent = 'Motor Vosk local no disponible. Recargá NEXUS.'; return false; }
      const voiceCache = await engine.cacheStatus?.('voice').catch(() => ({ ready: false }));
      const willUseNative = Boolean(preferNative || !voiceCache?.ready);
      if (willUseNative && !state.web) {
        const allowed = await confirmNativeVoicePrivacy();
        if (!allowed) {
          if ($('#voiceStatusText')) $('#voiceStatusText').textContent = 'Modo texto 100 % local activo (micrófono no iniciado).';
          return false;
        }
      }
      const granted = await requestMicrophonePermission({ silent: automatic });
      if (!granted) return false;
      ++voiceSessionEpoch;
      voiceMonitoring = true;
      voiceSpeaking = false;
      voicePartialInterrupted = false;
      try {
        return await startOfflineVoice(engine, { forceWasm: !willUseNative });
      } catch (error) {
        voiceMonitoring = false;
        voiceListening = false;
        $('#voiceStatus')?.classList.remove('active');
        const detail = String(error?.message || '').trim();
        $('#voiceStatusText').textContent = detail
          ? 'Voz local no disponible: ' + detail.slice(0, 140)
          : 'Voz local no disponible. Prepará voz offline y reintentá.';
        return false;
      }
    }

    function spanishVoiceScore(voice) {
      const lang = String(voice?.lang || '').toLowerCase();
      let score = lang === 'es-ar' ? 300 : lang === 'es-es' ? 240 : lang.startsWith('es-') ? 190 : lang === 'es' ? 170 : -1;
      if (score < 0) return score;
      if (voice?.localService) score += 30;
      return score;
    }

    function selectLocalSpanishVoice(voices) {
      return (voices || []).filter(v => spanishVoiceScore(v) >= 0 && v.localService).sort((a, b) => spanishVoiceScore(b) - spanishVoiceScore(a))[0] || null;
    }

    function speechTextForTTS(text) {
      let s = String(text ?? '')
        .replace(/(?:^|\n)\s*EXTERNA NO DISPONIBLE\s*·[^\n]*/g, ' El servicio externo no está disponible. Las funciones locales siguen disponibles.')
        .replace(/[^\n]*(?:HTTP\s*\d{3}|authentication_error|User not found|Missing ClientApiKey|Error 1010|Ray ID)[^\n]*/gi, ' El servicio externo no está disponible.')
        .replace(/(?:^|\n)\s*(?:LOCAL|EXTERNA(?: NO DISPONIBLE)?)\s*·\s*/g, ' ')
        .replace(/\n\s*(?:Fuentes:|Sin fuentes web verificables).*$/is, '')
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/[*_`#]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (s.length > 560) {
        const cut = s.slice(0, 560);
        const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
        s = stop > 180 ? cut.slice(0, stop + 1) : cut.trimEnd() + '…';
      }
      return s;
    }

    function speakText(text) {
      const synth = globalThis.speechSynthesis;
      const Utterance = globalThis.SpeechSynthesisUtterance;
      if (!synth || typeof Utterance !== 'function') return false;
      const spoken = speechTextForTTS(text);
      if (!spoken) return false;
      const voices = typeof synth.getVoices === 'function' ? synth.getVoices() : [];
      const voice = selectLocalSpanishVoice(voices);
      const token = ++voiceUtteranceId;
      try { synth.cancel(); } catch {}
      const utterance = new Utterance(spoken.replace(/\bnexus(?:[- ]?x)?\b/gi, 'el sistema'));
      if (voice) utterance.voice = voice;
      utterance.lang = voice?.lang || 'es-AR';
      utterance.rate = .98;
      utterance.pitch = 1;
      voiceSpeaking = true;
      voiceLastSpoken = utterance.text;
      const mode = voice ? 'local-confirmada' : 'predeterminada-no-verificada';
      if (globalThis.NexusOffline?.diagnostics?.voice) {
        globalThis.NexusOffline.diagnostics.voice.tts = { name: voice?.name || 'voz predeterminada del sistema', language: utterance.lang, local: voice ? true : null, mode, ready: true };
      }
      const finish = error => {
        if (token !== voiceUtteranceId) return;
        voiceSpeaking = false;
        voiceEchoUntil = Date.now() + 2500;
        if (error) {
          const status = $('#voiceStatusText');
          if (status) status.textContent = 'La voz del dispositivo no pudo hablar · verificá TTS en Android';
        } else if (voiceMonitoring) {
          const status = $('#voiceStatusText');
          if (status && status.textContent === 'Nexus activo · ejecutando orden…') status.textContent = 'Dormido · esperando “Nexus”';
        }
        if (voiceMonitoring && voicePendingIntent) voiceAwaitingCommand = true;
      };
      utterance.onend = () => finish(false);
      utterance.onerror = () => finish(true);
      try {
        synth.speak(utterance);
        if (synth.paused && typeof synth.resume === 'function') synth.resume();
        return true;
      } catch {
        finish(true);
        return false;
      }
    }

    function initVoice() {
      refreshLocalVoiceStatus().catch(() => {});
      $('#installVoiceLanguage').onclick = installLocalVoiceLanguage;
      $('#prepareVoiceBtn').onclick = () => prepareOfflineEngine('voice');
      $('#prepareVisionBtn').onclick = () => prepareOfflineEngine('vision');
      const btn = $('#voiceToggleBtn');
      if (!btn) return;
      btn.onclick = () => (voiceMonitoring ? stopVoiceRecognition() : startVoiceRecognition());
      $('#voicePermissionBtn').onclick = () => startVoiceRecognition();
      $('#voiceSpeakBtn').onclick = () => speakText('El sistema está listo. Decime una orden.');
      $('#lensSaveReferenceBtn').onclick = saveLensVisualReference;
      globalThis.addEventListener?.('nexus-offline-status', event => {
        if (event.detail.part === 'lens') {
          const d = event.detail;
          $('#lensEngineStatus').textContent = `OCR: PP-OCRv6 Tiny · detector ${d.ocrDetector} · recognizer ${d.ocrRecognizer} · ${d.ocrBackend} · cached ${d.ocrCached ? 'sí' : 'no'} · ${d.ocrDurationMs || 0} ms · lines ${d.ocrLines || 0} | Vision: MobileCLIP-S0 · ${d.runtime || 'WASM/WebGPU'}`;
        }
      });
      $('#voiceStatusText').textContent = 'Tocá Activar para escuchar localmente · wake word “Nexus”';
    }

    return {
      requestLensCameraPermission,
      startLensCamera,
      stopLensCamera,
      lensSetContextActions,
      lensSearchInNexus,
      lensOpenInventory,
      lensOpenDocuments,
      lensOpenFicha,
      lensInvestigateInternet,
      identifyLensCode,
      saveLensVisualReference,
      runNexusLensPipeline,
      analyzeCurrentLensCamera,
      analyzeLensImageFile,
      fuseLensLocalVision,
      sanitizeLensProviderAnalysis,
      lensProviderChemicalClaim,
      buildNexusLensContext,
      renderLensResult,
      isVoiceMonitoring: () => voiceMonitoring,
      confirmNativeVoicePrivacy,
      getNativeVoiceSessionChoice,
      setNativeVoiceSessionChoice,
      voiceRuntimeStatus,
      scheduleVoiceEngineAlignment,
      startVoiceRecognition,
      stopVoiceRecognition,
      executeVoiceCommand,
      prepareOfflineEngine,
      speakText,
      initVoice
    };
  }

  root.NexusLensVoice = Object.freeze({ createLensVoiceModule });
})(globalThis);
