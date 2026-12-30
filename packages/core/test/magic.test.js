import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sniffModelFormat } from '../src/index.js';

function encodeUtf8(str) {
  return new TextEncoder().encode(str);
}

/**
 * Helper constructing a minimal valid ZIP local file header entry (stored, uncompressed).
 */
function makeZipBytes(entries) {
  const parts = [];
  for (const { name, content = '' } of entries) {
    const nameBytes = encodeUtf8(name);
    const dataBytes = encodeUtf8(content);
    const header = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true); // PK\x03\x04
    view.setUint16(4, 20, true); // version
    view.setUint16(8, 0, true); // compression method: store
    view.setUint32(18, dataBytes.length, true); // compressed size
    view.setUint32(22, dataBytes.length, true); // uncompressed size
    view.setUint16(26, nameBytes.length, true); // filename length
    view.setUint16(28, 0, true); // extra length
    header.set(nameBytes, 30);
    header.set(dataBytes, 30 + nameBytes.length);
    parts.push(header);
  }
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function makeBinaryStlBytes(triangleCount, headerText = 'Binary STL exported') {
  const totalSize = 84 + triangleCount * 50;
  const sampleLen = Math.min(totalSize, 256);
  const buf = new Uint8Array(sampleLen);
  const headerBytes = encodeUtf8(headerText);
  buf.set(headerBytes.subarray(0, Math.min(80, headerBytes.length)), 0);
  const view = new DataView(buf.buffer);
  view.setUint32(80, triangleCount, true);
  if (sampleLen >= 134) {
    // Write finite float32 values for first triangle normal + 3 vertices
    for (let i = 0; i < 12; i++) {
      view.setFloat32(84 + i * 4, i * 0.5, true);
    }
  }
  return { bytes: buf, totalSize };
}

describe('sniffModelFormat', () => {
  it('detects GLB v1 and v2 headers and rejects bogus versions', () => {
    const glb = new Uint8Array(24);
    const view = new DataView(glb.buffer);
    glb.set([0x67, 0x6c, 0x54, 0x46], 0);
    view.setUint32(4, 2, true);
    view.setUint32(8, 1024, true);
    assert.equal(sniffModelFormat(glb)?.format, '.glb');

    view.setUint32(4, 99, true); // Invalid glTF version
    assert.equal(sniffModelFormat(glb), null);
  });

  it('detects binary and ASCII FBX files', () => {
    const binFbx = new Uint8Array([
      0x4b, 0x61, 0x79, 0x64, 0x61, 0x72, 0x61, 0x20,
      0x46, 0x42, 0x58, 0x20, 0x42, 0x69, 0x6e, 0x61,
      0x72, 0x79, 0x20, 0x20, 0x00, 0x1a, 0x00, 0x00
    ]);
    assert.equal(sniffModelFormat(binFbx)?.format, '.fbx');

    const asciiFbx = encodeUtf8('; FBX 7.4.0 project file\n; Created by Blender\n');
    assert.equal(sniffModelFormat(asciiFbx)?.format, '.fbx');
  });

  it('detects PLY headers without false-matching words like "plyr"', () => {
    const validPly = encodeUtf8('ply\nformat binary_little_endian 1.0\nelement vertex 100\n');
    assert.equal(sniffModelFormat(validPly)?.format, '.ply');

    const falsePositive = encodeUtf8('plyr video player configuration');
    assert.equal(sniffModelFormat(falsePositive), null);
  });

  it('distinguishes USDZ and 3MF ZIP containers from plain ZIP and DOCX files', () => {
    const usdz = makeZipBytes([{ name: 'scene.usdc', content: 'PXR-USDC' }]);
    assert.equal(sniffModelFormat(usdz)?.format, '.usdz');

    const threeMfByModel = makeZipBytes([
      { name: '3D/3dmodel.model', content: '<model/>' }
    ]);
    assert.equal(sniffModelFormat(threeMfByModel)?.format, '.3mf');

    const threeMfByTypes = makeZipBytes([
      {
        name: '[Content_Types].xml',
        content: '<Types><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'
      }
    ]);
    assert.equal(sniffModelFormat(threeMfByTypes)?.format, '.3mf');

    const docx = makeZipBytes([
      { name: '[Content_Types].xml', content: '<Types><Default Extension="xml" ContentType="application/xml"/></Types>' },
      { name: 'word/document.xml', content: '<w:document/>' }
    ]);
    assert.equal(sniffModelFormat(docx), null);

    const genericZip = makeZipBytes([{ name: 'README.txt', content: 'hello world' }]);
    assert.equal(sniffModelFormat(genericZip), null);
  });

  it('detects binary STL via exact 84 + 50*N size math (even with "solid " in header)', () => {
    const stl = makeBinaryStlBytes(1000, 'solid CAD binary header');
    const result = sniffModelFormat(stl.bytes, { totalSize: stl.totalSize });
    assert.equal(result?.format, '.stl');
    assert.equal(result?.reason, 'stl-binary-size-and-header');

    // Wrong total size must NOT match binary STL
    assert.equal(sniffModelFormat(stl.bytes, { totalSize: stl.totalSize + 1 }), null);

    // PNG header whose size coincidentally matches 84 + 50*N must NOT match
    const fakePng = new Uint8Array(134);
    fakePng.set([0x89, 0x50, 0x4e, 0x47], 0);
    new DataView(fakePng.buffer).setUint32(80, 1, true);
    assert.equal(sniffModelFormat(fakePng, { totalSize: 134 }), null);
  });

  it('detects ASCII STL while rejecting arbitrary text starting with "solid"', () => {
    const asciiStl = encodeUtf8(
      'solid cube\n  facet normal 0 0 1\n    outer loop\n      vertex 0 0 0\n      vertex 1 0 0\n      vertex 0 1 0\n    endloop\n  endfacet\nendsolid cube\n'
    );
    assert.equal(sniffModelFormat(asciiStl)?.format, '.stl');

    const plainText = encodeUtf8('solid advice for writing clean JavaScript code\n');
    assert.equal(sniffModelFormat(plainText), null);
  });

  it('detects glTF JSON while rejecting ordinary API JSON', () => {
    const gltf = encodeUtf8('{"asset":{"version":"2.0","generator":"Blender"},"scenes":[{"nodes":[0]}]}');
    assert.equal(sniffModelFormat(gltf)?.format, '.gltf');

    const apiJson = encodeUtf8('{"status":"ok","items":[{"id":1,"name":"widget"}]}');
    assert.equal(sniffModelFormat(apiJson), null);
  });

  it('detects Wavefront OBJ while rejecting HTML and plain text', () => {
    const obj = encodeUtf8('# Blender OBJ\no Cube\nv 1.0 0.0 0.0\nv 0.0 1.0 0.0\nv 0.0 0.0 1.0\nf 1 2 3\n');
    assert.equal(sniffModelFormat(obj)?.format, '.obj');

    const html = encodeUtf8('<!DOCTYPE html><html><body>v 1 2 3</body></html>');
    assert.equal(sniffModelFormat(html), null);
  });
});
