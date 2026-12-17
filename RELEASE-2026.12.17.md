# NEXUS-X Edición Institucional — Lanzamiento controlado 2026.12.17

Versión de app: `2026.12.17-boot-fix-v11`
Commit de lanzamiento: ver `main` al fusionar la Etapa 6.
Base: versión nueva en producción, estable. Malla Federal y ramas experimentales fuera de alcance.

## Qué incluye

- Etapa 1: paquete de distribución reproducible con manifiesto SHA-256 y smoke offline.
- Etapa 2: robustez de datos — errores de lectura no se confunden con base vacía; JSON corrupto preservado; calendario/favoritos protegidos entre pestañas.
- Etapa 3: validación física completa en Android (S23 FE) con datos sintéticos: inventario, modo avión, documentos, Lens, voz y respaldo.
- Etapa 3.1: la cámara de Lens/QR se apaga al salir del módulo, ocultar o cerrar la página.
- Etapa 4: distribución limpia completa (~114 MB con modelos) y liviana (sin binarios de modelos), ambas con 0 registros y 0 documentos.
- Etapa 5: voz separada de Lens (`core/voice.js`); micrófono encendido por diseño de asistente autónomo.
- Etapa 5.1: corrección del arranque del dashboard tras la partición; datos locales intactos.

## Antes de entregar a una institución

1. Generar el paquete: `npm run build:distribution` o `npm run build:distribution:lite`.
2. Verificar: `npm run verify:distribution -- dist/NEXUS-X-Universal.zip` (o `-Lite`).
3. Confirmar 0 registros, 0 documentos y 0 ubicaciones precargadas.
4. Probar en el dispositivo destino: arranque, modo avión, cámara, micrófono.
5. Entregar junto al `.sha256` del paquete.

## Rollback

Ramas restaurables por etapa: `respaldo/etapa-0-base-2026-12-17`, `respaldo/etapa-1-ok-2026-12-17`, `respaldo/etapa-2-ok-2026-12-17`, `respaldo/etapa-3-1-ok-2026-12-17`, `respaldo/etapa-4-ok-2026-12-17`, `respaldo/etapa-5-ok-2026-12-17`, `respaldo/etapa-5-1-ok-2026-12-17`.
Para volver atrás: publicar el contenido de la rama elegida; los datos locales de cada institución no se tocan al cambiar el código.

## Pendientes conocidos

- Workflow de CI listo para agregar manualmente (`.github/workflows/ci.yml`); la integración no tiene permiso de workflows.
- Historial Git con archivos escolares anteriores: para distribución pública conviene repositorio nuevo con historial limpio.
- Módulos grandes restantes (`agent-calendar.js`, `documents-qr.js`, `inventory-catalog.js`, `sync-drive.js`) para una próxima ronda.
