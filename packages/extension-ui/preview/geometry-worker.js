// packages/extension-ui/preview/geometry-worker.js
// Lazy-loaded Web Worker running geometry.wasm off the main UI thread for
// Binary/ASCII STL, Wavefront OBJ, 3MF (ZIP + XML), and Binary STL export.

import { createWasmGeometryEngine } from './wasm/index.js';

let enginePromise = null;

function getEngine() {
  if (!enginePromise) {
    const wasmUrl = new URL('./wasm/geometry.wasm', import.meta.url);
    enginePromise = createWasmGeometryEngine(wasmUrl);
  }
  return enginePromise;
}

self.addEventListener('message', async (event) => {
  const { id, op, buffer } = event.data || {};
  if (typeof id === 'undefined') return;

  try {
    const engine = await getEngine();
    const startMs = performance.now();

    if (op === 'parse-stl') {
      const mesh = engine.parseStl(buffer);
      const parseMs = performance.now() - startMs;
      self.postMessage(
        { id, ok: true, result: { ...mesh, parseMs, engine: 'wasm' } },
        [mesh.positions.buffer, mesh.normals.buffer]
      );
      return;
    }

    if (op === 'parse-obj') {
      const mesh = engine.parseObj(buffer);
      const parseMs = performance.now() - startMs;
      self.postMessage(
        { id, ok: true, result: { ...mesh, parseMs, engine: 'wasm' } },
        [mesh.positions.buffer, mesh.normals.buffer]
      );
      return;
    }

    if (op === 'parse-3mf') {
      const mesh = await engine.parse3mf(buffer);
      const parseMs = performance.now() - startMs;
      self.postMessage(
        { id, ok: true, result: { ...mesh, parseMs, engine: 'wasm' } },
        [mesh.positions.buffer, mesh.normals.buffer]
      );
      return;
    }

    if (op === 'export-stl') {
      const positions = new Float32Array(buffer);
      const stlBuffer = engine.exportStlBinary(positions);
      const exportMs = performance.now() - startMs;
      self.postMessage(
        { id, ok: true, result: { buffer: stlBuffer, exportMs } },
        [stlBuffer]
      );
      return;
    }

    throw new Error(`Unknown geometry worker operation: ${op}`);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : 'Geometry worker error.'
    });
  }
});
