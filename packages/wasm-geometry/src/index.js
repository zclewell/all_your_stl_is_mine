// packages/wasm-geometry/src/index.js
// Runtime-agnostic wrapper around geometry.wasm (works in Web Workers, browsers, and Node.js).

import { extract3mfModelEntries } from './zip-3mf.js';

const STATUS_MESSAGES = Object.freeze({
  1: 'Invalid or unsupported 3D geometry input.',
  2: 'Out of WebAssembly memory while processing model.',
  3: 'Model contains no renderable triangles.'
});

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new Error('Expected ArrayBuffer or TypedArray input.');
}

/**
 * Instantiates the WebAssembly geometry engine from raw WASM bytes, a Response, or a URL.
 */
export async function createWasmGeometryEngine(wasmSource) {
  let instance;

  if (wasmSource instanceof ArrayBuffer || ArrayBuffer.isView(wasmSource)) {
    const mod = await WebAssembly.instantiate(wasmSource, {});
    instance = mod.instance;
  } else if (typeof wasmSource === 'string' || (typeof URL !== 'undefined' && wasmSource instanceof URL)) {
    const response = await fetch(wasmSource);
    if (!response.ok) {
      throw new Error(`Failed to fetch geometry.wasm (HTTP ${response.status}).`);
    }
    const bytes = await response.arrayBuffer();
    const mod = await WebAssembly.instantiate(bytes, {});
    instance = mod.instance;
  } else {
    throw new Error('createWasmGeometryEngine requires a WASM ArrayBuffer, Uint8Array, or URL.');
  }

  const exports = instance.exports;
  const memory = exports.memory;
  const resultPtr = exports.get_result_ptr();

  function readResultHeader() {
    const view = new DataView(memory.buffer, resultPtr, 48);
    return {
      status: view.getUint32(0, true),
      triangleCount: view.getUint32(4, true),
      positionsPtr: view.getUint32(8, true),
      normalsPtr: view.getUint32(12, true),
      bounds: {
        min: [view.getFloat32(16, true), view.getFloat32(20, true), view.getFloat32(24, true)],
        max: [view.getFloat32(28, true), view.getFloat32(32, true), view.getFloat32(36, true)]
      },
      surfaceArea: view.getFloat32(40, true),
      volume: view.getFloat32(44, true)
    };
  }

  function runParser(fnName, rawInput) {
    const bytes = toUint8Array(rawInput);
    exports.wasm_reset_heap();

    const inputPtr = exports.wasm_alloc(bytes.byteLength);
    if (!inputPtr) {
      throw new Error(STATUS_MESSAGES[2]);
    }
    new Uint8Array(memory.buffer, inputPtr, bytes.byteLength).set(bytes);

    const status = exports[fnName](inputPtr, bytes.byteLength);
    const header = readResultHeader();
    if (status !== 0 || header.status !== 0) {
      throw new Error(STATUS_MESSAGES[header.status] || `WASM parser failed (code ${header.status}).`);
    }

    const floatCount = header.triangleCount * 9;
    // Copy out into standalone JS buffers so subsequent WASM calls can safely reuse heap memory
    const positions = new Float32Array(
      memory.buffer.slice(header.positionsPtr, header.positionsPtr + floatCount * 4)
    );
    const normals = new Float32Array(
      memory.buffer.slice(header.normalsPtr, header.normalsPtr + floatCount * 4)
    );

    exports.wasm_reset_heap();

    return {
      triangleCount: header.triangleCount,
      vertexCount: header.triangleCount * 3,
      positions,
      normals,
      bounds: header.bounds,
      surfaceArea: header.surfaceArea,
      volume: header.volume
    };
  }

  function mergeParsedMeshes(meshes) {
    if (meshes.length === 1) return meshes[0];

    let totalTris = 0;
    let totalArea = 0;
    let totalVolume = 0;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];

    for (const m of meshes) {
      totalTris += m.triangleCount;
      totalArea += m.surfaceArea;
      totalVolume += m.volume;
      for (let i = 0; i < 3; i++) {
        if (m.bounds.min[i] < min[i]) min[i] = m.bounds.min[i];
        if (m.bounds.max[i] > max[i]) max[i] = m.bounds.max[i];
      }
    }

    const positions = new Float32Array(totalTris * 9);
    const normals = new Float32Array(totalTris * 9);
    let offset = 0;
    for (const m of meshes) {
      positions.set(m.positions, offset);
      normals.set(m.normals, offset);
      offset += m.positions.length;
    }

    return {
      triangleCount: totalTris,
      vertexCount: totalTris * 3,
      positions,
      normals,
      bounds: { min, max },
      surfaceArea: totalArea,
      volume: totalVolume
    };
  }

  return {
    parseStl(input) {
      return runParser('parse_stl', input);
    },

    parseObj(input) {
      return runParser('parse_obj', input);
    },

    parse3mfXml(input) {
      return runParser('parse_3mf_xml', input);
    },

    async parse3mf(zipInput) {
      const modelEntries = await extract3mfModelEntries(zipInput);
      const parsed = [];
      for (const entry of modelEntries) {
        try {
          parsed.push(runParser('parse_3mf_xml', entry.bytes));
        } catch {
          // Some 3MF archives have auxiliary empty/container .model entries referencing sub-objects
        }
      }
      if (parsed.length === 0) {
        throw new Error('3MF archive contained no parseable triangle meshes.');
      }
      return mergeParsedMeshes(parsed);
    },

    exportStlBinary(positionsFloat32) {
      const positions =
        positionsFloat32 instanceof Float32Array
          ? positionsFloat32
          : new Float32Array(positionsFloat32);

      const triCount = Math.floor(positions.length / 9);
      if (triCount === 0) {
        throw new Error('Cannot export empty geometry to STL.');
      }

      exports.wasm_reset_heap();
      const byteLen = triCount * 9 * 4;
      const inPtr = exports.wasm_alloc(byteLen);
      if (!inPtr) {
        throw new Error(STATUS_MESSAGES[2]);
      }

      new Float32Array(memory.buffer, inPtr, triCount * 9).set(
        positions.subarray(0, triCount * 9)
      );

      const status = exports.export_stl_binary(inPtr, triCount);
      const header = readResultHeader();
      if (status !== 0 || header.status !== 0) {
        throw new Error(STATUS_MESSAGES[header.status] || `STL export failed (code ${header.status}).`);
      }

      // export_stl_binary stores out_ptr in positionsPtr and out_byte_len in normalsPtr
      const outPtr = header.positionsPtr;
      const outLen = header.normalsPtr;
      const resultBuffer = memory.buffer.slice(outPtr, outPtr + outLen);
      exports.wasm_reset_heap();
      return resultBuffer;
    }
  };
}
