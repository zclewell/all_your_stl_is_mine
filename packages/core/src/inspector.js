// packages/core/src/inspector.js
// Pure network response inspection and passive stream-sample classification.

import { getFormatByMime, normalizeExtension } from './formats.js';
import {
  getHeader,
  isContentTypeCompatibleWithFormat,
  isDeepScanCandidateMime,
  normalizeHeaders,
  parseContentDispositionFilename,
  parseContentLength,
  parseContentType
} from './headers.js';
import { sniffModelFormat } from './magic.js';
import {
  deriveFilename,
  extractExtensionFromFilename,
  extractExtensionFromUrl,
  extractOriginHostname,
  formatBytes,
  isInspectableUrl
} from './metadata.js';

export const DEFAULT_MAX_DEEP_SCAN_BYTES = 250 * 1024 * 1024; // 250 MB
export const MIN_DEEP_SCAN_BYTES = 12;

const IGNORED_RESOURCE_TYPES = new Set([
  'image',
  'imageset',
  'stylesheet',
  'font',
  'media',
  'script',
  'ping',
  'csp_report',
  'websocket',
  'beacon',
  'speculative'
]);

const DEEP_SCAN_ALLOWED_RESOURCE_TYPES = new Set([
  '',
  'xmlhttprequest',
  'fetch',
  'other',
  'object'
]);

/**
 * Builds a canonical detected model record shared across all adapters and UI views.
 */
export function createDetectedModelRecord({
  url,
  type,
  initiator = null,
  sizeBytes = null,
  tabId = null,
  frameId = null,
  timestamp = Date.now(),
  contentDispositionFilename = null,
  filenameHint = null,
  detectionSource = 'url'
}) {
  const normalizedType = normalizeExtension(type) || String(type || '').toLowerCase();
  const normalizedSizeBytes =
    typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes >= 0
      ? sizeBytes
      : null;

  const hostname = extractOriginHostname(initiator, url);
  const filename = deriveFilename({
    url,
    contentDispositionFilename,
    filenameHint,
    type: normalizedType
  });

  return {
    id: url,
    url,
    filename,
    type: normalizedType,
    origin: initiator || '',
    hostname,
    sizeBytes: normalizedSizeBytes,
    size: formatBytes(normalizedSizeBytes),
    detectionSource,
    tabId: typeof tabId === 'number' && tabId >= 0 ? tabId : null,
    frameId: typeof frameId === 'number' && frameId >= 0 ? frameId : null,
    timestamp: typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now()
  };
}

/**
 * Passively inspects a normalized HTTP response event's metadata (URL, method,
 * status code, resource type, and response headers) without performing I/O.
 *
 * Returns one of:
 * - `{ action: 'ignore', reason: string }`
 * - `{ action: 'detected', detectionSource: string, file: DetectedModel }`
 * - `{ action: 'deep-scan', candidate: DeepScanCandidate }`
 */
export function inspectResponseHeaders(event, options = {}) {
  const {
    deepScanEnabled = false,
    maxDeepScanBytes = DEFAULT_MAX_DEEP_SCAN_BYTES,
    minDeepScanBytes = MIN_DEEP_SCAN_BYTES
  } = options;

  if (!event || typeof event.url !== 'string') {
    return { action: 'ignore', reason: 'invalid-event' };
  }

  if (!isInspectableUrl(event.url)) {
    return { action: 'ignore', reason: 'unsupported-scheme' };
  }

  const method = (event.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    return { action: 'ignore', reason: 'non-get-method' };
  }

  if (typeof event.statusCode === 'number' && event.statusCode !== 200 && event.statusCode !== 206) {
    return { action: 'ignore', reason: 'non-success-status' };
  }

  const resourceType = typeof event.resourceType === 'string'
    ? event.resourceType.toLowerCase()
    : '';
  if (resourceType && IGNORED_RESOURCE_TYPES.has(resourceType)) {
    return { action: 'ignore', reason: 'ignored-resource-type' };
  }

  const headers = normalizeHeaders(event.headers);
  const { mime } = parseContentType(getHeader(headers, 'content-type'));
  const sizeBytes = parseContentLength(headers);
  const contentDispositionFilename = parseContentDispositionFilename(
    getHeader(headers, 'content-disposition')
  );
  const timestamp = typeof event.timestamp === 'number' ? event.timestamp : Date.now();
  const initiator = event.initiator || null;
  const tabId = typeof event.tabId === 'number' ? event.tabId : null;
  const frameId = typeof event.frameId === 'number' ? event.frameId : null;

  // Signal 1: Explicit 3D MIME type (highest trust, works even for extensionless CDN/API URLs)
  const mimeFormat = getFormatByMime(mime);
  if (mimeFormat) {
    return {
      action: 'detected',
      detectionSource: 'mime',
      file: createDetectedModelRecord({
        url: event.url,
        type: mimeFormat.ext,
        initiator,
        sizeBytes,
        tabId,
        frameId,
        timestamp,
        contentDispositionFilename,
        detectionSource: 'mime'
      })
    };
  }

  // Signal 2: Content-Disposition filename extension (common for download endpoints)
  if (contentDispositionFilename) {
    const cdExt = extractExtensionFromFilename(contentDispositionFilename);
    if (cdExt && isContentTypeCompatibleWithFormat(mime, cdExt)) {
      return {
        action: 'detected',
        detectionSource: 'content-disposition',
        file: createDetectedModelRecord({
          url: event.url,
          type: cdExt,
          initiator,
          sizeBytes,
          tabId,
          frameId,
          timestamp,
          contentDispositionFilename,
          detectionSource: 'content-disposition'
        })
      };
    }
  }

  // Signal 3: Strict URL pathname / presigned download parameter extension
  const urlMatch = extractExtensionFromUrl(event.url);
  if (urlMatch && isContentTypeCompatibleWithFormat(mime, urlMatch.ext)) {
    return {
      action: 'detected',
      detectionSource: 'url',
      file: createDetectedModelRecord({
        url: event.url,
        type: urlMatch.ext,
        initiator,
        sizeBytes,
        tabId,
        frameId,
        timestamp,
        contentDispositionFilename,
        filenameHint: urlMatch.filenameHint,
        detectionSource: 'url'
      })
    };
  }

  // Signal 4: Deep-scan candidate (generic binary/zip/empty MIME on streamable resource types)
  if (
    deepScanEnabled &&
    DEEP_SCAN_ALLOWED_RESOURCE_TYPES.has(resourceType) &&
    isDeepScanCandidateMime(mime)
  ) {
    const withinSizeBounds =
      sizeBytes === null || (sizeBytes >= minDeepScanBytes && sizeBytes <= maxDeepScanBytes);

    if (withinSizeBounds) {
      return {
        action: 'deep-scan',
        candidate: {
          url: event.url,
          contentType: mime,
          sizeBytes,
          initiator,
          tabId,
          frameId,
          timestamp,
          contentDispositionFilename
        }
      };
    }
  }

  return { action: 'ignore', reason: 'no-match' };
}

/**
 * Classifies an already-captured stream byte sample (for passive stream taps such
 * as Firefox `webRequest.filterResponseData`, Node proxies, or DevTools CDP).
 */
export function inspectStreamSample(event, sampleBytes, { detectionSource = 'stream-tap' } = {}) {
  if (!event || !isInspectableUrl(event.url) || !sampleBytes) {
    return null;
  }

  const headers = normalizeHeaders(event.headers);
  const { mime } = parseContentType(getHeader(headers, 'content-type') || event.contentType || '');
  const sizeBytes =
    typeof event.sizeBytes === 'number' ? event.sizeBytes : parseContentLength(headers);
  const contentDispositionFilename =
    event.contentDispositionFilename ||
    parseContentDispositionFilename(getHeader(headers, 'content-disposition'));

  const sniffed = sniffModelFormat(sampleBytes, {
    totalSize: sizeBytes,
    contentType: mime
  });

  if (!sniffed) return null;

  return createDetectedModelRecord({
    url: event.url,
    type: sniffed.format,
    initiator: event.initiator || null,
    sizeBytes,
    tabId: typeof event.tabId === 'number' ? event.tabId : null,
    frameId: typeof event.frameId === 'number' ? event.frameId : null,
    timestamp: typeof event.timestamp === 'number' ? event.timestamp : Date.now(),
    contentDispositionFilename,
    detectionSource
  });
}
