/* NEXUS-X · Módulo de investigación (relanzar CI tras smoke colgado): grafo, laboratorios, IA y búsqueda web opcional. */
(function (root) {
  'use strict';

  function createResearchModule(ctx, deps) {
    const { DOM, $, $$, state, WEB_TIMEOUT, toast, fetchTimeout, readJsonStorage, writeStorage } = ctx;
    const { searchLocal, openItem } = deps;
    const { escapeHtml, norm, safeExternalUrl } = root.NexusSecurityIds;

    function buildGraphData(hits, docHits, links) {
      const nodeMap = new Map();
      const edgeMap = new Map();
      const add = (id, label, type, path = '') => { if (!nodeMap.has(id)) nodeMap.set(id, { id, label, type, path }); };
      const addEdge = (a, b, label) => { const k = `${a}|${b}|${label}`; if (!edgeMap.has(k)) edgeMap.set(k, { a, b, label }); };
      const docs = [...new Map(docHits.map(h => [h.d.path, h])).values()];
      docs.forEach(h => add('d:' + h.d.path, h.d.name, 'document', h.d.path));
      const relevantIds = new Set(links.map(x => x.id));
      hits.slice(0, 8).forEach(({ r }) => add('i:' + r.id, r.id, 'material', r.id));
      docs.forEach(h => {
        const rels = (h.d.relations || []).filter(r => relevantIds.has(r.entityId)).slice(0, 8);
        rels.forEach(r => {
          add('i:' + r.entityId, r.entityId, 'material', r.entityId);
          addEdge('d:' + h.d.path, 'i:' + r.entityId, 'mención');
        });
      });
      return { nodes: [...nodeMap.values()], edges: [...edgeMap.values()] };
    }

    function renderInteractiveGraph(graph, container) {
      const NS = 'http://www.w3.org/2000/svg';
      const W = 980;
      const H = Math.max(420, Math.min(720, 180 + graph.nodes.length * 38));
      container.innerHTML = `<div class="graph-toolbar"><span class="muted">Arrastrá nodos · rueda para zoom · clic en un documento para abrirlo</span><button class="btn" data-graph-reset>Restablecer</button></div><div class="graph-viewport"><svg class="nexus-graph" viewBox="0 0 ${W} ${H}" role="img" aria-label="Grafo interactivo NEXUS-X"></svg></div><div class="graph-legend"><span>● Documento</span><span>● Material / entidad</span></div>`;
      const svg = container.querySelector('svg');
      const edgeLayer = DOM.createElementNS(NS, 'g');
      const nodeLayer = DOM.createElementNS(NS, 'g');
      svg.append(edgeLayer, nodeLayer);
      const docs = graph.nodes.filter(n => n.type === 'document');
      const mats = graph.nodes.filter(n => n.type === 'material');
      const pos = new Map();
      docs.forEach((n, i) => pos.set(n.id, { x: 180, y: 70 + i * ((H - 120) / Math.max(1, docs.length - 1)) }));
      mats.forEach((n, i) => pos.set(n.id, { x: 700, y: 55 + i * ((H - 110) / Math.max(1, mats.length - 1)) }));
      const edgeEls = [];
      for (const e of graph.edges) {
        const a = pos.get(e.a);
        const b = pos.get(e.b);
        if (!a || !b) continue;
        const line = DOM.createElementNS(NS, 'line');
        line.setAttribute('class', 'graph-edge');
        line.setAttribute('x1', a.x);
        line.setAttribute('y1', a.y);
        line.setAttribute('x2', b.x);
        line.setAttribute('y2', b.y);
        edgeLayer.appendChild(line);
        edgeEls.push([line, e]);
      }
      for (const n of graph.nodes) {
        const p = pos.get(n.id);
        const g = DOM.createElementNS(NS, 'g');
        g.setAttribute('class', 'graph-node ' + n.type);
        g.setAttribute('transform', `translate(${p.x},${p.y})`);
        const c = DOM.createElementNS(NS, 'circle');
        c.setAttribute('r', n.type === 'document' ? 26 : 21);
        const t = DOM.createElementNS(NS, 'text');
        t.setAttribute('x', n.type === 'document' ? 34 : 29);
        t.setAttribute('y', '5');
        t.textContent = n.label.length > 34 ? n.label.slice(0, 31) + '…' : n.label;
        g.append(c, t);
        nodeLayer.appendChild(g);
        if (n.type === 'document') g.addEventListener('click', () => ctx.openDocumentViewer(n.path));
        else g.addEventListener('click', () => openItem(n.path));
        let drag = false;
        g.addEventListener('pointerdown', e => { drag = true; g.setPointerCapture(e.pointerId); e.preventDefault(); });
        g.addEventListener('pointermove', e => {
          if (!drag) return;
          const pt = svg.createSVGPoint();
          pt.x = e.clientX;
          pt.y = e.clientY;
          const m = svg.getScreenCTM()?.inverse();
          if (!m) return;
          const q = pt.matrixTransform(m);
          p.x = Math.max(35, Math.min(W - 35, q.x));
          p.y = Math.max(35, Math.min(H - 35, q.y));
          g.setAttribute('transform', `translate(${p.x},${p.y})`);
          edgeEls.forEach(([line, ed]) => {
            if (ed.a === n.id) { line.setAttribute('x1', p.x); line.setAttribute('y1', p.y); }
            if (ed.b === n.id) { line.setAttribute('x2', p.x); line.setAttribute('y2', p.y); }
          });
        });
        g.addEventListener('pointerup', () => { drag = false; });
      }
      let scale = 1;
      svg.addEventListener('wheel', e => {
        e.preventDefault();
        scale = Math.max(.55, Math.min(1.8, scale * (e.deltaY < 0 ? 1.08 : .92)));
        svg.style.transform = `scale(${scale})`;
      }, { passive: false });
      container.querySelector('[data-graph-reset]').onclick = () => { scale = 1; svg.style.transform = 'scale(1)'; };
    }

    function renderResearchLabs(hits, q, docHits = [], links = []) {
      const evidence = $('#evidenceLab');
      const claims = $('#claimsLab');
      const graph = $('#graphLab');
      const audit = $('#auditLab');
      [evidence, claims, graph, audit].forEach(x => { x.innerHTML = ''; });
      const uniqueDocs = [...new Map(docHits.map(h => [h.d.path, h])).values()];
      evidence.innerHTML = '<h3>Laboratorio de evidencia</h3>' +
        (hits.length ? hits.slice(0, 6).map(({ r, score }) => `<div class="result-card"><strong>${escapeHtml(r.id)} · ${escapeHtml(r.name)}</strong><div class="muted">Registro local · score ${score}</div><div>${escapeHtml(r.formula || 'Sin fórmula')} · ${escapeHtml(r.location || 'Ubicación no informada')}</div><div class="footer-note">Fuente: ${escapeHtml(r.source || 'inventory.json')}</div></div>`).join('') : '<div class="notice">Sin coincidencias directas en el inventario.</div>') +
        (uniqueDocs.length ? `<h3 class="section">Documentos relevantes</h3>` + uniqueDocs.map(h => `<div class="result-card"><div class="doc-row-head"><strong>📄 ${escapeHtml(h.d.name)}</strong><button class="btn" data-open-doc="${escapeHtml(h.d.path)}">Abrir visor</button></div><div class="muted">${escapeHtml(h.d.type)} · mejor coincidencia en fragmento ${h.index + 1} · ${h.count || 1} coincidencia(s) internas</div><div>${escapeHtml(h.chunk.slice(0, 650))}${h.chunk.length > 650 ? '…' : ''}</div><div class="footer-note">El documento se muestra una sola vez. ${h.count > 1 ? 'Hay más coincidencias dentro del mismo archivo, no se duplican en la evidencia.' : 'No hay más coincidencias en este documento.'}</div></div>`).join('') : '<div class="notice">No hay coincidencias documentales.</div>');
      const claimMap = new Map();
      hits.slice(0, 8).forEach(({ r }) => {
        claimMap.set('i:' + r.id, { text: `${r.id} corresponde a ${r.name}`, type: 'directa', source: r.id });
        if (r.location) claimMap.set('l:' + r.id, { text: `${r.name} está ubicado en ${r.location}`, type: 'directa', source: r.id });
        if (r.formula) claimMap.set('f:' + r.id, { text: `${r.name} tiene fórmula ${r.formula}`, type: 'directa', source: r.id });
      });
      uniqueDocs.forEach(h => claimMap.set('d:' + h.d.path, { text: `${h.d.name} contiene evidencia relacionada con la consulta`, type: 'documental', source: `${h.d.name} · ${h.count || 1} coincidencia(s)` }));
      claims.innerHTML = '<h3>Claims</h3>' + [...claimMap.values()].map(c => `<div class="result-card"><strong>${escapeHtml(c.text)}</strong><div class="muted">Tipo: ${escapeHtml(c.type)} · evidencia: ${escapeHtml(c.source)}</div></div>`).join('') || '<div class="notice">No hay claims para esta consulta.</div>';
      const graphData = buildGraphData(hits, uniqueDocs, links);
      graph.innerHTML = '<h3>Grafo NEXUS-X</h3><div class="notice">' + graphData.nodes.length + ' nodos · ' + graphData.edges.length + ' relaciones · ' + uniqueDocs.length + ' documento(s) únicos. Cada documento aparece una sola vez.</div>';
      const graphMount = DOM.createElement('div');
      graphMount.className = 'interactive-graph';
      graph.appendChild(graphMount);
      renderInteractiveGraph(graphData, graphMount);
      audit.innerHTML = '<h3>Auditoría</h3><div class="diagnostic">' + escapeHtml(JSON.stringify({
        query: q,
        localFirst: true,
        inventoryHits: hits.length,
        uniqueDocuments: uniqueDocs.length,
        connectedEntities: links.map(x => x.id),
        documentsIndexed: state.docs.length,
        webEnabled: state.web,
        adversarial: $('#adversarial').checked,
        steps: ['normalización', 'búsqueda de entidades', 'búsqueda documental agrupada por archivo', 'deduplicación de evidencia', 'grafo interactivo', 'web opcional'],
        timestamp: new Date().toISOString()
      }, null, 2)) + '</div>';
    }

    function renderAdversarial(hits, docHits) {
      const findings = [];
      for (const { r } of hits) {
        if (!r.formula) findings.push(`${r.id}: falta fórmula registrada.`);
        if (!r.location) findings.push(`${r.id}: falta ubicación.`);
        const same = state.inventory.filter(x => x.id !== r.id && norm(x.name) === norm(r.name) && norm(x.formula) !== norm(r.formula));
        for (const x of same) findings.push(`${r.id} y ${x.id}: mismo nombre con fórmulas diferentes (${r.formula || 'vacía'} / ${x.formula || 'vacía'}). Requiere revisión humana.`);
        if (inventoryStatus(r)[0] !== 'ok') findings.push(`${r.id}: fecha marcada para revisión o vencida.`);
      }
      for (const h of docHits) {
        if (/\b(no mezclar|incompatible|contradic|advertencia|prohibido)\b/i.test(norm(h.chunk))) {
          findings.push(`${h.d.name}: advertencia textual: ${h.chunk.slice(0, 400)}`);
        }
      }
      $('#evidenceLab').insertAdjacentHTML('beforeend', '<h3>Revisión adversarial local</h3><div class="notice">' + (findings.length ? findings.map(escapeHtml).join('<br>') : 'No se detectaron discrepancias mediante estas reglas. No equivale a una validación científica.') + '</div>');
    }

    function setResearchTab(tab) {
      $$('.research-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
      ['evidenceLab', 'claimsLab', 'graphLab', 'auditLab'].forEach(id => { $('#' + id).style.display = 'none'; });
      if (tab === 'evidence') $('#evidenceLab').style.display = 'block';
      if (tab === 'claims') $('#claimsLab').style.display = 'block';
      if (tab === 'graph') $('#graphLab').style.display = 'block';
      if (tab === 'audit') $('#auditLab').style.display = 'block';
      $('#researchResults').style.display = tab === 'answer' ? 'block' : 'none';
    }

    let researchAiEpoch = 0;
    async function runResearchAI(q, hits = [], docHits = []) {
      const epoch = ++researchAiEpoch;
      const box = $('#researchResults');
      if (!box) return;
      const localContext = [
        ...hits.slice(0, 6).map(({ r, score }) => [`Inventario: ${r.name}`, r.id, r.formula, r.physicalState, `score ${score}`].filter(Boolean).join(' · ')),
        ...docHits.slice(0, 6).map(h => `Documento: ${h.d.name}\n${String(h.chunk || '').slice(0, 900)}`)
      ].join('\n\n');
      if (!ctx.isOpenRouterConnected?.() || typeof ctx.askOpenRouter !== 'function') return;
      const loading = DOM.createElement('div');
      loading.id = 'researchAiAnswer';
      loading.className = 'notice section';
      loading.textContent = '🧠 OpenRouter está sintetizando la investigación…';
      box.prepend(loading);
      try {
        const out = await ctx.askOpenRouter(q, {
          context: localContext,
          maxTokens: 1600,
          temperature: 0.15
        });
        if (epoch !== researchAiEpoch) return;
        if (!out.ok) throw new Error(out.error || 'Sin respuesta externa');
        loading.className = 'result-card section';
        loading.innerHTML =
          `<strong>🧠 Síntesis IA · ${escapeHtml(out.model)}</strong>` +
          `<div class="section">${escapeHtml(out.answer)}</div>` +
          '<div class="footer-note">Síntesis opcional con OpenRouter basada en el contexto local recuperado.</div>';
      } catch (e) {
        if (epoch !== researchAiEpoch) return;
        loading.className = 'notice warn section';
        loading.textContent = 'La IA externa no pudo sintetizar esta investigación: ' + (e.message || String(e)) + '. La evidencia local y web sigue disponible.';
      }
    }

    function parseDDG(d) {
      const out = [];
      if (d.AbstractText) out.push({ title: d.Heading || 'Resumen', snippet: d.AbstractText, url: d.AbstractURL });
      for (const x of (d.RelatedTopics || [])) {
        if (x.Text) out.push({ title: x.Text.slice(0, 100), snippet: x.Text, url: x.FirstURL });
      }
      return out;
    }

    function parseJina(t) {
      const out = [];
      const seen = new Set();
      const md = [...String(t || '').matchAll(/\[([^\]]{4,180})\]\((https?:\/\/[^)]+)\)/g)];
      for (const m of md) {
        const title = m[1].replace(/\s+/g, ' ').trim();
        const url = m[2];
        if (!title || seen.has(url)) continue;
        seen.add(url);
        const idx = t.indexOf(m[0]);
        const snippet = String(t).slice(idx + m[0].length, idx + m[0].length + 420).replace(/[\n#>*`]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (/google|search|cache|translate/i.test(title) && !snippet) continue;
        out.push({ title, snippet, url });
        if (out.length >= 12) break;
      }
      if (!out.length) {
        const lines = String(t).split(/\n+/).map(x => x.trim()).filter(Boolean);
        for (let i = 0; i < lines.length && out.length < 12; i++) {
          if (/^https?:\/\//.test(lines[i])) continue;
          const title = lines[i].replace(/^#+\s*/, '').replace(/^\d+[.)]\s*/, '').trim();
          if (title.length < 5) continue;
          const url = (lines.slice(i + 1, i + 4).find(x => /^https?:\/\//.test(x)) || '');
          if (url && !seen.has(url)) {
            seen.add(url);
            out.push({ title: title.slice(0, 180), snippet: lines[i + 1] || '', url });
          }
        }
      }
      return out;
    }

    async function searchWebSources(q) {
      if (!state.web) return { provider: '', results: [], error: 'disabled' };
      if (!ctx.navigator.onLine) return { provider: '', results: [], error: 'offline' };
      const providers = [
        ['Jina/Google', 'https://r.jina.ai/http://www.google.com/search?q=' + encodeURIComponent(q)],
        ['DuckDuckGo', 'https://api.duckduckgo.com/?q=' + encodeURIComponent(q) + '&format=json&no_html=1&skip_disambig=1']
      ];
      for (const [name, url] of providers) {
        try {
          const res = await fetchTimeout(url, { headers: { Accept: 'application/json,text/plain' } }, WEB_TIMEOUT);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const text = await res.text();
          const parsed = name.startsWith('Jina') ? parseJina(text) : parseDDG(JSON.parse(text));
          if (parsed.length) return { provider: name, results: parsed.slice(0, 8) };
        } catch (e) {
          console.warn(name, e);
        }
      }
      return { provider: '', results: [] };
    }

    let webQueryEpoch = 0;
    function bumpWebQueryEpoch() { return ++webQueryEpoch; }

    async function runWeb(q) {
      const epoch = ++webQueryEpoch;
      const box = $('#webResults');
      box.innerHTML = '<div class="notice">🌐 Buscando Internet… NEXUS-X mantiene la búsqueda local disponible si un proveedor externo falla.</div>';
      const out = await searchWebSources(q);
      if (epoch !== webQueryEpoch || !state.web) return out;
      if (out.results.length) {
        box.innerHTML = `<div class="notice"><strong>🌐 ${escapeHtml(out.provider)}</strong> · resultados externos (no son evidencia del inventario).</div>` +
          out.results.map(x => {
            const safeUrl = safeExternalUrl(x.url);
            return `<div class="result-card"><strong>${escapeHtml(x.title)}</strong><div class="muted">${escapeHtml(x.snippet || '')}</div>${safeUrl ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">Abrir fuente</a>` : ''}</div>`;
          }).join('');
        return out;
      }
      box.innerHTML = '<div class="notice warn">Internet no devolvió resultados en este momento. Esto no afecta la búsqueda local.</div>';
      return out;
    }

    function saveQueryHistory(q) {
      if (!q) return;
      const key = 'nexus_x_queries_v1';
      let arr = readJsonStorage(key, []);
      if (!Array.isArray(arr)) arr = [];
      arr = [q, ...arr.filter(x => x !== q)].slice(0, 8);
      try {
        writeStorage(key, JSON.stringify(arr));
        renderQueryHistory();
      } catch (e) {
        toast('La búsqueda continúa sin guardar historial: ' + e.message);
      }
    }

    function renderQueryHistory() {
      const el = $('#researchHistory');
      if (!el) return;
      let arr = readJsonStorage('nexus_x_queries_v1', []);
      if (!Array.isArray(arr)) arr = [];
      el.innerHTML = arr.length
        ? '<div class="footer-note">Consultas recientes</div><div class="toolbar">' + arr.map(q => `<button class="btn" data-history="${escapeHtml(q)}">${escapeHtml(q)}</button>`).join('') + '</div>'
        : '';
      $$('[data-history]').forEach(b => {
        b.onclick = () => {
          $('#researchInput').value = b.dataset.history;
          runResearch();
        };
      });
    }

    function runResearch({ allowExternal = true } = {}) {
      const q = $('#researchInput').value.trim();
      if (!q) { toast('Escribí una consulta.'); return; }
      state.lastQuery = q;
      saveQueryHistory(q);
      const hits = searchLocal(q);
      const docHits = ctx.documentSearch(q);
      const links = ctx.crossRelations(docHits, hits);
      $('#researchLocal').innerHTML = (hits.length || docHits.length)
        ? `<strong>${hits.length} entidad(es) · ${docHits.length} evidencia(s) documental(es).</strong> NEXUS-X cruza inventario y archivos locales antes de Internet.`
        : 'No hay coincidencias locales en inventario ni documentos indexados. Podés activar Internet si necesitás contexto externo.';
      $('#researchResults').innerHTML =
        hits.map(({ r, score }) => `<div class="result-card"><strong>${escapeHtml(r.name)} <span class="id">${escapeHtml(r.id)}</span></strong><div class="muted">${escapeHtml(r.formula || 'Sin fórmula')} · ${escapeHtml(r.physicalState || '—')} · ${escapeHtml(r.location || '—')}</div><div class="footer-note">Puntaje local: ${score}</div><button class="btn section" data-result-id="${escapeHtml(r.id)}">Ver ficha</button></div>`).join('') +
        (docHits.length ? `<h3 class="section">Evidencia documental</h3>` + docHits.slice(0, 8).map(h => `<div class="result-card"><div class="doc-row-head"><strong>📄 ${escapeHtml(h.d.name)}</strong><button class="btn" data-open-doc="${escapeHtml(h.d.path)}">Abrir visor</button></div><div class="muted">${escapeHtml(h.d.type)} · mejor fragmento ${h.index + 1}${h.count > 1 ? ` · ${h.count} coincidencias en este mismo documento` : ''}</div><div>${escapeHtml(h.chunk.slice(0, 700))}${h.chunk.length > 700 ? '…' : ''}</div><div class="footer-note">${h.d.relations?.filter(r => links.some(x => x.id === r.entityId)).slice(0, 5).map(r => escapeHtml(r.entityId + ' · ' + r.entityName)).join(' · ') || 'Sin entidad directa detectada'}</div></div>`).join('') : '');
      $$('[data-result-id]').forEach(b => b.addEventListener('click', () => openItem(b.dataset.resultId)));
      $$('[data-open-doc]').forEach(b => { b.onclick = () => ctx.openDocumentViewer(b.dataset.openDoc); });
      renderResearchLabs(hits, q, docHits, links);
      if ($('#adversarial').checked) renderAdversarial(hits, docHits);
      setResearchTab('answer');
      if (state.web && allowExternal) {
        runWeb(q);
        runResearchAI(q, hits, docHits);
      } else {
        $('#webResults').innerHTML = '';
      }
    }


    return { buildGraphData, renderInteractiveGraph, renderResearchLabs, renderAdversarial, setResearchTab, runResearch, runResearchAI, searchWebSources, runWeb, bumpWebQueryEpoch, saveQueryHistory, renderQueryHistory };
  }

  root.NexusResearch = Object.freeze({ createResearchModule });
})(globalThis);
