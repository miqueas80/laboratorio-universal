/* NEXUS-X · Módulo UI de Hardware ESP32 (BLE local).
 * Conecta el panel #hardwarePanel con globalThis.NexusHardware sin salir de la arquitectura modular. */
(function (root) {
  'use strict';

  function createHardwarePanelModule(ctx) {
    const { $ } = ctx;

    function initHardwarePanel() {
      const bridge = globalThis.NexusHardware;
      const status = $('#hardwareStatus');
      const connect = $('#hardwareConnectBtn');
      if (!status || !connect) return;
      const buttons = ['hardwareReadBtn', 'hardwareLed1On', 'hardwareLed1Off', 'hardwareLed2On', 'hardwareLed2Off'];
      const render = () => {
        const ready = Boolean(bridge?.connected);
        status.textContent = ready
          ? 'ESP32 conectada por Bluetooth'
          : 'ESP32 desconectada · las mediciones y focos no están disponibles';
        connect.textContent = ready ? 'Desconectar ESP32' : 'Conectar ESP32';
        for (const id of buttons) {
          const btn = $('#' + id);
          if (btn) btn.disabled = !ready;
        }
      };
      const message = text => {
        const el = $('#hardwareFeedback');
        if (el) el.textContent = text;
      };
      connect.onclick = async () => {
        if (!bridge) { message('El módulo BLE no se pudo cargar.'); return; }
        if (bridge.connected) { bridge.disconnect(); render(); return; }
        // requestDevice debe ejecutarse directamente desde el gesto del usuario.
        try {
          await bridge.connect();
          message('Dispositivo conectado.');
        } catch (error) {
          message(error.message || String(error));
        }
        render();
      };
      const readBtn = $('#hardwareReadBtn');
      if (readBtn) {
        readBtn.onclick = async () => {
          for (const [metric, id] of [['temperature', 'hardwareTemp'], ['pressure', 'hardwarePressure'], ['humidity', 'hardwareHumidity']]) {
            try {
              const reading = await bridge.readMetric(metric);
              const el = $('#' + id);
              if (el) el.textContent = String(reading.value).replace('.', ',') + ' ' + reading.unit;
            } catch (error) {
              const el = $('#' + id);
              if (el) el.textContent = 'No disponible';
              message(error.message || String(error));
            }
          }
        };
      }
      for (const id of [1, 2]) {
        for (const mode of ['On', 'Off']) {
          const btn = $('#hardwareLed' + id + mode);
          if (!btn) continue;
          btn.onclick = async () => {
            try {
              const result = await bridge.setLed(id, mode === 'On');
              const stateEl = $('#hardwareLed' + id + 'State');
              if (stateEl) stateEl.textContent = result.on ? 'Encendido' : 'Apagado';
              message('La ESP32 confirmó el foco ' + id + '.');
            } catch (error) {
              message('Orden no confirmada: ' + (error.message || error));
              const stateEl = $('#hardwareLed' + id + 'State');
              if (stateEl) stateEl.textContent = 'Estado desconocido';
            }
            render();
          };
        }
      }
      if (bridge) bridge.subscribe(render);
      render();
    }

    return { initHardwarePanel };
  }

  root.NexusHardwarePanel = Object.freeze({ createHardwarePanelModule });
})(globalThis);
