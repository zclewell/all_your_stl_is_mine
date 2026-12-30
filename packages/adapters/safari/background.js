// Safari Web Extension MV3 background entrypoint.
import { AuditEngine } from './core/index.js';
import { createWebExtensionHostAdapter } from './adapter/host-adapter.js';

const adapter = createWebExtensionHostAdapter();
const engine = new AuditEngine({ adapter });
engine.start();
