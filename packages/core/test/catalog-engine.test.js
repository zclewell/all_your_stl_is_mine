import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AuditEngine,
  MESSAGE_TYPES,
  ModelCatalog,
  STORAGE_KEYS,
  groupModelsByOrigin,
  queryModels
} from '../src/index.js';

function createMemoryAdapter(initialStorage = {}, options = {}) {
  const store = { ...initialStorage };
  const storageListeners = new Set();
  const headerListeners = new Set();
  const streamListeners = new Set();
  const broadcasts = [];
  const notifications = [];
  const downloads = [];
  let messageHandler = null;

  return {
    store,
    broadcasts,
    notifications,
    downloads,
    emitHeaders(event) {
      for (const l of headerListeners) l(event);
    },
    emitStreamSample(event, bytes) {
      for (const l of streamListeners) l(event, bytes);
    },
    async sendRequest(msg) {
      return messageHandler(msg, {});
    },
    adapter: {
      fetchFn: options.fetchFn,
      isOwnRequest: options.isOwnRequest,
      storage: {
        async get(keys) {
          if (options.storageDelayMs) {
            await new Promise((r) => setTimeout(r, options.storageDelayMs));
          }
          const out = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (k in store) out[k] = structuredClone(store[k]);
          }
          return out;
        },
        async set(items) {
          Object.assign(store, structuredClone(items));
        },
        onChanged(listener) {
          storageListeners.add(listener);
          return () => storageListeners.delete(listener);
        }
      },
      network: {
        onHeadersReceived(listener) {
          headerListeners.add(listener);
          return () => headerListeners.delete(listener);
        },
        onStreamSample(listener) {
          streamListeners.add(listener);
          return () => streamListeners.delete(listener);
        }
      },
      messaging: {
        broadcast(msg) {
          broadcasts.push(msg);
        },
        onRequest(handler) {
          messageHandler = handler;
          return () => {
            messageHandler = null;
          };
        }
      },
      notifications: {
        notify(payload) {
          notifications.push(payload);
        }
      },
      downloads: {
        async download(opts) {
          downloads.push(opts);
          return downloads.length;
        }
      }
    }
  };
}

describe('ModelCatalog', () => {
  it('migrates legacy v1.0 records with "Unknown Origin" without crashing', () => {
    const catalog = new ModelCatalog();
    const added = catalog.hydrate([
      {
        url: 'https://cdn.thingiverse.com/assets/benchy.stl',
        type: '.stl',
        origin: 'Unknown Origin',
        timestamp: 1700000000000,
        size: '1.2 MB'
      },
      { url: 'javascript:alert(1)', type: '.stl' }, // invalid, ignored
      null
    ]);

    assert.equal(added, 1);
    const [item] = catalog.getAll();
    assert.equal(item.hostname, 'cdn.thingiverse.com');
    assert.equal(item.filename, 'benchy.stl');
    assert.equal(item.size, '1.2 MB');
  });

  it('evicts oldest entries when maxEntries capacity is exceeded', () => {
    const catalog = new ModelCatalog({ maxEntries: 2 });
    catalog.add({ url: 'https://a.com/1.stl', type: '.stl', timestamp: 100 });
    catalog.add({ url: 'https://a.com/2.stl', type: '.stl', timestamp: 200 });
    catalog.add({ url: 'https://a.com/3.stl', type: '.stl', timestamp: 300 });

    assert.equal(catalog.size, 2);
    assert.equal(catalog.has('https://a.com/1.stl'), false);
    assert.equal(catalog.has('https://a.com/2.stl'), true);
    assert.equal(catalog.has('https://a.com/3.stl'), true);
  });

  it('queries by search, format, sort order, and groups by origin', () => {
    const catalog = new ModelCatalog();
    catalog.add({
      url: 'https://cdn.a.com/gear.stl',
      type: '.stl',
      origin: 'https://printables.com',
      sizeBytes: 5000,
      timestamp: 100
    });
    catalog.add({
      url: 'https://cdn.b.com/helmet.glb',
      type: '.glb',
      origin: 'https://sketchfab.com',
      sizeBytes: 25000,
      timestamp: 300
    });
    catalog.add({
      url: 'https://cdn.a.com/mount.stl',
      type: '.stl',
      origin: 'https://printables.com',
      sizeBytes: 1500,
      timestamp: 200
    });

    const all = catalog.getAll();
    assert.equal(queryModels(all, { search: 'sketchfab' }).length, 1);
    assert.equal(queryModels(all, { types: ['.stl'] }).length, 2);
    assert.equal(queryModels(all, { sortBy: 'size', sortDir: 'desc' })[0].filename, 'helmet.glb');

    const groups = groupModelsByOrigin(all);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].hostname, 'sketchfab.com');
    assert.equal(groups[1].hostname, 'printables.com');
    assert.equal(groups[1].files.length, 2);
    assert.equal(groups[1].totalBytes, 6500);
  });
});

describe('AuditEngine', () => {
  it('prevents MV3 cold-start race condition from wiping persisted files', async () => {
    const mock = createMemoryAdapter(
      {
        [STORAGE_KEYS.FOUND_FILES]: [
          {
            url: 'https://old.site.com/existing.stl',
            type: '.stl',
            origin: 'https://old.site.com',
            timestamp: 1000,
            size: '500 KB'
          }
        ]
      },
      { storageDelayMs: 25 }
    );

    const engine = new AuditEngine({ adapter: mock.adapter, persistDelayMs: 0 });
    engine.start();

    // Immediately fire a network event AND a GET_STATE message before storage.get resolves
    const [eventRes, stateRes] = await Promise.all([
      engine.handleNetworkEvent({
        url: 'https://new.site.com/fresh.glb',
        method: 'GET',
        statusCode: 200,
        headers: [{ name: 'Content-Type', value: 'model/gltf-binary' }]
      }),
      mock.sendRequest({ type: MESSAGE_TYPES.GET_STATE })
    ]);

    await engine.flush();

    assert.equal(eventRes.action, 'detected');
    assert.equal(stateRes.ok, true);
    // Both old and new files MUST survive in memory AND storage!
    assert.equal(engine.catalog.size, 2);
    assert.equal(mock.store[STORAGE_KEYS.FOUND_FILES].length, 2);

    await engine.stop();
  });

  it('prevents deep-scan self-interception infinite loops', async () => {
    let fetchCount = 0;
    const mock = createMemoryAdapter(
      { [STORAGE_KEYS.DEEP_SCAN_ENABLED]: true },
      {
        fetchFn: async (url) => {
          fetchCount++;
          // Simulate browser webRequest firing onHeadersReceived for the extension's own Range fetch!
          await engine.handleNetworkEvent({
            url,
            method: 'GET',
            statusCode: 206,
            resourceType: 'xmlhttprequest',
            headers: [
              { name: 'Content-Type', value: 'application/octet-stream' },
              { name: 'Content-Length', value: '512' }
            ]
          });
          return {
            ok: true,
            status: 206,
            headers: new Headers({ 'content-type': 'application/octet-stream' }),
            arrayBuffer: async () => new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]).buffer
          };
        }
      }
    );

    const engine = new AuditEngine({ adapter: mock.adapter, persistDelayMs: 0 });
    await engine.init();

    await engine.handleNetworkEvent({
      url: 'https://cdn.site.com/not-a-3d-file.bin',
      method: 'GET',
      statusCode: 200,
      resourceType: 'xmlhttprequest',
      headers: [
        { name: 'Content-Type', value: 'application/octet-stream' },
        { name: 'Content-Length', value: '4096' }
      ]
    });

    assert.equal(fetchCount, 1);
    assert.equal(engine.catalog.size, 0);
  });

  it('throttles burst notifications and supports passive stream-tap samples', async () => {
    let now = 10_000;
    const mock = createMemoryAdapter({
      [STORAGE_KEYS.NOTIFICATIONS_ENABLED]: true,
      [STORAGE_KEYS.DEEP_SCAN_ENABLED]: true
    });

    const engine = new AuditEngine({
      adapter: mock.adapter,
      persistDelayMs: 0,
      notificationCooldownMs: 1500,
      now: () => now
    });
    engine.start();

    // Burst of 3 detections within 10ms should only trigger 1 OS notification
    await engine.handleNetworkEvent({ url: 'https://a.com/1.stl', statusCode: 200 });
    await engine.handleNetworkEvent({ url: 'https://a.com/2.stl', statusCode: 200 });
    await engine.handleNetworkEvent({ url: 'https://a.com/3.stl', statusCode: 200 });
    assert.equal(mock.notifications.length, 1);

    // After cooldown expires, passive stream tap triggers a new notification
    now += 2000;
    const glb = new Uint8Array(16);
    glb.set([0x67, 0x6c, 0x54, 0x46], 0);
    new DataView(glb.buffer).setUint32(4, 2, true);
    new DataView(glb.buffer).setUint32(8, 2048, true);

    const tapped = await engine.handleStreamSample(
      {
        url: 'https://cdn.site.com/stream/abc',
        initiator: 'https://site.com',
        headers: [{ name: 'Content-Length', value: '2048' }]
      },
      glb
    );

    assert.equal(tapped?.type, '.glb');
    assert.equal(tapped?.detectionSource, 'stream-tap');
    assert.equal(mock.notifications.length, 2);

    // Message handling: download, remove, clear
    const dl = await mock.sendRequest({
      type: MESSAGE_TYPES.DOWNLOAD_FILE,
      url: 'https://cdn.site.com/stream/abc',
      filename: 'abc',
      fileType: '.glb'
    });
    assert.equal(dl.ok, true);
    assert.equal(mock.downloads[0].filename, 'abc.glb');

    await mock.sendRequest({ type: MESSAGE_TYPES.REMOVE_FILE, url: 'https://a.com/1.stl' });
    assert.equal(engine.catalog.size, 3);

    await mock.sendRequest({ type: MESSAGE_TYPES.CLEAR_FILES });
    assert.equal(engine.catalog.size, 0);
    assert.equal(mock.store[STORAGE_KEYS.FOUND_FILES].length, 0);

    await engine.stop();
  });
});
