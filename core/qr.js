/* NEXUS-X · Módulo de escáner QR y utilidades de cámara. */
(function (root) {
  'use strict';

  function createQrModule(ctx) {
    const { DOM, $, navigator, state, toast, saveActivity, loadScript } = ctx;
    const { escapeHtml, qrExtractId } = root.NexusSecurityIds;

    // --- Escáner QR y utilidades de cámara ---
    async function loadQrFallback() { await loadScript('./jsQR.js', 'jsQR'); }

    async function decodeQrImage(file) {
      try {
        const bitmap = await createImageBitmap(file);
        if ('BarcodeDetector' in window) {
          try {
            const detector = new BarcodeDetector({ formats: ['qr_code'] });
            const codes = await detector.detect(bitmap);
            if (codes[0]?.rawValue) { bitmap.close(); processQr(codes[0].rawValue); return; }
          } catch (e) {
            console.warn('BarcodeDetector imagen; se usa jsQR', e);
          }
        }
        await loadQrFallback();
        const canvas = DOM.createElement('canvas');
        const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
        ctx2d.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        const img = ctx2d.getImageData(0, 0, canvas.width, canvas.height);
        const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
        if (!code?.data) throw new Error('No se detectó un QR en la imagen.');
        processQr(code.data);
      } catch (e) {
        console.error(e);
        toast('No se pudo leer el QR: ' + e.message);
      }
    }

    function cameraLabelScore(device) {
      const label = String(device?.label || '').toLowerCase();
      let score = 0;
      if (/back|rear|trasera|posterior|environment/.test(label)) score += 40;
      if (/main|principal|primary/.test(label)) score += 80;
      if (/tele|telephoto|zoom|periscope/.test(label)) score += 95;
      if (/ultra.?wide|ultrawide|ultra gran|gran angular|wide angle/.test(label)) score -= 140;
      if (/front|frontal|user|selfie/.test(label)) score -= 220;
      if (/depth|macro/.test(label)) score -= 30;
      return score;
    }

    async function listCameraDevices() {
      if (!navigator.mediaDevices?.enumerateDevices) return [];
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter(d => d.kind === 'videoinput');
    }

    function renderCameraChoices(devices, selectId = 'qrCameraSelect') {
      const select = $('#' + selectId);
      if (!select) return;
      const current = select.value;
      select.innerHTML = '';
      const auto = DOM.createElement('option');
      auto.value = '';
      auto.textContent = 'Automática — principal/teleobjetivo';
      select.appendChild(auto);
      for (const d of devices) {
        const o = DOM.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || `Cámara ${select.options.length}`;
        select.appendChild(o);
      }
      if (current && devices.some(d => d.deviceId === current)) select.value = current;
    }

    async function openQrStream(deviceId) {
      const constraints = {
        video: deviceId
          ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      };
      return navigator.mediaDevices.getUserMedia(constraints);
    }

    async function decodeQrVideoFrame(video, canvas, ctx2d) {
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
      const max = 960;
      const scale = Math.min(1, max / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = ctx2d.getImageData(0, 0, canvas.width, canvas.height);
      try {
        const code = window.jsQR?.(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
        if (code?.data) return code.data;
      } catch {}
      return null;
    }

    function stopQr() {
      if (state.stream) {
        state.stream.getTracks().forEach(t => t.stop());
        state.stream = null;
      }
      state.scanBusy = false;
      const v = $('#qrVideo');
      if (v) v.srcObject = null;
      $('#qrStage')?.classList.add('black');
      if ($('#qrStageText')) $('#qrStageText').textContent = 'Cámara detenida';
    }

    function processQr(raw) {
      const id = qrExtractId(raw);
      const r = state.inventory.find(x => x.id === id);
      stopQr();
      $('#qrStage')?.classList.add('black');
      if (r) {
        $('#qrResult').innerHTML = `<div class="notice"><strong>${escapeHtml(r.id)}</strong><br>${escapeHtml(r.name)}<br><span class="muted">${escapeHtml(r.formula || 'Sin fórmula')} · ${escapeHtml(r.location || 'Sin ubicación')}</span></div><button class="btn primary section" id="qrOpenResult">Abrir ficha</button>`;
        $('#qrOpenResult').onclick = () => ctx.openItem(r.id);
        saveActivity(`QR leído: ${r.id}`);
      } else {
        $('#qrResult').innerHTML = `<div class="notice warn">Código detectado: <strong>${escapeHtml(id || raw)}</strong><br>No existe un registro con ese ID.</div>`;
      }
    }

    async function startQr() {
      if (!navigator.mediaDevices?.getUserMedia) {
        toast('La cámara no está disponible en este navegador/contexto. Usá HTTPS o carga un ID manual.');
        return false;
      }
      stopQr();
      try {
        const requestedId = $('#qrCameraSelect')?.value || '';
        const deviceId = requestedId || null;
        state.stream = await openQrStream(deviceId);
        const devices = await listCameraDevices();
        renderCameraChoices(devices);
        let preferred = requestedId || null;
        if (!preferred) {
          const labeled = devices.filter(d => d.label);
          preferred = [...labeled].sort((a, b) => cameraLabelScore(b) - cameraLabelScore(a))[0]?.deviceId || null;
        }
        const activeTrack = state.stream.getVideoTracks()[0];
        const activeSettings = activeTrack?.getSettings?.() || {};
        if (preferred && activeSettings.deviceId && preferred !== activeSettings.deviceId) {
          activeTrack.stop();
          state.stream = await openQrStream(preferred);
        }
        if (preferred && $('#qrCameraSelect')) $('#qrCameraSelect').value = preferred;
        const v = $('#qrVideo');
        v.srcObject = state.stream;
        await v.play();
        $('#qrStage').classList.remove('black');
        $('#qrStageText').textContent = 'Buscando código…';
        await loadQrFallback();
        let detector = null;
        try { if ('BarcodeDetector' in window) detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; }
        const canvas = DOM.createElement('canvas');
        const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
        let lastDetector = 0;
        const loop = async (now = performance.now()) => {
          if (!state.stream || state.scanBusy) return;
          let raw = null;
          if (detector && now - lastDetector > 180) {
            lastDetector = now;
            try {
              const codes = await detector.detect(v);
              raw = codes[0]?.rawValue || null;
            } catch { detector = null; }
          }
          if (!raw) raw = await decodeQrVideoFrame(v, canvas, ctx2d);
          if (raw) { state.scanBusy = true; processQr(raw); return; }
          requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        return true;
      } catch (e) {
        console.error(e);
        stopQr();
        toast('No se pudo iniciar la cámara seleccionada: ' + e.message);
        return false;
      }
    }

    async function switchQrCamera(deviceId) {
      const select = $('#qrCameraSelect');
      if (select && deviceId !== undefined) select.value = deviceId;
      if (!state.stream) { toast('Elegí una cámara y luego iniciá la cámara.'); return; }
      try {
        const next = await openQrStream(deviceId);
        const old = state.stream;
        state.stream = next;
        old?.getTracks().forEach(t => t.stop());
        const v = $('#qrVideo');
        v.srcObject = next;
        await v.play();
        $('#qrStageText').textContent = 'Cámara cambiada · buscando código…';
      } catch (e) {
        toast('No se pudo cambiar a esa cámara: ' + e.message);
      }
    }

    return { loadQrFallback, decodeQrImage, cameraLabelScore, listCameraDevices, renderCameraChoices, startQr, switchQrCamera, stopQr, processQr };
  }

  root.NexusQr = Object.freeze({ createQrModule });
})(globalThis);
