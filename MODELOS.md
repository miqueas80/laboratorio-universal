# Modelos locales — NEXUS-X Edición Institucional

Los modelos de voz y visión viven en el repositorio para que la app funcione 100 % offline sin descargas.

- Voz: Vosk español (`v1/voice/vosk-es.tar.gz`, ~38 MB) + runtime (`vosk.js`).
- Visión: MobileCLIP S0 (`v1/vision/mobileclip-s0.onnx`, ~43 MB), OCR PP-OCRv6 tiny y runtime ONNX WASM (~21 MB).
- Total aproximado: 110 MB.

## Verificación

Cada archivo tiene tamaño y SHA-256 en `offline/assets.js` (manifiesto generado). El paquete de distribución completa los incluye; la variante liviana los excluye y Lens/voz locales quedan degradados.

```bash
npm run build:distribution        # completa, con modelos
npm run build:distribution:lite   # liviana, sin modelos
npm run verify:distribution       # verifica hashes y 0 registros
```

## Decisión Etapa 10 (2026-12-17)

Se mantiene un solo repositorio, sin reescribir historial ni crear repo de distribución separado. Los modelos quedan en Git con hashes verificables; migrar a Git LFS o descarga externa queda como opción futura si el tamaño molesta.
