import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AuditEngine, MESSAGE_TYPES, STORAGE_KEYS, inspectResponseHeaders } from '../../core/src/index.js';
import { createWebExtensionHostAdapter } from '../webextension/host-adapter.js';
import { createWebExtensionUIAdapter } from '../webextension/ui-adapter.js';
import { buildTarget } from '../../../scripts/build.mjs';

function makeBinaryStlPayload(triangleCount) {
  const total = 84 + triangleCount * 50;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  view.setUint32(80, triangleCount, true);
  for (let i = 0; i < 12; i++) {
    view.setFloat32(84 + i * 4, 1.0, true);
  }
  return buf;
}

describe('Chrome callback-based WebExtension adapter', () => {
  it('bridges callback storage/runtime/webRequest/downloads and filters self-requests', async () => {
    const store = {};
    let headersListener = null;
    let messageListener = null;
    const downloadCalls = [];

    const chromeMock = {
      runtime: {
        lastError: null,
        getURL: (p) => `chrome-extension://test-ext-id/${p}`,
        sendMessage: (_msg, cb) => cb && cb({}),
        onMessage: {
          addListener: (fn) => {
            messageListener = fn;
          },
          removeListener: () => {
            messageListener = null;
          }
        }
      },
      storage: {
        local: {
          get: (keys, cb) => {
            const out = {};
            for (const k of keys) if (k in store) out[k] = structuredClone(store[k]);
            cb(out);
          },
          set: (items, cb) => {
            Object.assign(store, structuredClone(items));
            cb && cb();
          }
        },
        onChanged: { addListener: () => {}, removeListener: () => {} }
      },
      webRequest: {
        onHeadersReceived: {
          addListener: (fn) => {
            headersListener = fn;
          },
          removeListener: () => {
            headersListener = null;
          }
        }
      },
      downloads: {
        download: (opts, cb) => {
          downloadCalls.push(opts);
          // Simulate OS rejecting filename on first attempt, succeeding on fallback
          if (opts.filename) {
            chromeMock.runtime.lastError = { message: 'Invalid filename' };
            cb(undefined);
            chromeMock.runtime.lastError = null;
          } else {
            cb(77);
          }
        }
      },
      notifications: {
        create: (_opts, cb) => cb && cb('notif-1')
      }
    };

    const adapter = createWebExtensionHostAdapter({ api: chromeMock, isPromiseBased: false });
    const engine = new AuditEngine({ adapter, persistDelayMs: 0 });
    engine.start();

    // Extension's own request must be ignored
    headersListener({
      url: 'https://cdn.site.com/internal.stl',
      method: 'GET',
      statusCode: 200,
      type: 'xmlhttprequest',
      initiator: 'chrome-extension://test-ext-id',
      responseHeaders: [{ name: 'Content-Type', value: 'model/stl' }]
    });

    // Real page request should be captured
    headersListener({
      url: 'https://cdn.site.com/benchy.stl',
      method: 'GET',
      statusCode: 200,
      type: 'xmlhttprequest',
      initiator: 'https://printables.com',
      tabId: 5,
      responseHeaders: [
        { name: 'Content-Type', value: 'model/stl' },
        { name: 'Content-Length', value: '10240' }
      ]
    });

    // Query via Chrome callback-style onMessage (must return true for async sendResponse)
    const response = await new Promise((resolve) => {
      const keepAlive = messageListener({ type: MESSAGE_TYPES.GET_STATE }, {}, resolve);
      assert.equal(keepAlive, true);
    });

    assert.equal(response.ok, true);
    assert.equal(response.files.length, 1);
    assert.equal(response.files[0].filename, 'benchy.stl');
    assert.equal(response.files[0].hostname, 'printables.com');

    // Download retries gracefully without filename if browser rejects suggested filename
    const dlRes = await new Promise((resolve) => {
      messageListener(
        {
          type: MESSAGE_TYPES.DOWNLOAD_FILE,
          url: 'https://cdn.site.com/benchy.stl',
          filename: 'benchy.stl',
          fileType: '.stl'
        },
        {},
        resolve
      );
    });
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.downloadId, 77);
    assert.equal(downloadCalls.length, 2);

    await engine.stop();
  });
});

describe('Firefox Promise-based adapter with passive filterResponseData stream tap', () => {
  it('sniffs streamed binary STL bytes passively without issuing a Range fetch', async () => {
    const store = { [STORAGE_KEYS.DEEP_SCAN_ENABLED]: true };
    let headersListener = null;
    let messageListener = null;
    let activeFilter = null;
    let fetchCalled = false;
    const passedThroughChunks = [];
    let disconnected = false;

    const browserMock = {
      runtime: {
        getURL: (p) => `moz-extension://ff-uuid/${p}`,
        sendMessage: async () => ({}),
        onMessage: {
          addListener: (fn) => {
            messageListener = fn;
          },
          removeListener: () => {}
        }
      },
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            for (const k of keys) if (k in store) out[k] = structuredClone(store[k]);
            return out;
          },
          set: async (items) => {
            Object.assign(store, structuredClone(items));
          }
        },
        onChanged: { addListener: () => {}, removeListener: () => {} }
      },
      webRequest: {
        onHeadersReceived: {
          addListener: (fn) => {
            headersListener = fn;
          },
          removeListener: () => {}
        },
        filterResponseData: (requestId) => {
          assert.equal(requestId, 'req-42');
          activeFilter = {
            ondata: null,
            onstop: null,
            onerror: null,
            write: (buf) => passedThroughChunks.push(new Uint8Array(buf)),
            disconnect: () => {
              disconnected = true;
            },
            close: () => {}
          };
          return activeFilter;
        }
      }
    };

    let engine = null;
    const adapter = createWebExtensionHostAdapter({
      api: browserMock,
      isPromiseBased: true,
      enableStreamFilter: true,
      streamSampleBytes: 256,
      canTapStream: (event) => {
        if (!engine || !engine.shouldTapStream(event.url)) return false;
        return inspectResponseHeaders(event, { deepScanEnabled: true }).action === 'deep-scan';
      }
    });

    engine = new AuditEngine({
      adapter: {
        ...adapter,
        fetchFn: async () => {
          fetchCalled = true;
          throw new Error('Should not perform active Range fetch when Firefox stream tap attached');
        }
      },
      persistDelayMs: 0
    });
    engine.start();
    await engine.init();

    const stlBytes = makeBinaryStlPayload(10); // 84 + 500 = 584 bytes

    // Firefox uses originUrl instead of initiator
    headersListener({
      requestId: 'req-42',
      url: 'https://api.models.org/stream/opaque-99',
      method: 'GET',
      statusCode: 200,
      type: 'fetch',
      originUrl: 'https://models.org/item/99',
      responseHeaders: [
        { name: 'Content-Type', value: 'application/octet-stream' },
        { name: 'Content-Length', value: String(stlBytes.byteLength) }
      ]
    });

    assert.ok(activeFilter, 'expected Firefox filterResponseData to attach');

    // Feed 300-byte chunk -> reaches 256-byte sample threshold and disconnects!
    activeFilter.ondata({ data: stlBytes.slice(0, 300).buffer });

    // Wait a tick for async stream-sample handler
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(fetchCalled, false);
    assert.equal(disconnected, true);
    assert.equal(passedThroughChunks.length, 1);

    const state = await messageListener({ type: MESSAGE_TYPES.GET_STATE }, {});
    assert.equal(state.ok, true);
    assert.equal(state.files.length, 1);
    assert.equal(state.files[0].type, '.stl');
    assert.equal(state.files[0].filename, 'opaque-99.stl');
    assert.equal(state.files[0].hostname, 'models.org');
    assert.equal(state.files[0].detectionSource, 'stream-tap');

    await engine.stop();
  });
});

describe('Safari degraded optional APIs & UIAdapter', () => {
  it('handles missing notifications API without errors and works with UIAdapter', async () => {
    const store = { [STORAGE_KEYS.NOTIFICATIONS_ENABLED]: true };
    const safariMock = {
      runtime: {
        getURL: (p) => `safari-web-extension://safari-id/${p}`,
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_STATE) return { ok: true, files: [], settings: {} };
          return { ok: true };
        },
        onMessage: { addListener: () => {}, removeListener: () => {} }
      },
      storage: {
        local: {
          get: async () => store,
          set: async (items) => Object.assign(store, items)
        }
      },
      webRequest: {
        onHeadersReceived: { addListener: () => {}, removeListener: () => {} }
      }
      // Deliberately omit `notifications`, `downloads`, and `tabs`
    };

    const hostAdapter = createWebExtensionHostAdapter({ api: safariMock, isPromiseBased: true });
    const engine = new AuditEngine({ adapter: hostAdapter, persistDelayMs: 0 });
    await engine.init();

    // Detection with notifications enabled must NOT throw when notifications API is absent
    const res = await engine.handleNetworkEvent({
      url: 'https://cdn.apple.example/chair.usdz',
      method: 'GET',
      statusCode: 200,
      headers: [{ name: 'Content-Type', value: 'model/vnd.usdz+zip' }]
    });
    assert.equal(res.action, 'detected');
    assert.equal(res.file.type, '.usdz');

    const uiAdapter = createWebExtensionUIAdapter({ api: safariMock, isPromiseBased: true });
    assert.equal(uiAdapter.isExtensionContext(), true);
    assert.equal(uiAdapter.getAssetUrl('preview.html'), 'safari-web-extension://safari-id/preview.html');
    const state = await uiAdapter.sendMessage({ type: MESSAGE_TYPES.GET_STATE });
    assert.equal(state.ok, true);

    await engine.stop();
  });
});

describe('Cross-browser build output verification', () => {
  it('builds and validates chrome, firefox, and safari bundles with resolved ESM graphs', () => {
    for (const target of ['chrome', 'firefox', 'safari']) {
      const result = buildTarget(target);
      assert.equal(result.target, target);
      assert.ok(result.jsCount >= 12);
    }
  });
});
