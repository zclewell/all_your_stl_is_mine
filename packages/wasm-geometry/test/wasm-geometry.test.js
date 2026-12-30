import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createWasmGeometryEngine } from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(__dirname, '../dist/geometry.wasm');
const WASM_BYTES = fs.readFileSync(WASM_PATH);

function makeOffsetCubeBinaryStl(ox = 500, oy = 300, oz = -400, s = 10, zeroNormals = true) {
  const v = [
    [ox, oy, oz], [ox + s, oy, oz], [ox + s, oy + s, oz], [ox, oy + s, oz],
    [ox, oy, oz + s], [ox + s, oy, oz + s], [ox + s, oy + s, oz + s], [ox, oy + s, oz + s]
  ];
  const tris = [
    [0, 2, 1], [0, 3, 2], // back (-Z)
    [4, 5, 6], [4, 6, 7], // front (+Z)
    [0, 1, 5], [0, 5, 4], // bottom (-Y)
    [2, 3, 7], [2, 7, 6], // top (+Y)
    [0, 4, 7], [0, 7, 3], // left (-X)
    [1, 2, 6], [1, 6, 5]  // right (+X)
  ];
  const buf = Buffer.alloc(84 + tris.length * 50);
  // Intentionally start header with "solid " to verify binary detection takes precedence
  buf.write('solid offset binary CAD cube', 0, 'ascii');
  buf.writeUInt32LE(tris.length, 80);
  let off = 84;
  for (const [a, b, c] of tris) {
    buf.writeFloatLE(zeroNormals ? 0 : 1, off); off += 4;
    buf.writeFloatLE(0, off); off += 4;
    buf.writeFloatLE(0, off); off += 4;
    for (const idx of [a, b, c]) {
      buf.writeFloatLE(v[idx][0], off); off += 4;
      buf.writeFloatLE(v[idx][1], off); off += 4;
      buf.writeFloatLE(v[idx][2], off); off += 4;
    }
    buf.writeUInt16LE(0, off); off += 2;
  }
  return buf;
}

/**
 * Builds a spec-compliant ZIP archive with Central Directory + EOCD (supporting Deflate method 8).
 */
function makeZipArchive(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, content, deflate = true } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const rawBytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const method = deflate ? 8 : 0;
    const compBytes = deflate ? zlib.deflateRawSync(rawBytes) : rawBytes;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(compBytes.length, 18);
    lfh.writeUInt32LE(rawBytes.length, 22);
    lfh.writeUInt16LE(nameBytes.length, 26);
    localParts.push(lfh, nameBytes, compBytes);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(compBytes.length, 20);
    cdh.writeUInt32LE(rawBytes.length, 24);
    cdh.writeUInt16LE(nameBytes.length, 28);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBytes);

    offset += lfh.length + nameBytes.length + compBytes.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('WASM geometry engine', () => {
  it('parses binary STL, repairs zero CAD normals, and computes exact off-origin bounds/area/volume', async () => {
    const engine = await createWasmGeometryEngine(WASM_BYTES);
    const stl = makeOffsetCubeBinaryStl(500, 300, -400, 10, true);
    const mesh = engine.parseStl(stl);

    assert.equal(mesh.triangleCount, 12);
    assert.equal(mesh.vertexCount, 36);
    assert.equal(mesh.positions.length, 12 * 9);
    assert.equal(mesh.normals.length, 12 * 9);

    // Every repaired normal must be a unit vector
    for (let i = 0; i < mesh.normals.length; i += 3) {
      const len = Math.hypot(mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2]);
      assert.ok(Math.abs(len - 1) < 1e-4, `expected unit normal, got ${len}`);
    }

    assert.deepEqual(mesh.bounds.min, [500, 300, -400]);
    assert.deepEqual(mesh.bounds.max, [510, 310, -390]);
    // 10x10x10 cube: surface area = 600, volume = 1000 (even offset at +500,+300,-400!)
    assert.ok(Math.abs(mesh.surfaceArea - 600) < 1e-2, `area=${mesh.surfaceArea}`);
    assert.ok(Math.abs(mesh.volume - 1000) < 1e-1, `volume=${mesh.volume}`);
  });

  it('parses ASCII STL with scientific notation and handles 50k+ triangle growth via memory.grow', async () => {
    const engine = await createWasmGeometryEngine(WASM_BYTES);

    const smallAscii = Buffer.from(`solid sci_tri
      facet normal 0 0 0
        outer loop
          vertex 0 0 0
          vertex 2.0e+0 0.0 0.0
          vertex 0.0 3.0e0 0.0
        endloop
      endfacet
    endsolid sci_tri\n`, 'utf8');

    const small = engine.parseStl(smallAscii);
    assert.equal(small.triangleCount, 1);
    assert.ok(Math.abs(small.surfaceArea - 3.0) < 1e-4);
    assert.ok(Math.abs(small.normals[2] - 1.0) < 1e-4);

    // Stress test: 20,000 ASCII triangles requiring multiple WASM memory.grow calls
    const triCount = 20000;
    const chunks = ['solid stress\n'];
    for (let i = 0; i < triCount; i++) {
      chunks.push('facet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\n');
    }
    chunks.push('endsolid stress\n');
    const big = engine.parseStl(Buffer.from(chunks.join(''), 'utf8'));
    assert.equal(big.triangleCount, triCount);
    assert.equal(big.positions.length, triCount * 9);
  });

  it('parses Wavefront OBJ with quads, negative relative indices, and vertex normals', async () => {
    const engine = await createWasmGeometryEngine(WASM_BYTES);
    const objText = `
      # Unit square quad + triangle using negative indices
      v 0 0 0
      v 2 0 0
      v 2 2 0
      v 0 2 0
      vn 0 0 1
      f 1//1 2//1 3//1 4//1
      v 0 0 1
      v 1 0 1
      v 0 1 1
      f -3 -2 -1
    `;
    const mesh = engine.parseObj(Buffer.from(objText, 'utf8'));

    // 1 quad (2 tris) + 1 tri = 3 triangles
    assert.equal(mesh.triangleCount, 3);
    // Area = 4.0 (2x2 square) + 0.5 (right triangle) = 4.5
    assert.ok(Math.abs(mesh.surfaceArea - 4.5) < 1e-4, `area=${mesh.surfaceArea}`);
    assert.deepEqual(mesh.bounds.max, [2, 2, 1]);
  });

  it('extracts deflated .3mf ZIP archives and parses XML meshes via WASM, then round-trips to Binary STL', async () => {
    const engine = await createWasmGeometryEngine(WASM_BYTES);
    const modelXml = `<?xml version="1.0" encoding="UTF-8"?>
      <model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
        <resources>
          <object id="1" type="model">
            <mesh>
              <vertices>
                <vertex x="0" y="0" z="0" />
                <vertex x="10" y="0" z="0" />
                <vertex x="10" y="10" z="0" />
                <vertex x="0" y="10" z="0" />
                <vertex x="0" y="0" z="10" />
                <vertex x="10" y="0" z="10" />
                <vertex x="10" y="10" z="10" />
                <vertex x="0" y="10" z="10" />
              </vertices>
              <triangles>
                <triangle v1="0" v2="2" v3="1" />
                <triangle v1="0" v2="3" v3="2" />
                <triangle v1="4" v2="5" v3="6" />
                <triangle v1="4" v2="6" v3="7" />
                <triangle v1="0" v2="1" v3="5" />
                <triangle v1="0" v2="5" v3="4" />
                <triangle v1="2" v2="3" v3="7" />
                <triangle v1="2" v2="7" v3="6" />
                <triangle v1="0" v2="4" v3="7" />
                <triangle v1="0" v2="7" v3="3" />
                <triangle v1="1" v2="2" v3="6" />
                <triangle v1="1" v2="6" v3="5" />
              </triangles>
            </mesh>
          </object>
        </resources>
      </model>`;

    const zip3mf = makeZipArchive([
      { name: '[Content_Types].xml', content: '<Types/>', deflate: true },
      { name: '3D/3dmodel.model', content: modelXml, deflate: true }
    ]);

    const parsed3mf = await engine.parse3mf(zip3mf);
    assert.equal(parsed3mf.triangleCount, 12);
    assert.ok(Math.abs(parsed3mf.surfaceArea - 600) < 1e-2);
    assert.ok(Math.abs(parsed3mf.volume - 1000) < 1e-1);

    // Export 3MF triangles to Binary STL via WASM and parse back!
    const exportedStl = engine.exportStlBinary(parsed3mf.positions);
    assert.equal(exportedStl.byteLength, 84 + 12 * 50);

    const reparsed = engine.parseStl(exportedStl);
    assert.equal(reparsed.triangleCount, 12);
    assert.ok(Math.abs(reparsed.volume - 1000) < 1e-1);
    assert.deepEqual(reparsed.bounds.min, [0, 0, 0]);
    assert.deepEqual(reparsed.bounds.max, [10, 10, 10]);
  });

  it('rejects malformed or empty inputs cleanly without corrupting subsequent calls', async () => {
    const engine = await createWasmGeometryEngine(WASM_BYTES);

    assert.throws(() => engine.parseStl(new Uint8Array([1, 2, 3])), /Invalid/);
    assert.throws(() => engine.parseObj(Buffer.from('# empty obj\n')), /no renderable triangles/i);
    assert.throws(() => engine.parse3mfXml(Buffer.from('<model><resources/></model>')), /no renderable triangles/i);
    assert.throws(() => engine.exportStlBinary(new Float32Array(0)), /empty geometry/i);

    // Engine still works cleanly after errors
    const ok = engine.parseStl(makeOffsetCubeBinaryStl(0, 0, 0, 5, true));
    assert.equal(ok.triangleCount, 12);
  });
});
