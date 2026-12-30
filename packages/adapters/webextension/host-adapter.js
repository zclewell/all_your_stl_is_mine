// packages/adapters/webextension/host-adapter.js
// Adapts WebExtension background APIs (Chrome MV3, Firefox MV3, Safari Web Extensions)
// to the platform-agnostic AuditEngine HostAdapter contract.

import { callExtensionApi, resolveExtensionApi } from './api.js';

const DEFAULT_STREAM_SAMPLE_BYTES = 2048;

function concatUint8Arrays(chunks, totalLength) {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Attaches a non-blocking Firefox `webRequest.filterResponseData` stream tap that
 * copies at most `maxBytes` from the live response body and disconnects immediately
 * so the rest of the stream flows at native browser speed.
 */
function tryAttachStreamFilter(api, requestId, event, maxBytes, onSample) {
  if (typeof api.webRequest?.filterResponseData !== 'function' || !requestId) {
    return false;
  }

  let filter;
  try {
    filter = api.webRequest.filterResponseData(requestId);
  } catch {
    return false;
  }

  const chunks = [];
  let collected = 0;
  let emitted = false;

  const emitOnce = () => {
    if (emitted || collected === 0) return;
    emitted = true;
    try {
      onSample(event, concatUint8Arrays(chunks, collected));
    } catch {
      // Never disrupt response passthrough
    }
  };

  filter.ondata = (dataEvent) => {
    try {
      filter.write(dataEvent.data);
    } catch {
      // Stream may already be closing
    }

    if (!emitted && dataEvent.data) {
      const incoming = new Uint8Array(dataEvent.data);
      const remaining = maxBytes - collected;
      if (remaining > 0) {
        const slice = incoming.length > remaining ? incoming.subarray(0, remaining) : incoming;
        chunks.push(new Uint8Array(slice));
        collected += slice.length;
      }

      if (collected >= maxBytes) {
        emitOnce();
        try {
          filter.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      }
    }
  };

  filter.onstop = () => {
    emitOnce();
    try {
      filter.close();
    } catch {
      // Ignore close errors
    }
  };

  filter.onerror = () => {
    // Allow request to fail naturally without throwing in listener
  };

  return true;
}

/**
 * Creates a HostAdapter for AuditEngine backed by standard WebExtension APIs.
 *
 * Works across:
 * - Chrome / Edge / Brave / Arc (Manifest V3 service worker)
 * - Firefox (Manifest V3 event/module script + optional passive `filterResponseData`)
 * - Safari Web Extensions (Manifest V3 service worker with graceful API fallbacks)
 */
export function createWebExtensionHostAdapter(options = {}) {
  const env = resolveExtensionApi(options);
  const { api, isPromiseBased } = env;

  if (!api) {
    throw new Error('No WebExtension API (`browser` or `chrome`) found in this environment.');
  }

  const enableStreamFilter = Boolean(options.enableStreamFilter);
  const streamSampleBytes = options.streamSampleBytes ?? DEFAULT_STREAM_SAMPLE_BYTES;
  const canTapStream = typeof options.canTapStream === 'function' ? options.canTapStream : null;
  const iconPath = options.iconPath || 'assets/icon-128.png';
  const rawExtensionUrl =
    typeof api.runtime?.getURL === 'function' ? api.runtime.getURL('') : '';
  const extensionOrigin = rawExtensionUrl.replace(/\/+$/, '');

  const streamSampleListeners = new Set();

  const matchesExtensionOrigin = (candidate) => {
    if (!extensionOrigin || typeof candidate !== 'string') return false;
    return candidate === extensionOrigin || candidate.startsWith(`${extensionOrigin}/`);
  };

  const isOwnRequest = (event) => {
    if (!extensionOrigin || !event) return false;
    return matchesExtensionOrigin(event.url) || matchesExtensionOrigin(event.initiator);
  };

  const emitStreamSample = (event, sampleBytes) => {
    for (const listener of streamSampleListeners) {
      try {
        listener(event, sampleBytes);
      } catch {
        // Isolate listener failures
      }
    }
  };

  return {
    isOwnRequest,

    storage: {
      async get(keys) {
        if (!api.storage?.local) return {};
        return (await callExtensionApi(api.storage.local, 'get', [keys], env)) || {};
      },

      async set(items) {
        if (!api.storage?.local) return;
        await callExtensionApi(api.storage.local, 'set', [items], env);
      },

      onChanged(listener) {
        if (!api.storage?.onChanged?.addListener) return () => {};
        const wrapped = (changes, areaName) => {
          if (areaName === 'local') {
            listener(changes);
          }
        };
        api.storage.onChanged.addListener(wrapped);
        return () => {
          api.storage.onChanged.removeListener?.(wrapped);
        };
      }
    },

    network: {
      onHeadersReceived(listener) {
        if (!api.webRequest?.onHeadersReceived?.addListener) return () => {};

        const wrapped = (details) => {
          // Chrome supplies `initiator`; Firefox/Safari supply `originUrl` / `documentUrl`
          const initiator =
            details.initiator || details.originUrl || details.documentUrl || null;

          const event = {
            url: details.url,
            method: details.method || 'GET',
            statusCode: details.statusCode,
            resourceType: details.type,
            initiator,
            tabId: typeof details.tabId === 'number' ? details.tabId : null,
            frameId: typeof details.frameId === 'number' ? details.frameId : 0,
            requestId: details.requestId,
            headers: details.responseHeaders || [],
            timestamp:
              typeof details.timeStamp === 'number' && Number.isFinite(details.timeStamp)
                ? Math.round(details.timeStamp)
                : Date.now(),
            skipActiveDeepScan: false
          };

          // Firefox passive stream tap: inspect the live response body without issuing
          // a second Range fetch when deep scanning is enabled for this request.
          if (
            enableStreamFilter &&
            !isOwnRequest(event) &&
            streamSampleListeners.size > 0 &&
            (!canTapStream || canTapStream(event))
          ) {
            const attached = tryAttachStreamFilter(
              api,
              details.requestId,
              event,
              streamSampleBytes,
              emitStreamSample
            );
            if (attached) {
              event.skipActiveDeepScan = true;
            }
          }

          listener(event);
        };

        api.webRequest.onHeadersReceived.addListener(
          wrapped,
          { urls: ['<all_urls>'] },
          ['responseHeaders']
        );

        return () => {
          api.webRequest.onHeadersReceived.removeListener?.(wrapped);
        };
      },

      onStreamSample(listener) {
        streamSampleListeners.add(listener);
        return () => {
          streamSampleListeners.delete(listener);
        };
      }
    },

    tabs: {
      async sendToFrame(tabId, frameId, message) {
        if (!api.tabs?.sendMessage || typeof tabId !== 'number' || tabId < 0) return;
        const opts = typeof frameId === 'number' && frameId >= 0 ? { frameId } : undefined;
        const args = opts ? [tabId, message, opts] : [tabId, message];
        try {
          await callExtensionApi(api.tabs, 'sendMessage', args, env);
        } catch {
          // Content script may not be loaded in this frame or tab was closed
        }
      },

      async openPage(relativePath) {
        if (!api.tabs?.create) {
          throw new Error('Tabs API is not supported in this browser.');
        }
        const url =
          typeof api.runtime?.getURL === 'function' ? api.runtime.getURL(relativePath) : relativePath;
        return callExtensionApi(api.tabs, 'create', [{ url }], env);
      },

      onTabRemoved(listener) {
        if (!api.tabs?.onRemoved?.addListener) return () => {};
        const wrapped = (tabId) => listener(tabId);
        api.tabs.onRemoved.addListener(wrapped);
        return () => {
          api.tabs.onRemoved.removeListener?.(wrapped);
        };
      }
    },

    messaging: {
      async broadcast(message) {
        if (!api.runtime?.sendMessage) return;
        try {
          await callExtensionApi(api.runtime, 'sendMessage', [message], env);
        } catch {
          // Expected when no popup or inspector tab is currently open
        }
      },

      onRequest(handler) {
        if (!api.runtime?.onMessage?.addListener) return () => {};

        const normalizeSender = (sender) => ({
          tabId: typeof sender?.tab?.id === 'number' ? sender.tab.id : null,
          frameId: typeof sender?.frameId === 'number' ? sender.frameId : 0,
          url: sender?.url || sender?.tab?.url || null
        });

        const wrapped = (request, sender, sendResponse) => {
          const normalizedSender = normalizeSender(sender);

          if (isPromiseBased) {
            return Promise.resolve(handler(request, normalizedSender)).catch((err) => ({
              ok: false,
              error: err instanceof Error ? err.message : 'Unexpected background error.'
            }));
          }

          Promise.resolve(handler(request, normalizedSender))
            .then((response) => {
              sendResponse(response);
            })
            .catch((err) => {
              sendResponse({
                ok: false,
                error: err instanceof Error ? err.message : 'Unexpected background error.'
              });
            });
          return true; // Keep Chrome message channel open for async response
        };

        api.runtime.onMessage.addListener(wrapped);
        return () => {
          api.runtime.onMessage.removeListener?.(wrapped);
        };
      }
    },

    notifications: {
      async notify({ title, message }) {
        if (!api.notifications?.create) return;
        const iconUrl =
          typeof api.runtime?.getURL === 'function' ? api.runtime.getURL(iconPath) : iconPath;
        await callExtensionApi(
          api.notifications,
          'create',
          [
            {
              type: 'basic',
              iconUrl,
              title,
              message
            }
          ],
          env
        );
      }
    },

    downloads: {
      async download({ url, filename }) {
        if (!api.downloads?.download) {
          throw new Error('Downloads API is not supported in this browser.');
        }

        const optionsWithName = {
          url,
          conflictAction: 'uniquify'
        };
        if (filename) {
          optionsWithName.filename = filename;
        }

        try {
          return await callExtensionApi(api.downloads, 'download', [optionsWithName], env);
        } catch (err) {
          // Some browsers/OS policies reject suggested filenames; retry with browser default
          if (filename) {
            return await callExtensionApi(
              api.downloads,
              'download',
              [{ url, conflictAction: 'uniquify' }],
              env
            );
          }
          throw err;
        }
      }
    }
  };
}
