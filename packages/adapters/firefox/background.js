// Firefox MV3 background entrypoint.
// Uses Firefox's passive webRequest.filterResponseData stream tap when Deep Scan is enabled
// to sniff streamed bytes in-flight without issuing redundant Range requests.
import { AuditEngine, inspectResponseHeaders } from './core/index.js';
import { createWebExtensionHostAdapter } from './adapter/host-adapter.js';

let engine = null;

const adapter = createWebExtensionHostAdapter({
  enableStreamFilter: true,
  canTapStream: (event) => {
    if (!engine || !engine.shouldTapStream(event.url)) return false;
    return inspectResponseHeaders(event, { deepScanEnabled: true }).action === 'deep-scan';
  }
});

engine = new AuditEngine({ adapter });
engine.start();
