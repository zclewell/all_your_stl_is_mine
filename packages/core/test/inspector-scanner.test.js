import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DeepScanner, inspectResponseHeaders } from '../src/index.js';

describe('inspectResponseHeaders', () => {
  it('ignores non-GET, non-200/206, non-http(s), and ignored resource types', () => {
    assert.equal(
      inspectResponseHeaders({ url: 'https://a.com/m.stl', method: 'OPTIONS', statusCode: 200 }).action,
      'ignore'
    );
    assert.equal(
      inspectResponseHeaders({ url: 'https://a.com/m.stl', method: 'GET', statusCode: 404 }).action,
      'ignore'
    );
    assert.equal(
      inspectResponseHeaders({ url: 'https://a.com/m.stl', method: 'GET', statusCode: 302 }).action,
      'ignore'
    );
    assert.equal(
      inspectResponseHeaders({ url: 'chrome-extension://id/m.stl', method: 'GET', statusCode: 200 }).action,
      'ignore'
    );
    assert.equal(
      inspectResponseHeaders({
        url: 'https://a.com/m.stl',
        method: 'GET',
        statusCode: 200,
        resourceType: 'image'
      }).action,
      'ignore'
    );
  });

  it('detects models from explicit 3D MIME types even with extensionless URLs', () => {
    const res = inspectResponseHeaders({
      url: 'https://api.example.com/v1/blobs/984712',
      method: 'GET',
      statusCode: 200,
      resourceType: 'fetch',
      initiator: 'https://viewer.example.com',
      headers: [
        { name: 'Content-Type', value: 'model/gltf-binary' },
        { name: 'Content-Length', value: '204800' }
      ]
    });

    assert.equal(res.action, 'detected');
    assert.equal(res.detectionSource, 'mime');
    assert.equal(res.file.type, '.glb');
    assert.equal(res.file.filename, '984712.glb');
    assert.equal(res.file.hostname, 'viewer.example.com');
    assert.equal(res.file.sizeBytes, 204800);
    assert.equal(res.file.size, '200 KB');
  });

  it('detects models from Content-Disposition headers', () => {
    const res = inspectResponseHeaders({
      url: 'https://site.com/download?id=42',
      method: 'GET',
      statusCode: 200,
      headers: [
        { name: 'Content-Type', value: 'application/octet-stream' },
        { name: 'Content-Disposition', value: 'attachment; filename="planetary_gear.3mf"' }
      ]
    });

    assert.equal(res.action, 'detected');
    assert.equal(res.detectionSource, 'content-disposition');
    assert.equal(res.file.type, '.3mf');
    assert.equal(res.file.filename, 'planetary_gear.3mf');
  });

  it('rejects HTML pages and JSON API responses whose URL happens to end in .stl', () => {
    const htmlPage = inspectResponseHeaders({
      url: 'https://site.com/models/benchy.stl',
      method: 'GET',
      statusCode: 200,
      resourceType: 'main_frame',
      headers: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }]
    });
    assert.equal(htmlPage.action, 'ignore');

    const jsonApi = inspectResponseHeaders({
      url: 'https://site.com/api/models/benchy.stl',
      method: 'GET',
      statusCode: 200,
      resourceType: 'xmlhttprequest',
      headers: [{ name: 'Content-Type', value: 'application/json' }]
    });
    assert.equal(jsonApi.action, 'ignore');
  });

  it('marks generic binary responses as deep-scan candidates including chunked unknown-length streams', () => {
    const offRes = inspectResponseHeaders(
      {
        url: 'https://cdn.site.com/chunk/1234',
        method: 'GET',
        statusCode: 200,
        resourceType: 'xmlhttprequest',
        headers: [{ name: 'Content-Type', value: 'application/octet-stream' }]
      },
      { deepScanEnabled: false }
    );
    assert.equal(offRes.action, 'ignore');

    const onRes = inspectResponseHeaders(
      {
        url: 'https://cdn.site.com/chunk/1234',
        method: 'GET',
        statusCode: 200,
        resourceType: 'fetch',
        headers: [{ name: 'Content-Type', value: 'application/octet-stream' }]
      },
      { deepScanEnabled: true }
    );
    assert.equal(onRes.action, 'deep-scan');
    assert.equal(onRes.candidate.sizeBytes, null);
  });
});

describe('DeepScanner', () => {
  it('streams only probeBytes and aborts immediately when server ignores Range and returns huge 200 body', async () => {
    let chunksPulled = 0;
    let cancelled = false;

    const glbPrefix = new Uint8Array(1024);
    glbPrefix.set([0x67, 0x6c, 0x54, 0x46], 0);
    const dv = new DataView(glbPrefix.buffer);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, 50_000_000, true);

    const fakeFetch = async (_url, init) => {
      assert.equal(init.headers.Range, 'bytes=0-2047');
      const stream = new ReadableStream({
        pull(controller) {
          chunksPulled++;
          controller.enqueue(chunksPulled === 1 ? glbPrefix : new Uint8Array(1024));
        },
        cancel() {
          cancelled = true;
        }
      });
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          'content-type': 'application/octet-stream',
          'content-length': '50000000'
        }),
        body: stream
      };
    };

    const scanner = new DeepScanner({ fetchFn: fakeFetch, probeBytes: 2048 });
    const detected = await scanner.scan({
      url: 'https://cdn.site.com/big-blob',
      contentType: 'application/octet-stream',
      sizeBytes: 50_000_000,
      initiator: 'https://site.com'
    });

    assert.equal(detected?.type, '.glb');
    assert.equal(detected?.sizeBytes, 50_000_000);
    assert.equal(cancelled, true);
    assert.ok(chunksPulled <= 3, `expected bounded stream pull, got ${chunksPulled}`);
  });

  it('tracks active probe URLs to prevent self-interception loops and deduplicates concurrent scans', async () => {
    let fetchCalls = 0;
    let sawActiveDuringFetch = false;

    const scanner = new DeepScanner({
      fetchFn: async (url) => {
        fetchCalls++;
        sawActiveDuringFetch = scanner.isActiveProbe(url);
        await new Promise((r) => setTimeout(r, 15));
        const glb = new Uint8Array(16);
        glb.set([0x67, 0x6c, 0x54, 0x46], 0);
        const dv = new DataView(glb.buffer);
        dv.setUint32(4, 2, true);
        dv.setUint32(8, 256, true);
        return {
          ok: true,
          status: 206,
          headers: new Headers({ 'content-range': 'bytes 0-15/256' }),
          arrayBuffer: async () => glb.buffer
        };
      }
    });

    const candidate = { url: 'https://cdn.site.com/model-blob', sizeBytes: null };
    const [r1, r2] = await Promise.all([scanner.scan(candidate), scanner.scan(candidate)]);

    assert.equal(fetchCalls, 1);
    assert.equal(sawActiveDuringFetch, true);
    assert.equal(scanner.isActiveProbe(candidate.url), false);
    assert.equal(r1?.type, '.glb');
    assert.equal(r2?.type, '.glb');
    assert.equal(r1?.sizeBytes, 256);
  });

  it('caches negative results with TTL expiration and caps concurrency', async () => {
    let now = 1000;
    let fetchCalls = 0;
    let maxInFlight = 0;
    let currentInFlight = 0;

    const scanner = new DeepScanner({
      maxConcurrent: 2,
      negativeCacheTtlMs: 5000,
      now: () => now,
      fetchFn: async () => {
        fetchCalls++;
        currentInFlight++;
        maxInFlight = Math.max(maxInFlight, currentInFlight);
        await new Promise((r) => setTimeout(r, 15));
        currentInFlight--;
        return {
          ok: true,
          status: 206,
          headers: new Headers({ 'content-type': 'application/octet-stream' }),
          arrayBuffer: async () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer
        };
      }
    });

    await Promise.all([
      scanner.scan({ url: 'https://cdn.site.com/a' }),
      scanner.scan({ url: 'https://cdn.site.com/b' }),
      scanner.scan({ url: 'https://cdn.site.com/c' }),
      scanner.scan({ url: 'https://cdn.site.com/d' })
    ]);

    assert.equal(maxInFlight, 2);
    assert.equal(fetchCalls, 4);

    // Cached negative result skips fetch
    await scanner.scan({ url: 'https://cdn.site.com/a' });
    assert.equal(fetchCalls, 4);

    // After TTL expires, it probes again
    now += 6000;
    await scanner.scan({ url: 'https://cdn.site.com/a' });
    assert.equal(fetchCalls, 5);
  });
});
