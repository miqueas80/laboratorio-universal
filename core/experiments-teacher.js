/* NEXUS-X · Generador de Experimentos con Inventario + OpenRouter.
 * Cruza el tema ingresado con el inventario real y documentos indexados; fallback offline transparente. */
(function (root) {
  'use strict';

  const EXPERIMENT_SYSTEM_PROMPT =
    'Sos un asistente pedagógico de laboratorio escolar en español (Argentina).\n' +
    'Tu tarea es diseñar un experimento práctico, conciso y seguro combinando tres fuentes: el inventario REAL, los documentos cargados y tu criterio pedagógico.\n' +
    'Reglas obligatorias:\n' +
    '- Usá EXCLUSIVAMENTE materiales disponibles en la lista de inventario entregada (citá ID y ubicación cuando figuren). Nunca inventes que un material está en el inventario si no figura en la lista.\n' +
    '- Cuando haya fragmentos de documentos locales cargados, apoyate en su marco teórico, protocolos o guías y mencioná explícitamente el nombre del documento utilizado.\n' +
    '- Adaptá profundidad, lenguaje y tiempos al nivel educativo y duración estimada.\n' +
    'Estructura obligatoria en secciones claras y breves:\n' +
    '1. Título, objetivo pedagógico y marco teórico (citando documentos locales usados si corresponde)\n' +
    '2. Materiales disponibles en el inventario (ID y ubicación)\n' +
    '3. Materiales faltantes o alternativas seguras (solo si hace falta aclarar limitaciones)\n' +
    '4. Procedimiento paso a paso\n' +
    '5. Seguridad y precauciones obligatorias\n' +
    '6. Guía / consigna para el curso (preguntas de observación y análisis)';

  const STOPWORDS = new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'en', 'con', 'por', 'para',
    'sobre', 'entre', 'y', 'o', 'que', 'como', 'su', 'sus', 'al', 'se', 'es', 'son', 'experimento'
  ]);

  const TOPIC_SYNONYMS = Object.freeze({
    reaccion: ['acido', 'hidroxido', 'bicarbonato', 'carbonato', 'sulfato', 'cloruro', 'nitrato', 'indicador', 'fenolftaleina', 'peroxido', 'sodio', 'cobre', 'zinc', 'vinagre', 'reactivo', 'tubo', 'vaso', 'matraz'],
    reacciones: ['acido', 'hidroxido', 'bicarbonato', 'carbonato', 'sulfato', 'cloruro', 'nitrato', 'indicador', 'fenolftaleina', 'peroxido', 'sodio', 'cobre', 'zinc', 'vinagre', 'reactivo', 'tubo', 'vaso', 'matraz'],
    quimica: ['acido', 'hidroxido', 'bicarbonato', 'carbonato', 'sulfato', 'cloruro', 'nitrato', 'indicador', 'fenolftaleina', 'sodio', 'cobre', 'zinc', 'reactivo', 'solucion', 'tubo', 'vaso', 'matraz', 'probeta'],
    quimicas: ['acido', 'hidroxido', 'bicarbonato', 'carbonato', 'sulfato', 'cloruro', 'nitrato', 'indicador', 'fenolftaleina', 'sodio', 'cobre', 'zinc', 'reactivo', 'solucion', 'tubo', 'vaso', 'matraz', 'probeta'],
    acido: ['hcl', 'clorhidrico', 'sulfurico', 'acetico', 'citrico', 'vinagre', 'indicador', 'fenolftaleina', 'tornasol', 'bicarbonato', 'hidroxido'],
    base: ['naoh', 'hidroxido', 'bicarbonato', 'carbonato', 'amoniaco', 'indicador', 'fenolftaleina', 'tornasol'],
    neutralizacion: ['acido', 'hidroxido', 'fenolftaleina', 'indicador', 'bicarbonato', 'clorhidrico', 'sodio'],
    oxidacion: ['hierro', 'cobre', 'zinc', 'peroxido', 'oxigenada', 'permanganato', 'sulfato', 'acido'],
    redox: ['hierro', 'cobre', 'zinc', 'peroxido', 'permanganato', 'sulfato', 'yodo', 'yoduro'],
    mezcla: ['agua', 'sal', 'cloruro', 'arena', 'aceite', 'alcohol', 'etanol', 'embudo', 'filtro', 'decantacion', 'iman', 'tamiz', 'vaso'],
    mezclas: ['agua', 'sal', 'cloruro', 'arena', 'aceite', 'alcohol', 'etanol', 'embudo', 'filtro', 'decantacion', 'iman', 'tamiz', 'vaso'],
    solucion: ['agua', 'destilada', 'sal', 'cloruro', 'azucar', 'sulfato', 'matraz', 'probeta', 'pipeta', 'balanza', 'vaso'],
    soluciones: ['agua', 'destilada', 'sal', 'cloruro', 'azucar', 'sulfato', 'matraz', 'probeta', 'pipeta', 'balanza', 'vaso'],
    densidad: ['probeta', 'balanza', 'agua', 'aceite', 'alcohol', 'etanol', 'glicerina', 'sal', 'vaso'],
    electricidad: ['pila', 'bateria', 'cable', 'led', 'resistencia', 'multimetro', 'lampara', 'interruptor', 'cobre', 'electrodo'],
    conductividad: ['multimetro', 'cable', 'pila', 'electrodo', 'sal', 'agua', 'cloruro', 'acido', 'cobre', 'led'],
    calor: ['termometro', 'mechero', 'bunsen', 'tripode', 'vaso', 'agua', 'calorimetro', 'metal'],
    temperatura: ['termometro', 'mechero', 'vaso', 'agua', 'calorimetro', 'sensor'],
    optica: ['lente', 'prisma', 'espejo', 'laser', 'linterna', 'luz', 'lupa'],
    biologia: ['microscopio', 'portaobjetos', 'cubreobjetos', 'lupa', 'azul', 'metileno', 'yodo', 'lugol', 'pinza', 'petri']
  });

  function normalizeText(v) {
    if (root.NexusSecurityIds?.norm) return root.NexusSecurityIds.norm(v);
    return String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  }

  function topicTokens(topic) {
    const tokens = normalizeText(topic).match(/[\p{L}\p{N}]+/gu) || [];
    return [...new Set(tokens.filter(t => t.length >= 3 && !STOPWORDS.has(t)))];
  }

  function expandTopicTerms(terms) {
    const expanded = new Set();
    for (const term of terms) {
      const syns = TOPIC_SYNONYMS[term];
      if (syns) {
        for (const s of syns) {
          if (!terms.includes(s)) expanded.add(s);
        }
      }
    }
    return [...expanded];
  }

  function extractFocusedExcerpt(rawText, searchTerms = [], maxLen = 480) {
    const clean = String(rawText || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (!clean) return '';
    if (clean.length <= maxLen) return clean;
    const normClean = normalizeText(clean);
    let hitPos = -1;
    for (const t of searchTerms) {
      if (!t) continue;
      const idx = normClean.indexOf(t);
      if (idx >= 0 && (hitPos < 0 || idx < hitPos)) hitPos = idx;
    }
    let start = hitPos > 80 ? Math.max(0, hitPos - 90) : 0;
    if (start > 0) {
      const nextSpace = clean.indexOf(' ', start);
      if (nextSpace > 0 && nextSpace - start < 30) start = nextSpace + 1;
    }
    let end = Math.min(clean.length, start + maxLen);
    if (end < clean.length) {
      const lastSpace = clean.lastIndexOf(' ', end);
      if (lastSpace > start + Math.floor(maxLen * 0.6)) end = lastSpace;
    }
    const prefix = start > 0 ? '…' : '';
    const suffix = end < clean.length ? '…' : '';
    const bodyMax = Math.max(40, maxLen - prefix.length - suffix.length);
    return prefix + clean.slice(start, Math.min(end, start + bodyMax)).trim() + suffix;
  }

  function findRelevantDocumentsForTopic(topic, docs = [], { documentSearch = null, maxFragments = 5, maxExcerptLen = 480 } = {}) {
    const terms = topicTokens(topic);
    const relatedTerms = expandTopicTerms(terms);
    const allTerms = [...terms, ...relatedTerms];
    const normTopic = normalizeText(topic);
    const docList = Array.isArray(docs) ? docs : [];
    const candidates = new Map();

    const addCandidate = (doc, chunkText, chunkIndex, score) => {
      if (!doc || score <= 0) return;
      const excerpt = extractFocusedExcerpt(chunkText, allTerms, maxExcerptLen);
      if (!excerpt) return;
      const docKey = String(doc.path || doc.id || doc.name || '');
      const key = `${docKey}::${chunkIndex}`;
      const prev = candidates.get(key);
      if (!prev || score > prev.score) {
        candidates.set(key, {
          name: String(doc.name || doc.path || 'Documento local').trim(),
          path: doc.path || '',
          type: doc.type || '',
          chunkIndex,
          score,
          excerpt
        });
      }
    };

    // 1) Aprovechar el índice invertido ligero existente (ctx.documentSearch) sin tocar blobs pesados
    if (typeof documentSearch === 'function') {
      const queries = [];
      if (topic && String(topic).trim()) queries.push({ q: String(topic).trim(), bonus: 30 });
      for (const t of terms.slice(0, 4)) queries.push({ q: t, bonus: 16 });
      for (const rel of relatedTerms.slice(0, 8)) queries.push({ q: rel, bonus: 6 });
      const seenQueries = new Set();
      for (const { q, bonus } of queries) {
        const nq = normalizeText(q);
        if (!nq || seenQueries.has(nq)) continue;
        seenQueries.add(nq);
        let hits = [];
        try { hits = documentSearch(q) || []; } catch { hits = []; }
        for (const h of hits.slice(0, 8)) {
          if (!h?.d) continue;
          const baseScore = Number(h.score || 0) + bonus;
          addCandidate(h.d, h.chunk || (h.d.chunks && h.d.chunks[0]) || h.d.text || '', Number.isFinite(h.index) ? h.index : 0, baseScore);
        }
      }
    }

    // 2) Complementar sobre metadatos y chunks ligeros ya en memoria (nunca carga blobs de IndexedDB)
    for (const d of docList) {
      if (!d || typeof d !== 'object') continue;
      const metaHay = normalizeText([d.name, d.path, d.type].join(' '));
      let metaScore = normTopic && metaHay.includes(normTopic) ? 25 : 0;
      for (const term of terms) if (metaHay.includes(term)) metaScore += 12;
      for (const rel of relatedTerms) if (metaHay.includes(rel)) metaScore += 4;

      const chunks = Array.isArray(d.chunks) && d.chunks.length
        ? d.chunks.slice(0, 40)
        : (d.text ? [String(d.text).slice(0, 4000)] : []);

      let matchedChunkInDoc = false;
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const nc = normalizeText(chunk);
        let score = normTopic && nc.includes(normTopic) ? 25 : 0;
        for (const term of terms) if (nc.includes(term)) score += 15;
        for (const rel of relatedTerms) if (nc.includes(rel)) score += 5;
        if (score > 0) {
          matchedChunkInDoc = true;
          addCandidate(d, chunk, i, score + metaScore);
        }
      }
      if (!matchedChunkInDoc && metaScore > 0 && chunks.length) {
        addCandidate(d, chunks[0], 0, metaScore);
      }
    }

    // Ordenar por relevancia y diversificar (máx. 2 fragmentos por documento, hasta maxFragments en total)
    const sorted = [...candidates.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'es'));
    const perDoc = new Map();
    const selected = [];
    for (const item of sorted) {
      if (selected.length >= maxFragments) break;
      const docKey = item.path || item.name;
      const count = perDoc.get(docKey) || 0;
      if (count >= 2) continue;
      perDoc.set(docKey, count + 1);
      selected.push(item);
    }

    const uniqueDocs = new Set(selected.map(s => s.path || s.name));
    return {
      fragments: selected,
      uniqueDocCount: uniqueDocs.size,
      totalDocsCount: docList.length
    };
  }

  function findRelevantInventoryForTopic(topic, inventory = [], docs = [], opts = {}) {
    const terms = topicTokens(topic);
    const relatedTerms = expandTopicTerms(terms);
    const invList = Array.isArray(inventory) ? inventory : [];
    const scoredInv = invList.map(r => {
      const hay = normalizeText([r.id, r.name, r.formula, r.physicalState, r.presentation, r.location, r.notes].join(' '));
      let score = 0;
      for (const term of terms) {
        if (hay.includes(term)) score += term.length >= 5 ? 20 : 12;
      }
      for (const rel of relatedTerms) {
        if (hay.includes(rel)) score += 6;
      }
      return { record: r, score };
    });

    const matchedInventory = scoredInv
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map(x => x.record);

    const docResult = findRelevantDocumentsForTopic(topic, docs, {
      documentSearch: opts.documentSearch || null,
      maxFragments: opts.maxDocFragments || 5,
      maxExcerptLen: opts.maxDocExcerptLen || 480
    });

    return {
      terms,
      relatedTerms,
      matchedInventory,
      allInventorySample: invList.slice(0, 40),
      totalInventoryCount: invList.length,
      matchedDocs: docResult.fragments,
      matchedDocCount: docResult.uniqueDocCount,
      totalDocsCount: docResult.totalDocsCount
    };
  }

  function formatInventoryItemLine(r) {
    return `- [${r.id || 'SIN-ID'}] ${r.name || 'Material'}` +
      (r.formula ? ` (${r.formula})` : '') +
      (r.physicalState ? ` · ${r.physicalState}` : '') +
      (r.location ? ` · Ubicación: ${r.location}` : '');
  }

  function formatDocFragmentLine(d) {
    const label = d.type ? `«${d.name}» (${d.type})` : `«${d.name}»`;
    return `- ${label}: ${d.excerpt}`;
  }

  function formatSourcesSummary({ matchedDocCount = 0, mode = 'local' } = {}) {
    const docsLabel = `${matchedDocCount} documento(s)`;
    return mode === 'openrouter'
      ? `Inventario + ${docsLabel} + OpenRouter`
      : `Inventario + ${docsLabel} · Modo local`;
  }

  function buildExperimentPrompt({ topic, level = '', duration = '', angle = '', matchedInventory = [], allInventorySample = [], matchedDocs = [] }) {
    const topMatched = matchedInventory.slice(0, 15);
    const matchedLines = topMatched.length
      ? topMatched.map(formatInventoryItemLine).join('\n')
      : '(Sin coincidencias directas por palabra clave en el inventario)';
    const otherPool = allInventorySample
      .filter(r => !topMatched.some(m => m.id === r.id))
      .slice(0, 10)
      .map(formatInventoryItemLine)
      .join('\n');
    const docLines = matchedDocs.length
      ? matchedDocs.slice(0, 5).map(formatDocFragmentLine).join('\n')
      : '';

    return (
      `Tema o contenido curricular: ${String(topic || '').trim()}\n` +
      (level ? `Nivel educativo: ${String(level).trim()}\n` : '') +
      (duration ? `Duración estimada: ${String(duration).trim()}\n` : '') +
      (angle ? `Enfoque adicional pedido: ${String(angle).trim()}\n` : '') +
      `\nMATERIALES COINCIDENTES EN EL INVENTARIO REAL:\n${matchedLines}\n` +
      (otherPool ? `\nOTROS MATERIALES DISPONIBLES EN EL LABORATORIO:\n${otherPool}\n` : '') +
      (docLines ? `\nFRAGMENTOS DE DOCUMENTOS LOCALES CARGADOS:\n${docLines}\n` : '') +
      '\nDiseñá el experimento usando EXCLUSIVAMENTE materiales disponibles arriba' +
      (docLines ? ', apoyándote en el marco teórico o guías de los documentos cargados (citando el nombre del documento usado)' : '') +
      ' y complementando con tu criterio pedagógico según nivel y duración.'
    );
  }

  function buildOfflineExperimentFallback({ topic, level = '', duration = '', matchedInventory = [], allInventorySample = [], totalInventoryCount = 0, matchedDocs = [], totalDocsCount = 0, reason = '' }) {
    const header = `Experimento offline — ${topic}` +
      (level ? ` · Nivel: ${level}` : '') +
      (duration ? ` · Duración: ${duration}` : '');
    const totalCount = Math.max(Number(totalInventoryCount) || 0, allInventorySample.length);
    const invSection = matchedInventory.length
      ? 'Materiales coincidentes disponibles en el inventario:\n' + matchedInventory.map(formatInventoryItemLine).join('\n')
      : (totalCount
        ? `No hubo coincidencias directas para «${topic}». Hay ${totalCount} material(es) cargados en el inventario local para seleccionar manualmente.`
        : 'El inventario local aún no tiene materiales cargados.');
    const docSection = matchedDocs.length
      ? `Referencias encontradas en documentos cargados (${matchedDocs.length} fragmento(s)):\n` + matchedDocs.map(formatDocFragmentLine).join('\n')
      : (totalDocsCount
        ? `Documentos cargados: no hubo coincidencias directas para «${topic}» entre ${totalDocsCount} documento(s) indexado(s).`
        : 'Documentos cargados: aún no hay documentos cargados en la biblioteca local.');
    const tip = reason || 'Para generar la guía completa con IA, activá Internet y conectá OpenRouter en Ajustes.';
    return `${header}\n\n${invSection}\n\n${docSection}\n\nModo sin conexión: ${tip}`;
  }

  function createExperimentsTeacherModule(ctx = {}) {
    const { $, state, navigator, toast, saveActivity, download } = ctx;
    const { escapeHtml } = root.NexusSecurityIds;

    let lastProposal = null;
    let busy = false;

    async function generateExperiment({ topic, level = '', duration = '', angle = '' } = {}) {
      const cleanTopic = String(topic || '').trim();
      if (!cleanTopic) return { ok: false, error: 'Ingresá un tema o contenido para generar el experimento.' };

      const cross = findRelevantInventoryForTopic(
        cleanTopic,
        state?.inventory || [],
        state?.docs || [],
        { documentSearch: typeof ctx.documentSearch === 'function' ? ctx.documentSearch : null }
      );
      const prompt = buildExperimentPrompt({
        topic: cleanTopic,
        level,
        duration,
        angle,
        matchedInventory: cross.matchedInventory,
        allInventorySample: cross.allInventorySample,
        matchedDocs: cross.matchedDocs
      });

      const canUseOpenRouter = Boolean(
        state?.web &&
        navigator?.onLine !== false &&
        ctx.isOpenRouterConnected?.() &&
        typeof ctx.askOpenRouter === 'function'
      );

      if (!canUseOpenRouter) {
        const reason = !state?.web
          ? 'Internet está en OFF. Activá Internet y conectá OpenRouter en Ajustes para generar con IA.'
          : !navigator?.onLine
            ? 'El dispositivo está sin conexión. Se muestran las coincidencias reales del inventario y documentos locales.'
            : 'OpenRouter no está conectado. Conectalo en Ajustes con 1 clic para generar propuestas completas.';
        const fallbackText = buildOfflineExperimentFallback({
          topic: cleanTopic,
          level,
          duration,
          matchedInventory: cross.matchedInventory,
          allInventorySample: cross.allInventorySample,
          totalInventoryCount: cross.totalInventoryCount,
          matchedDocs: cross.matchedDocs,
          totalDocsCount: cross.totalDocsCount,
          reason
        });
        lastProposal = {
          topic: cleanTopic,
          level,
          duration,
          mode: 'offline-fallback',
          model: 'local',
          text: fallbackText,
          matchedInventory: cross.matchedInventory,
          matchedDocs: cross.matchedDocs,
          matchedDocCount: cross.matchedDocCount,
          sourcesSummary: formatSourcesSummary({ matchedDocCount: cross.matchedDocCount, mode: 'local' }),
          generatedAt: new Date().toISOString()
        };
        renderExperimentOutput(lastProposal);
        return { ok: true, offlineFallback: true, proposal: lastProposal, prompt };
      }

      const out = await ctx.askOpenRouter(prompt, {
        systemPrompt: EXPERIMENT_SYSTEM_PROMPT,
        maxTokens: 1400,
        temperature: 0.3,
        timeoutMs: 60000
      });

      if (!out.ok) {
        const fallbackText = buildOfflineExperimentFallback({
          topic: cleanTopic,
          level,
          duration,
          matchedInventory: cross.matchedInventory,
          allInventorySample: cross.allInventorySample,
          totalInventoryCount: cross.totalInventoryCount,
          matchedDocs: cross.matchedDocs,
          totalDocsCount: cross.totalDocsCount,
          reason: out.error || 'OpenRouter no disponible en este momento.'
        });
        lastProposal = {
          topic: cleanTopic,
          level,
          duration,
          mode: 'offline-fallback',
          model: 'local',
          error: out.error,
          text: fallbackText,
          matchedInventory: cross.matchedInventory,
          matchedDocs: cross.matchedDocs,
          matchedDocCount: cross.matchedDocCount,
          sourcesSummary: formatSourcesSummary({ matchedDocCount: cross.matchedDocCount, mode: 'local' }),
          generatedAt: new Date().toISOString()
        };
        renderExperimentOutput(lastProposal);
        return { ok: true, offlineFallback: true, error: out.error, proposal: lastProposal, prompt };
      }

      lastProposal = {
        topic: cleanTopic,
        level,
        duration,
        mode: 'openrouter',
        model: out.model || 'openrouter/free',
        text: out.answer,
        matchedInventory: cross.matchedInventory,
        matchedDocs: cross.matchedDocs,
        matchedDocCount: cross.matchedDocCount,
        sourcesSummary: formatSourcesSummary({ matchedDocCount: cross.matchedDocCount, mode: 'openrouter' }),
        generatedAt: new Date().toISOString()
      };
      saveActivity?.(`Experimento generado: ${cleanTopic}`);
      renderExperimentOutput(lastProposal);
      return { ok: true, offlineFallback: false, proposal: lastProposal, prompt };
    }

    function renderExperimentOutput(proposal) {
      const box = $('#experimentOutput');
      const actionsBar = $('#experimentActionsBar');
      if (!box) return;
      if (!proposal) {
        box.innerHTML = '<div class="notice">Ingresá un tema (por ejemplo, «reacciones ácido-base» o «conductividad eléctrica») y tocá <strong>Generar experimento</strong>.</div>';
        if (actionsBar) actionsBar.hidden = true;
        return;
      }
      const docCount = Number.isFinite(proposal.matchedDocCount)
        ? proposal.matchedDocCount
        : new Set((proposal.matchedDocs || []).map(d => d.path || d.name)).size;
      const sourcesLabel = proposal.sourcesSummary || formatSourcesSummary({
        matchedDocCount: docCount,
        mode: proposal.mode === 'openrouter' ? 'openrouter' : 'local'
      });
      const badge = proposal.mode === 'openrouter'
        ? `<span class="badge ok">OpenRouter · ${escapeHtml(proposal.model)}</span>`
        : '<span class="badge warn">Modo sin conexión · Respaldo local</span>';
      const sourcesBadge = `<span class="badge">${escapeHtml(sourcesLabel)}</span>`;
      const invBadge = `<span class="badge">${proposal.matchedInventory.length} material(es) en inventario</span>`;
      const docBadge = `<span class="badge">${(proposal.matchedDocs || []).length} fragmento(s) en ${docCount} documento(s)</span>`;
      box.innerHTML =
        `<div class="toolbar mb-10">${badge}${sourcesBadge}${invBadge}${docBadge}</div>` +
        `<pre class="doc-text">${escapeHtml(proposal.text)}</pre>`;
      if (actionsBar) actionsBar.hidden = false;
    }

    function initExperimentsUI() {
      const genBtn = $('#experimentGenerateBtn');
      const regenBtn = $('#experimentRegenerateBtn');
      const copyBtn = $('#experimentCopyBtn');
      const exportBtn = $('#experimentExportBtn');
      const saveBtn = $('#experimentSaveNoteBtn');

      const run = async (angle = '') => {
        if (busy) return;
        const topic = $('#experimentTopic')?.value?.trim() || '';
        const level = $('#experimentLevel')?.value?.trim() || '';
        const duration = $('#experimentDuration')?.value?.trim() || '';
        const status = $('#experimentStatus');
        if (!topic) { toast?.('Ingresá un tema o contenido curricular.'); return; }
        busy = true;
        if (genBtn) genBtn.disabled = true;
        if (regenBtn) regenBtn.disabled = true;
        if (status) status.textContent = 'Cruzando inventario local, documentos cargados y generando propuesta…';
        try {
          const res = await generateExperiment({ topic, level, duration, angle });
          if (!res.ok) {
            if (status) status.textContent = res.error;
            toast?.(res.error);
          } else {
            if (status) {
              const sources = res.proposal.sourcesSummary || formatSourcesSummary({
                matchedDocCount: res.proposal.matchedDocCount || 0,
                mode: res.offlineFallback ? 'local' : 'openrouter'
              });
              status.textContent = res.offlineFallback
                ? (res.error
                  ? `${sources} (${res.error})`
                  : `${sources} (conectá OpenRouter + Internet para generación completa con IA).`)
                : `Fuentes: ${sources} (${res.proposal.model}).`;
            }
          }
        } finally {
          busy = false;
          if (genBtn) genBtn.disabled = false;
          if (regenBtn) regenBtn.disabled = false;
        }
      };

      if (genBtn) genBtn.onclick = () => run('');
      if (regenBtn) regenBtn.onclick = () => run('Proponé un enfoque práctico alternativo o con materiales más simples.');
      if (copyBtn) {
        copyBtn.onclick = async () => {
          if (!lastProposal?.text) return;
          try {
            await globalThis.navigator?.clipboard?.writeText(lastProposal.text);
            toast?.('Experimento copiado al portapapeles.');
          } catch {
            toast?.('No se pudo copiar automáticamente; podés exportarlo.');
          }
        };
      }
      if (exportBtn) {
        exportBtn.onclick = () => {
          if (!lastProposal?.text) return;
          const slug = normalizeText(lastProposal.topic).replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'experimento';
          download?.(`experimento-${slug}.md`, lastProposal.text, 'text/markdown;charset=utf-8');
          toast?.('Experimento exportado (.md).');
        };
      }
      if (saveBtn) {
        saveBtn.onclick = async () => {
          if (!lastProposal?.text) return;
          const summary = `Experimento (${lastProposal.topic}): ${lastProposal.text.slice(0, 260)}`;
          const r = await ctx.executeAssistantAction?.({ action: 'create_note', text: summary }, { speak: false, origin: 'ui' });
          toast?.(r?.ok ? 'Experimento guardado en notas locales.' : (r?.error || 'No se pudo guardar.'));
        };
      }
      renderExperimentOutput(null);
    }

    return {
      generateExperiment,
      renderExperimentOutput,
      initExperimentsUI,
      getLastExperiment: () => lastProposal
    };
  }

  root.NexusExperimentsTeacher = Object.freeze({
    EXPERIMENT_SYSTEM_PROMPT,
    TOPIC_SYNONYMS,
    extractFocusedExcerpt,
    findRelevantDocumentsForTopic,
    findRelevantInventoryForTopic,
    formatSourcesSummary,
    buildExperimentPrompt,
    buildOfflineExperimentFallback,
    createExperimentsTeacherModule
  });
})(globalThis);
