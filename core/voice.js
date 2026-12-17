/* NEXUS-X · Voz local (Vosk WASM + TTS) y asistente autónomo.
 * Extraído de lens-voice.js en Etapa 5 sin cambiar comportamiento.
 * El micrófono encendido es por diseño: asistente autónomo. */
(function (root) {
  'use strict';

  function createVoiceModule(ctx) {
    const {
      DOM, $, location, navigator, state, DOC_DB, DOC_STORE,
      writeStorage, removeStorage, toast, showModal, hideModal, saveActivity, fetchTimeout, setView
    } = ctx;

    const { escapeHtml, norm, safeExternalUrl, qrExtractId, normalizeLensNexusCode } = root.NexusSecurityIds;
    const { resolveNaturalCalendarDate, parseNaturalCalendarDraft, cleanCalendarTaskText } = root.NexusCalendarDomain;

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
      $('#lensSaveReferenceBtn').onclick = ctx.saveLensVisualReference;
      globalThis.addEventListener?.('nexus-offline-status', event => {
        if (event.detail.part === 'lens') {
          const d = event.detail;
          $('#lensEngineStatus').textContent = `OCR: PP-OCRv6 Tiny · detector ${d.ocrDetector} · recognizer ${d.ocrRecognizer} · ${d.ocrBackend} · cached ${d.ocrCached ? 'sí' : 'no'} · ${d.ocrDurationMs || 0} ms · lines ${d.ocrLines || 0} | Vision: MobileCLIP-S0 · ${d.runtime || 'WASM/WebGPU'}`;
        }
      });
      $('#voiceStatusText').textContent = 'Tocá Activar para escuchar localmente · wake word “Nexus”';
    }

    return {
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

  root.NexusVoice = Object.freeze({ createVoiceModule });
})(globalThis);
