import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveFilename,
  extractExtensionFromFilename,
  extractExtensionFromUrl,
  extractOriginHostname,
  formatBytes,
  getFormatByMime,
  isContentTypeCompatibleWithFormat,
  isInspectableUrl,
  isPreviewableFormat,
  isPreviewableUrl,
  normalizeExtension,
  normalizeHeaders,
  parseContentDispositionFilename,
  parseContentLength,
  parseContentRangeTotal,
  parseContentType,
  sanitizeFilename
} from '../src/index.js';

describe('formats', () => {
  it('normalizes extensions with or without dots and rejects unknown ones', () => {
    assert.equal(normalizeExtension('STL'), '.stl');
    assert.equal(normalizeExtension('.glb'), '.glb');
    assert.equal(normalizeExtension('3mf'), '.3mf');
    assert.equal(normalizeExtension('.png'), null);
    assert.equal(normalizeExtension(''), null);
    assert.equal(normalizeExtension(null), null);
  });

  it('maps explicit 3D MIME types including parameters', () => {
    assert.equal(getFormatByMime('model/gltf-binary')?.ext, '.glb');
    assert.equal(getFormatByMime('model/gltf+json; charset=utf-8')?.ext, '.gltf');
    assert.equal(getFormatByMime('application/sla')?.ext, '.stl');
    assert.equal(getFormatByMime('model/3mf')?.ext, '.3mf');
    assert.equal(getFormatByMime('application/octet-stream'), null);
  });

  it('accurately reports preview support', () => {
    assert.equal(isPreviewableFormat('.stl'), true);
    assert.equal(isPreviewableFormat('.glb'), true);
    assert.equal(isPreviewableFormat('.gltf'), true);
    assert.equal(isPreviewableFormat('.obj'), true);
    assert.equal(isPreviewableFormat('.3mf'), false);
    assert.equal(isPreviewableFormat('.fbx'), false);
    assert.equal(isPreviewableFormat('.usdz'), false);
  });
});

describe('headers', () => {
  it('normalizes WebExtension arrays, Headers instances, Maps, and plain objects', () => {
    const fromArray = normalizeHeaders([
      { name: 'Content-Type', value: 'model/stl' },
      { name: 'Content-Length', value: '1024' }
    ]);
    assert.equal(fromArray.get('content-type'), 'model/stl');
    assert.equal(fromArray.get('content-length'), '1024');

    const fromHeaders = normalizeHeaders(new Headers({ 'X-Test': '1', 'Content-Type': 'model/obj' }));
    assert.equal(fromHeaders.get('content-type'), 'model/obj');

    const fromObj = normalizeHeaders({ 'Content-Type': 'model/3mf' });
    assert.equal(fromObj.get('content-type'), 'model/3mf');
  });

  it('prefers Content-Range total size over chunk Content-Length on 206 responses', () => {
    assert.equal(parseContentRangeTotal('bytes 0-511/5242880'), 5242880);
    assert.equal(parseContentRangeTotal('bytes 0-511/*'), null);

    const headers = [
      { name: 'Content-Length', value: '512' },
      { name: 'Content-Range', value: 'bytes 0-511/5242880' }
    ];
    assert.equal(parseContentLength(headers), 5242880);
    assert.equal(parseContentLength([{ name: 'Content-Length', value: 'invalid' }]), null);
    assert.equal(parseContentLength([{ name: 'Content-Length', value: '-50' }]), null);
  });

  it('parses RFC 5987 and quoted Content-Disposition filenames safely', () => {
    assert.equal(
      parseContentDispositionFilename("attachment; filename*=UTF-8''my%20benchy%20v2.stl; filename=\"fallback.stl\""),
      'my benchy v2.stl'
    );
    assert.equal(
      parseContentDispositionFilename('attachment; filename="../../etc/evil.stl"'),
      'evil.stl'
    );
    assert.equal(
      parseContentDispositionFilename('inline; filename=part_01.3mf'),
      'part_01.3mf'
    );
  });

  it('enforces Content-Type compatibility to prevent false positives', () => {
    assert.equal(parseContentType('text/html; charset=UTF-8').mime, 'text/html');
    assert.equal(isContentTypeCompatibleWithFormat('text/html', '.stl'), false);
    assert.equal(isContentTypeCompatibleWithFormat('image/png', '.stl'), false);
    assert.equal(isContentTypeCompatibleWithFormat('application/javascript', '.obj'), false);
    assert.equal(isContentTypeCompatibleWithFormat('application/json', '.stl'), false);
    assert.equal(isContentTypeCompatibleWithFormat('application/json', '.gltf'), true);
    assert.equal(isContentTypeCompatibleWithFormat('text/plain', '.stl'), true);
    assert.equal(isContentTypeCompatibleWithFormat('text/plain', '.glb'), false);
    assert.equal(isContentTypeCompatibleWithFormat('application/octet-stream', '.glb'), true);
  });
});

describe('metadata & URL safety', () => {
  it('validates inspectable and previewable URL schemes', () => {
    assert.equal(isInspectableUrl('https://cdn.example.com/a.stl'), true);
    assert.equal(isInspectableUrl('http://localhost:8080/a.glb'), true);
    assert.equal(isInspectableUrl('chrome-extension://abcdef/popup.html'), false);
    assert.equal(isInspectableUrl('javascript:alert(1)'), false);
    assert.equal(isInspectableUrl('blob:https://example.com/1234'), false);
    assert.equal(isPreviewableUrl('blob:https://example.com/1234'), true);
    assert.equal(isPreviewableUrl('javascript:alert(1)'), false);
  });

  it('strictly extracts trailing extensions and eliminates substring false positives', () => {
    assert.equal(extractExtensionFromFilename('benchy.stl'), '.stl');
    assert.equal(extractExtensionFromFilename('benchy.stl.png'), null);
    assert.equal(extractExtensionFromFilename('api.object'), null);
    assert.equal(extractExtensionFromFilename('model.glb.html'), null);

    assert.equal(extractExtensionFromUrl('https://site.com/models/benchy.stl?v=2')?.ext, '.stl');
    assert.equal(extractExtensionFromUrl('https://site.com/thumbs/benchy.stl.webp'), null);
    assert.equal(extractExtensionFromUrl('https://site.com/js/window.obj.min.js'), null);
    assert.equal(extractExtensionFromUrl('https://foo.obj.example.com/api/data'), null);
    assert.equal(extractExtensionFromUrl('https://site.com/page?ref=my.stl.guide'), null);

    // Presigned S3 URLs with response-content-disposition
    const s3Url =
      'https://bucket.s3.amazonaws.com/blob-9921?response-content-disposition=attachment%3B%20filename%3D%22dragon.3mf%22&X-Amz-Signature=abc';
    const s3Match = extractExtensionFromUrl(s3Url);
    assert.equal(s3Match?.ext, '.3mf');
    assert.equal(s3Match?.filenameHint, 'dragon.3mf');
  });

  it('never throws when extracting origin hostnames from invalid strings', () => {
    assert.equal(extractOriginHostname('https://www.printables.com/model/123'), 'www.printables.com');
    assert.equal(extractOriginHostname('Unknown Origin', 'https://cdn.example.com/a.stl'), 'cdn.example.com');
    assert.equal(extractOriginHostname('null', 'https://assets.site.io/m.glb'), 'assets.site.io');
    assert.equal(extractOriginHostname('Unknown Origin', 'not-a-url'), 'Unknown');
  });

  it('sanitizes filenames safely across operating systems', () => {
    assert.equal(sanitizeFilename('CON', '.stl'), '_CON.stl');
    assert.equal(sanitizeFilename('my:bad/file*name?.glb', '.glb'), 'file_name_.glb');
    assert.equal(sanitizeFilename('12345', '.glb'), '12345.glb');
    assert.equal(deriveFilename({ url: 'https://cdn.io/api/stream/999', type: '.stl' }), '999.stl');
    assert.ok(sanitizeFilename('a'.repeat(300), '.stl').length <= 180);
    assert.ok(sanitizeFilename('a'.repeat(300), '.stl').endsWith('.stl'));
  });

  it('formats byte counts cleanly including edge cases', () => {
    assert.equal(formatBytes(null), 'Unknown');
    assert.equal(formatBytes(undefined), 'Unknown');
    assert.equal(formatBytes(NaN), 'Unknown');
    assert.equal(formatBytes(-10), 'Unknown');
    assert.equal(formatBytes(Infinity), 'Unknown');
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(1024 ** 6), '1024 PB');
  });
});
