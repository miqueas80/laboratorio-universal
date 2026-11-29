/* NEXUS-X · Módulo exclusivo para docentes: Generador de Experimentos con Inventario + OpenRouter.
 * Cruza el tema ingresado con el inventario real y documentos indexados; fallback offline transparente. */
(function (root) {
  'use strict';

  const EXPERIMENT_SYSTEM_PROMPT =
    'Sos un asistente pedagógico de laboratorio escolar en español (Argentina).\n' +
    'Tu tarea es diseñar un experimento práctico y seguro priorizando los materiales REALES del inventario entregado.\n' +
    'Estructura obligatoria en secciones claras:\n' +
    '1. Título y objetivo pedagógico\n' +
    '2. Materiales disponibles en el inventario (citá ID y ubicación cuando estén presentes)\n' +
    '3. Materiales faltantes o alternativas seguras\n' +
    '4. Procedimiento paso a paso\n' +
    '5. Seguridad y precauciones obligatorias\n' +
    '6. Guía / consigna para el curso (preguntas de observación y análisis)\n' +
    'Nunca inventes que un material está en el inventario si no figura en la lista entregada.';

  const STOPWORDS = new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'en', 'con', 'por', 'para',
    'sobre', 'entre', 'y', 'o', 'que', 'como', 'su', 'sus', 'al', 'se', 'es', 'son', 'experimento'
  ]);

  function normalizeText(v) {
    if (root.NexusSecurityIds?.norm) return root.NexusSecurityIds.norm(v);
    return String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  }

  function topicTokens(topic) {
    const tokens = normalizeText(topic).match(/[\p{L}\p{N}]+/gu) || [];
    return [...new Set(tokens.filter(t => t.length >= 3 && !STOPWORDS.has(t)))];
  }

  function findRelevantInventoryForTopic(topic, inventory = [], docs = []) {
    const terms = topicTokens(topic);
    const invList = Array.isArray(inventory) ? inventory : [];
    const scoredInv = invList.map(r => {
      const hay = normalizeText([r.id, r.name, r.formula, r.physicalState, r.presentation, r.location, r.notes].join(' '));
      let score = 0;
      for (const term of terms) {
        if (hay.includes(term)) score += term.length >= 5 ? 20 : 12;
      }
      return { record: r, score };
    });

    const matchedInventory = scoredInv
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map(x => x.record);

    const matchedDocs = (Array.isArray(docs) ? docs : [])
      .map(d => {
        const hay = normalizeText([d.name, d.text || '', ...(d.chunks || []).slice(0, 3)].join(' '));
        let score = 0;
        for (const term of terms) if (hay.includes(term)) score += 10;
        return { doc: d, score };
      })
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4)
      .map(x => ({
        name: x.doc.name,
        excerpt: String((x.doc.chunks && x.doc.chunks[0]) || x.doc.text || '').slice(0, 320)
      }));

    return {
      terms,
      matchedInventory,
      allInventorySample: invList.slice(0, 40),
      matchedDocs
    };
  }

  function formatInventoryItemLine(r) {
    return `- [${r.id || 'SIN-ID'}] ${r.name || 'Material'}` +
      (r.formula ? ` (${r.formula})` : '') +
      (r.physicalState ? ` · ${r.physicalState}` : '') +
      (r.location ? ` · Ubicación: ${r.location}` : '');
  }

  function buildExperimentPrompt({ topic, level = '', duration = '', angle = '', matchedInventory = [], allInventorySample = [], matchedDocs = [] }) {
    const matchedLines = matchedInventory.length
      ? matchedInventory.map(formatInventoryItemLine).join('\n')
      : '(Sin coincidencias directas por palabra clave en el inventario)';
    const otherPool = allInventorySample
      .filter(r => !matchedInventory.some(m => m.id === r.id))
      .slice(0, 20)
      .map(formatInventoryItemLine)
      .join('\n');
    const docLines = matchedDocs.length
      ? matchedDocs.map(d => `- ${d.name}: ${d.excerpt}`).join('\n')
      : '';

    return (
      `Tema o contenido curricular: ${String(topic || '').trim()}\n` +
      (level ? `Nivel educativo: ${String(level).trim()}\n` : '') +
      (duration ? `Duración estimada: ${String(duration).trim()}\n` : '') +
      (angle ? `Enfoque adicional pedido: ${String(angle).trim()}\n` : '') +
      `\nMATERIALES COINCIDENTES EN EL INVENTARIO REAL:\n${matchedLines}\n` +
      (otherPool ? `\nOTROS MATERIALES DISPONIBLES EN EL LABORATORIO:\n${otherPool}\n` : '') +
      (docLines ? `\nEXTRACTOS DE DOCUMENTOS LOCALES RELACIONADOS:\n${docLines}\n` : '') +
      '\nDiseñá el experimento priorizando los materiales disponibles arriba e indicando claramente los faltantes si hacen falta.'
    );
  }

  function buildOfflineExperimentFallback({ topic, level = '', duration = '', matchedInventory = [], allInventorySample = [], reason = '' }) {
    const header = `Experimento offline — ${topic}` +
      (level ? ` · Nivel: ${level}` : '') +
      (duration ? ` · Duración: ${duration}` : '');
    const invSection = matchedInventory.length
      ? 'Materiales coincidentes disponibles en el inventario:\n' + matchedInventory.map(formatInventoryItemLine).join('\n')
      : (allInventorySample.length
        ? `No hubo coincidencias directas para «${topic}». Hay ${allInventorySample.length} material(es) cargados en el inventario local para seleccionar manualmente.`
        : 'El inventario local aún no tiene materiales cargados.');
    const tip = reason || 'Para generar la guía completa con IA, activá Internet y conectá OpenRouter en Ajustes.';
    return `${header}\n\n${invSection}\n\nModo sin conexión: ${tip}`;
  }

  function createExperimentsTeacherModule(ctx = {}) {
    const { $, state, navigator, toast, saveActivity, download } = ctx;
    const escapeHtml = root.NexusSecurityIds?.escapeHtml || (s => String(s ?? ''));

    let lastProposal = null;
    let busy = false;

    async function generateExperiment({ topic, level = '', duration = '', angle = '' } = {}) {
      if (ctx.canExecuteAction && !ctx.canExecuteAction('generate_experiment')) {
        return { ok: false, forbidden: true, error: 'El Generador de Experimentos es exclusivo para docentes y administradores.' };
      }
      const cleanTopic = String(topic || '').trim();
      if (!cleanTopic) return { ok: false, error: 'Ingresá un tema o contenido para generar el experimento.' };

      const cross = findRelevantInventoryForTopic(cleanTopic, state?.inventory || [], state?.docs || []);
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
            ? 'El dispositivo está sin conexión. Se muestran las coincidencias reales del inventario local.'
            : 'OpenRouter no está conectado. Conectalo en Ajustes con 1 clic para generar propuestas completas.';
        const fallbackText = buildOfflineExperimentFallback({
          topic: cleanTopic,
          level,
          duration,
          matchedInventory: cross.matchedInventory,
          allInventorySample: cross.allInventorySample,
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
          generatedAt: new Date().toISOString()
        };
        renderExperimentOutput(lastProposal);
        return { ok: true, offlineFallback: true, proposal: lastProposal, prompt };
      }

      const out = await ctx.askOpenRouter(prompt, {
        systemPrompt: EXPERIMENT_SYSTEM_PROMPT,
        maxTokens: 1800,
        temperature: 0.35
      });

      if (!out.ok) {
        const fallbackText = buildOfflineExperimentFallback({
          topic: cleanTopic,
          level,
          duration,
          matchedInventory: cross.matchedInventory,
          allInventorySample: cross.allInventorySample,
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
      const badge = proposal.mode === 'openrouter'
        ? `<span class="badge ok">OpenRouter · ${escapeHtml(proposal.model)}</span>`
        : '<span class="badge warn">Modo sin conexión · Inventario local</span>';
      const invBadge = `<span class="badge">${proposal.matchedInventory.length} material(es) coincidentes en inventario</span>`;
      box.innerHTML =
        `<div class="toolbar" style="margin-bottom:10px">${badge}${invBadge}</div>` +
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
        if (status) status.textContent = 'Cruzando inventario local y generando propuesta…';
        try {
          const res = await generateExperiment({ topic, level, duration, angle });
          if (!res.ok) {
            if (status) status.textContent = res.error;
            toast?.(res.error);
          } else {
            if (status) {
              status.textContent = res.offlineFallback
                ? 'Propuesta local lista (conectá OpenRouter + Internet para generación completa con IA).'
                : `Propuesta generada con ${res.proposal.model}.`;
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
    findRelevantInventoryForTopic,
    buildExperimentPrompt,
    buildOfflineExperimentFallback,
    createExperimentsTeacherModule
  });
})(globalThis);
