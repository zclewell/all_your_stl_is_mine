// packages/core/src/engine.js
// Runtime-agnostic orchestrator connecting stream inspection, deep scanning, catalog state, and HostAdapter.

import { ModelCatalog } from './catalog.js';
import { DeepScanner } from './deep-scanner.js';
import {
  createDetectedModelRecord,
  inspectResponseHeaders,
  inspectStreamSample
} from './inspector.js';
import { isInspectableUrl, sanitizeFilename } from './metadata.js';

export const STORAGE_KEYS = Object.freeze({
  FOUND_FILES: 'foundFiles',
  NOTIFICATIONS_ENABLED: 'notificationsEnabled',
  DEEP_SCAN_ENABLED: 'deepScanEnabled',
  VIEWPORT_OVERLAY_ENABLED: 'viewportOverlayEnabled'
});

export const MESSAGE_TYPES = Object.freeze({
  GET_STATE: 'GET_STATE',
  GET_FILES: 'GET_FILES',
  GET_FRAME_MODELS: 'GET_FRAME_MODELS',
  REPORT_DOM_MODELS: 'REPORT_DOM_MODELS',
  OPEN_PREVIEW: 'OPEN_PREVIEW',
  REMOVE_FILE: 'REMOVE_FILE',
  CLEAR_FILES: 'CLEAR_FILES',
  UPDATE_SETTINGS: 'UPDATE_SETTINGS',
  DOWNLOAD_FILE: 'DOWNLOAD_FILE',
  NEW_FILE: 'NEW_FILE',
  FILE_UPDATED: 'FILE_UPDATED',
  FILE_REMOVED: 'FILE_REMOVED',
  FILES_CLEARED: 'FILES_CLEARED',
  SETTINGS_UPDATED: 'SETTINGS_UPDATED',
  FRAME_MODELS_UPDATED: 'FRAME_MODELS_UPDATED'
});

const DEFAULT_SETTINGS = Object.freeze({
  notificationsEnabled: false,
  deepScanEnabled: false,
  viewportOverlayEnabled: true
});

const MAX_TRACKED_FRAMES = 200;

function makeFrameKey(tabId, frameId) {
  if (typeof tabId !== 'number' || tabId < 0) return null;
  const fId = typeof frameId === 'number' && frameId >= 0 ? frameId : 0;
  return `${tabId}:${fId}`;
}

function parseFrameKey(key) {
  const [tabStr, frameStr] = key.split(':');
  return {
    tabId: Number.parseInt(tabStr, 10),
    frameId: Number.parseInt(frameStr, 10)
  };
}

/**
 * AuditEngine coordinates 3D model stream interception independently of Chrome,
 * Firefox, Safari, or any specific host environment.
 *
 * HostAdapter contract:
 * - `storage`: `{ get(keys), set(items), onChanged?(listener) }`
 * - `network?`: `{ onHeadersReceived(listener), onStreamSample?(listener) }`
 * - `messaging?`: `{ broadcast(message), onRequest(handler) }`
 * - `tabs?`: `{ sendToFrame?(tabId, frameId, message), openPage?(relativePath), onTabRemoved?(listener) }`
 * - `notifications?`: `{ notify({ title, message }) }`
 * - `downloads?`: `{ download({ url, filename }) }`
 * - `fetchFn?`: custom fetch implementation for DeepScanner
 * - `isOwnRequest?(event)`: returns true if request originated from the host extension itself
 */
export class AuditEngine {
  constructor(options = {}) {
    if (!options.adapter || !options.adapter.storage) {
      throw new Error('AuditEngine requires an adapter with a storage interface.');
    }

    this._adapter = options.adapter;
    this._catalog = new ModelCatalog(options.catalogOptions);
    this._deepScanner = new DeepScanner({
      ...(options.scannerOptions || {}),
      fetchFn: options.adapter.fetchFn || options.scannerOptions?.fetchFn,
      now: options.now || options.scannerOptions?.now
    });
    this._inspectorOptions = options.inspectorOptions || {};
    this._persistDelayMs = options.persistDelayMs ?? 150;
    this._notificationCooldownMs = options.notificationCooldownMs ?? 1500;
    this._now = options.now || (() => Date.now());

    this._settings = { ...DEFAULT_SETTINGS };
    this._frameModels = new Map();
    this._initPromise = null;
    this._persistTimer = null;
    this._persistDirty = false;
    this._writeQueue = Promise.resolve();
    this._lastNotificationAt = 0;
    this._unsubscribers = [];
    this._started = false;
  }

  get catalog() {
    return this._catalog;
  }

  get deepScanner() {
    return this._deepScanner;
  }

  get settings() {
    return { ...this._settings };
  }

  /**
   * Idempotently hydrates persisted files and settings from storage.
   * Safe against MV3 service worker wakeup races: every state-reading or
   * state-mutating method awaits `init()` before touching the catalog.
   */
  init() {
    if (this._initPromise) {
      return this._initPromise;
    }

    this._initPromise = (async () => {
      const stored = await this._adapter.storage.get([
        STORAGE_KEYS.FOUND_FILES,
        STORAGE_KEYS.NOTIFICATIONS_ENABLED,
        STORAGE_KEYS.DEEP_SCAN_ENABLED,
        STORAGE_KEYS.VIEWPORT_OVERLAY_ENABLED
      ]);

      if (stored && Array.isArray(stored[STORAGE_KEYS.FOUND_FILES])) {
        this._catalog.hydrate(stored[STORAGE_KEYS.FOUND_FILES]);
        // Re-index any hydrated frame associations
        for (const model of this._catalog.getAll()) {
          this._trackFrameModel(model.tabId, model.frameId, model.url);
        }
      }

      if (stored) {
        if (typeof stored[STORAGE_KEYS.NOTIFICATIONS_ENABLED] === 'boolean') {
          this._settings.notificationsEnabled = stored[STORAGE_KEYS.NOTIFICATIONS_ENABLED];
        }
        if (typeof stored[STORAGE_KEYS.DEEP_SCAN_ENABLED] === 'boolean') {
          this._settings.deepScanEnabled = stored[STORAGE_KEYS.DEEP_SCAN_ENABLED];
        }
        if (typeof stored[STORAGE_KEYS.VIEWPORT_OVERLAY_ENABLED] === 'boolean') {
          this._settings.viewportOverlayEnabled = stored[STORAGE_KEYS.VIEWPORT_OVERLAY_ENABLED];
        }
      }

      if (typeof this._adapter.storage.onChanged === 'function') {
        const unsub = this._adapter.storage.onChanged((changes) => {
          this._handleStorageChanges(changes);
        });
        if (typeof unsub === 'function') {
          this._unsubscribers.push(unsub);
        }
      }
    })();

    return this._initPromise;
  }

  /**
   * Attaches network, tab, and messaging listeners from the adapter and kicks off hydration.
   * Returns a `stop()` teardown function.
   */
  start() {
    if (this._started) {
      return () => this.stop();
    }
    this._started = true;

    this.init().catch(() => {});

    if (this._adapter.network?.onHeadersReceived) {
      const unsubHeaders = this._adapter.network.onHeadersReceived((event) => {
        this.handleNetworkEvent(event).catch(() => {});
      });
      if (typeof unsubHeaders === 'function') {
        this._unsubscribers.push(unsubHeaders);
      }
    }

    if (this._adapter.network?.onStreamSample) {
      const unsubStream = this._adapter.network.onStreamSample((event, sampleBytes) => {
        this.handleStreamSample(event, sampleBytes).catch(() => {});
      });
      if (typeof unsubStream === 'function') {
        this._unsubscribers.push(unsubStream);
      }
    }

    if (this._adapter.tabs?.onTabRemoved) {
      const unsubTab = this._adapter.tabs.onTabRemoved((tabId) => {
        this._clearTabFrames(tabId);
      });
      if (typeof unsubTab === 'function') {
        this._unsubscribers.push(unsubTab);
      }
    }

    if (this._adapter.messaging?.onRequest) {
      const unsubMsg = this._adapter.messaging.onRequest((request, sender) =>
        this.handleMessage(request, sender)
      );
      if (typeof unsubMsg === 'function') {
        this._unsubscribers.push(unsubMsg);
      }
    }

    return () => this.stop();
  }

  async stop() {
    this._started = false;
    while (this._unsubscribers.length > 0) {
      const unsub = this._unsubscribers.pop();
      try {
        unsub();
      } catch {
        // Ignore teardown errors
      }
    }
    await this.flush();
  }

  _trackFrameModel(tabId, frameId, url) {
    const key = makeFrameKey(tabId, frameId);
    if (!key || !url) return;
    let urls = this._frameModels.get(key);
    if (!urls) {
      urls = new Set();
      this._frameModels.set(key, urls);
      while (this._frameModels.size > MAX_TRACKED_FRAMES) {
        const oldest = this._frameModels.keys().next().value;
        this._frameModels.delete(oldest);
      }
    }
    urls.add(url);
  }

  _clearTabFrames(tabId) {
    if (typeof tabId !== 'number') return;
    const prefix = `${tabId}:`;
    for (const key of Array.from(this._frameModels.keys())) {
      if (key.startsWith(prefix)) {
        this._frameModels.delete(key);
      }
    }
  }

  getModelsForFrame(tabId, frameId = 0) {
    const key = makeFrameKey(tabId, frameId);
    if (!key) return [];
    const urls = this._frameModels.get(key);
    if (!urls || urls.size === 0) return [];
    const models = [];
    for (const url of urls) {
      const item = this._catalog.get(url);
      if (item) {
        models.push(item);
      } else {
        urls.delete(url);
      }
    }
    return models.sort((a, b) => b.timestamp - a.timestamp);
  }

  _notifyFrame(tabId, frameId = 0) {
    if (!this._adapter.tabs?.sendToFrame) return;
    if (typeof tabId !== 'number' || tabId < 0) return;
    const fId = typeof frameId === 'number' && frameId >= 0 ? frameId : 0;
    const models = this.getModelsForFrame(tabId, fId);
    try {
      const res = this._adapter.tabs.sendToFrame(tabId, fId, {
        type: MESSAGE_TYPES.FRAME_MODELS_UPDATED,
        enabled: this._settings.viewportOverlayEnabled,
        models
      });
      if (res && typeof res.catch === 'function') {
        res.catch(() => {});
      }
    } catch {
      // Frame may have navigated or closed
    }
  }

  _notifyAllTrackedFrames() {
    for (const key of this._frameModels.keys()) {
      const { tabId, frameId } = parseFrameKey(key);
      this._notifyFrame(tabId, frameId);
    }
  }

  _handleStorageChanges(changes) {
    if (!changes || typeof changes !== 'object') return;
    let settingsChanged = false;
    let overlayChanged = false;

    if (changes[STORAGE_KEYS.NOTIFICATIONS_ENABLED]?.newValue !== undefined) {
      const next = Boolean(changes[STORAGE_KEYS.NOTIFICATIONS_ENABLED].newValue);
      if (next !== this._settings.notificationsEnabled) {
        this._settings.notificationsEnabled = next;
        settingsChanged = true;
      }
    }

    if (changes[STORAGE_KEYS.DEEP_SCAN_ENABLED]?.newValue !== undefined) {
      const next = Boolean(changes[STORAGE_KEYS.DEEP_SCAN_ENABLED].newValue);
      if (next !== this._settings.deepScanEnabled) {
        this._settings.deepScanEnabled = next;
        settingsChanged = true;
      }
    }

    if (changes[STORAGE_KEYS.VIEWPORT_OVERLAY_ENABLED]?.newValue !== undefined) {
      const next = Boolean(changes[STORAGE_KEYS.VIEWPORT_OVERLAY_ENABLED].newValue);
      if (next !== this._settings.viewportOverlayEnabled) {
        this._settings.viewportOverlayEnabled = next;
        settingsChanged = true;
        overlayChanged = true;
      }
    }

    if (settingsChanged) {
      this._broadcast({
        type: MESSAGE_TYPES.SETTINGS_UPDATED,
        settings: this.settings
      });
      if (overlayChanged) {
        this._notifyAllTrackedFrames();
      }
    }
  }

  /**
   * Synchronous check usable by stream-tapping adapters (like Firefox `filterResponseData`)
   * before response headers arrive to decide whether deep scanning is enabled and whether
   * a URL is an active self-probe.
   */
  shouldTapStream(url) {
    if (!this._settings.deepScanEnabled) return false;
    if (!isInspectableUrl(url)) return false;
    if (this._deepScanner.isActiveProbe(url)) return false;
    if (this._catalog.has(url)) return false;
    return true;
  }

  /**
   * Processes a normalized network response event.
   */
  async handleNetworkEvent(event) {
    if (!event || typeof event.url !== 'string') {
      return { action: 'ignore', reason: 'invalid-event' };
    }

    // Fast synchronous loop guards before awaiting anything
    if (this._deepScanner.isActiveProbe(event.url)) {
      return { action: 'ignore', reason: 'active-deep-scan-probe' };
    }
    if (typeof this._adapter.isOwnRequest === 'function' && this._adapter.isOwnRequest(event)) {
      return { action: 'ignore', reason: 'extension-own-request' };
    }

    await this.init();

    // Reset per-frame tracking when a frame navigates to a new HTML document
    if (
      (event.resourceType === 'main_frame' || event.resourceType === 'sub_frame') &&
      typeof event.tabId === 'number' &&
      event.tabId >= 0
    ) {
      const navKey = makeFrameKey(event.tabId, event.frameId);
      if (navKey) this._frameModels.delete(navKey);
    }

    const inspection = inspectResponseHeaders(event, {
      ...this._inspectorOptions,
      deepScanEnabled: this._settings.deepScanEnabled
    });

    if (inspection.action === 'detected') {
      const recordOutcome = this._recordModel(inspection.file);
      return { ...inspection, ...recordOutcome };
    }

    if (inspection.action === 'deep-scan') {
      // If already captured globally, still associate it with this tab/frame for viewport overlay
      if (this._catalog.has(event.url)) {
        const existing = this._catalog.get(event.url);
        this._trackFrameModel(event.tabId, event.frameId, existing.url);
        this._notifyFrame(event.tabId, event.frameId);
        return { action: 'ignore', reason: 'already-captured' };
      }

      if (event.sampleBytes) {
        const matched = inspectStreamSample(event, event.sampleBytes, {
          detectionSource: 'stream-tap'
        });
        if (matched) {
          const recordOutcome = this._recordModel(matched);
          return { action: 'detected', detectionSource: 'stream-tap', file: matched, ...recordOutcome };
        }
        return { action: 'ignore', reason: 'stream-sample-no-match' };
      }

      if (event.skipActiveDeepScan) {
        return { action: 'deferred-stream-tap', candidate: inspection.candidate };
      }

      const matched = await this._deepScanner.scan(inspection.candidate);
      if (matched) {
        const recordOutcome = this._recordModel(matched);
        return { action: 'detected', detectionSource: matched.detectionSource, file: matched, ...recordOutcome };
      }
      return { action: 'ignore', reason: 'deep-scan-no-match' };
    }

    return inspection;
  }

  /**
   * Processes raw initial bytes tapped directly from a live response stream
   * (e.g. Firefox `webRequest.filterResponseData` or a Node/MITM proxy).
   */
  async handleStreamSample(event, sampleBytes) {
    if (!event || !sampleBytes) return null;
    if (this._deepScanner.isActiveProbe(event.url)) return null;
    if (typeof this._adapter.isOwnRequest === 'function' && this._adapter.isOwnRequest(event)) {
      return null;
    }

    await this.init();

    if (!this._settings.deepScanEnabled && !event.forceSniff) {
      return null;
    }
    if (this._catalog.has(event.url)) {
      this._trackFrameModel(event.tabId, event.frameId, event.url);
      this._notifyFrame(event.tabId, event.frameId);
      return null;
    }

    const matched = inspectStreamSample(event, sampleBytes, {
      detectionSource: 'stream-tap'
    });
    if (!matched) return null;

    this._recordModel(matched);
    return matched;
  }

  _recordModel(file) {
    const { added, updated, model } = this._catalog.add(file);
    if (!model) {
      return { added: false, updated: false, model: null };
    }

    const targetTabId = typeof file.tabId === 'number' && file.tabId >= 0 ? file.tabId : model.tabId;
    const targetFrameId = typeof file.frameId === 'number' && file.frameId >= 0 ? file.frameId : (model.frameId ?? 0);

    if (targetTabId !== null) {
      this._trackFrameModel(targetTabId, targetFrameId, model.url);
      this._notifyFrame(targetTabId, targetFrameId);
    }

    if (!added && !updated) {
      return { added: false, updated: false, model };
    }

    this._schedulePersist();

    if (added) {
      this._broadcast({ type: MESSAGE_TYPES.NEW_FILE, file: model });
      this._maybeNotify(model);
    } else if (updated) {
      this._broadcast({ type: MESSAGE_TYPES.FILE_UPDATED, file: model });
    }

    return { added, updated, model };
  }

  _maybeNotify(model) {
    if (!this._settings.notificationsEnabled) return;
    if (!this._adapter.notifications?.notify) return;

    const now = this._now();
    if (now - this._lastNotificationAt < this._notificationCooldownMs) {
      return;
    }
    this._lastNotificationAt = now;

    Promise.resolve(
      this._adapter.notifications.notify({
        title: '3D Model Detected',
        message: `${model.filename} (${model.type.replace('.', '').toUpperCase()}, ${model.size})`
      })
    ).catch(() => {});
  }

  _broadcast(message) {
    if (!this._adapter.messaging?.broadcast) return;
    try {
      const result = this._adapter.messaging.broadcast(message);
      if (result && typeof result.catch === 'function') {
        result.catch(() => {});
      }
    } catch {
      // No receivers connected
    }
  }

  _schedulePersist() {
    this._persistDirty = true;
    if (this._persistDelayMs <= 0) {
      this.flush().catch(() => {});
      return;
    }
    if (this._persistTimer !== null) return;

    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.flush().catch(() => {});
    }, this._persistDelayMs);
  }

  /**
   * Flushes any pending catalog mutations to storage in strict serialized order.
   */
  flush() {
    if (this._persistTimer !== null) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    if (!this._persistDirty) {
      return this._writeQueue;
    }

    this._persistDirty = false;
    const snapshot = this._catalog.toJSON();
    this._writeQueue = this._writeQueue
      .catch(() => {})
      .then(() =>
        this._adapter.storage.set({
          [STORAGE_KEYS.FOUND_FILES]: snapshot
        })
      );
    return this._writeQueue;
  }

  async getState() {
    await this.init();
    return {
      files: this._catalog.getAll(),
      settings: this.settings
    };
  }

  async removeFile(url) {
    await this.init();
    const removed = this._catalog.remove(url);
    if (removed) {
      const affectedFrames = [];
      for (const [key, urls] of this._frameModels.entries()) {
        if (urls.delete(url)) {
          affectedFrames.push(parseFrameKey(key));
        }
      }
      this._persistDirty = true;
      await this.flush();
      this._broadcast({ type: MESSAGE_TYPES.FILE_REMOVED, url });
      for (const { tabId, frameId } of affectedFrames) {
        this._notifyFrame(tabId, frameId);
      }
    }
    return removed;
  }

  async clearFiles() {
    await this.init();
    const trackedFrames = Array.from(this._frameModels.keys()).map(parseFrameKey);
    this._catalog.clear();
    this._frameModels.clear();
    this._deepScanner.clearNegativeCache();
    this._persistDirty = true;
    await this.flush();
    this._broadcast({ type: MESSAGE_TYPES.FILES_CLEARED });
    for (const { tabId, frameId } of trackedFrames) {
      this._notifyFrame(tabId, frameId);
    }
    return true;
  }

  async updateSettings(patch) {
    await this.init();
    const toPersist = {};
    let overlayChanged = false;

    if (typeof patch?.notificationsEnabled === 'boolean') {
      this._settings.notificationsEnabled = patch.notificationsEnabled;
      toPersist[STORAGE_KEYS.NOTIFICATIONS_ENABLED] = patch.notificationsEnabled;
    }
    if (typeof patch?.deepScanEnabled === 'boolean') {
      this._settings.deepScanEnabled = patch.deepScanEnabled;
      toPersist[STORAGE_KEYS.DEEP_SCAN_ENABLED] = patch.deepScanEnabled;
    }
    if (typeof patch?.viewportOverlayEnabled === 'boolean') {
      if (this._settings.viewportOverlayEnabled !== patch.viewportOverlayEnabled) {
        overlayChanged = true;
      }
      this._settings.viewportOverlayEnabled = patch.viewportOverlayEnabled;
      toPersist[STORAGE_KEYS.VIEWPORT_OVERLAY_ENABLED] = patch.viewportOverlayEnabled;
    }

    if (Object.keys(toPersist).length > 0) {
      this._writeQueue = this._writeQueue
        .catch(() => {})
        .then(() => this._adapter.storage.set(toPersist));
      await this._writeQueue;
      this._broadcast({
        type: MESSAGE_TYPES.SETTINGS_UPDATED,
        settings: this.settings
      });
      if (overlayChanged) {
        this._notifyAllTrackedFrames();
      }
    }

    return this.settings;
  }

  async downloadFile({ url, filename, type }) {
    if (!isInspectableUrl(url)) {
      return { ok: false, error: 'Only http(s) URLs can be downloaded.' };
    }
    if (!this._adapter.downloads?.download) {
      return { ok: false, error: 'Downloads API is not available in this browser.' };
    }

    const safeFilename = sanitizeFilename(filename || 'model', type || '');
    try {
      const downloadId = await this._adapter.downloads.download({
        url,
        filename: safeFilename
      });
      return { ok: true, downloadId, filename: safeFilename };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Download failed.'
      };
    }
  }

  async openPreview({ url, type, filename }) {
    if (!isInspectableUrl(url)) {
      return { ok: false, error: 'Only http(s) URLs can be previewed.' };
    }
    if (!this._adapter.tabs?.openPage) {
      return { ok: false, error: 'Tabs API is not available in this browser.' };
    }

    const qs = new URLSearchParams({ url });
    if (type) qs.set('type', type);
    if (filename) qs.set('filename', filename);

    try {
      await this._adapter.tabs.openPage(`preview.html?${qs.toString()}`);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Could not open preview.'
      };
    }
  }

  /**
   * Handles incoming UI and content-script messages routed through `adapter.messaging.onRequest`.
   */
  async handleMessage(request, sender = {}) {
    if (!request || typeof request.type !== 'string') {
      return { ok: false, error: 'Invalid message payload.' };
    }

    const senderTabId = typeof sender?.tabId === 'number' ? sender.tabId : null;
    const senderFrameId = typeof sender?.frameId === 'number' ? sender.frameId : 0;

    switch (request.type) {
      case MESSAGE_TYPES.GET_STATE: {
        const state = await this.getState();
        return { ok: true, ...state };
      }
      case MESSAGE_TYPES.GET_FILES: {
        await this.init();
        return { ok: true, files: this._catalog.getAll() };
      }
      case MESSAGE_TYPES.GET_FRAME_MODELS: {
        await this.init();
        const models = senderTabId !== null ? this.getModelsForFrame(senderTabId, senderFrameId) : [];
        return {
          ok: true,
          enabled: this._settings.viewportOverlayEnabled,
          models
        };
      }
      case MESSAGE_TYPES.REPORT_DOM_MODELS: {
        await this.init();
        const hints = Array.isArray(request.models) ? request.models : [];
        for (const hint of hints) {
          if (!hint || !isInspectableUrl(hint.url)) continue;
          const record = createDetectedModelRecord({
            url: hint.url,
            type: hint.type || '.glb',
            initiator: sender?.url || hint.origin || null,
            tabId: senderTabId,
            frameId: senderFrameId,
            filenameHint: hint.filenameHint || null,
            detectionSource: 'dom'
          });
          this._recordModel(record);
        }
        const models = senderTabId !== null ? this.getModelsForFrame(senderTabId, senderFrameId) : [];
        return {
          ok: true,
          enabled: this._settings.viewportOverlayEnabled,
          models
        };
      }
      case MESSAGE_TYPES.OPEN_PREVIEW: {
        return this.openPreview({
          url: request.url,
          type: request.fileType || request.typeExt,
          filename: request.filename
        });
      }
      case MESSAGE_TYPES.REMOVE_FILE: {
        const removed = await this.removeFile(request.url);
        return { ok: true, removed };
      }
      case MESSAGE_TYPES.CLEAR_FILES: {
        await this.clearFiles();
        return { ok: true };
      }
      case MESSAGE_TYPES.UPDATE_SETTINGS: {
        const settings = await this.updateSettings(request.settings || {});
        return { ok: true, settings };
      }
      case MESSAGE_TYPES.DOWNLOAD_FILE: {
        return this.downloadFile({
          url: request.url,
          filename: request.filename,
          type: request.typeExt || request.fileType
        });
      }
      default:
        return { ok: false, error: `Unknown message type: ${request.type}` };
    }
  }
}
