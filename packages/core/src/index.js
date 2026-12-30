// packages/core/src/index.js
// Public entry point for @all-your-stl-is-mine/core.

export {
  MODEL_FORMATS,
  SUPPORTED_EXTENSIONS,
  normalizeExtension,
  isSupportedExtension,
  getFormatInfo,
  getFormatByMime,
  isPreviewableFormat
} from './formats.js';

export {
  DEEP_SCAN_CANDIDATE_MIMES,
  normalizeHeaders,
  getHeader,
  parseContentType,
  parseContentRangeTotal,
  parseContentLength,
  parseContentDispositionFilename,
  isDefinitelyNonModelContentType,
  isContentTypeCompatibleWithFormat,
  isDeepScanCandidateMime
} from './headers.js';

export {
  parseUrlSafe,
  isInspectableUrl,
  isPreviewableUrl,
  extractExtensionFromFilename,
  extractExtensionFromUrl,
  extractOriginHostname,
  sanitizeFilename,
  deriveFilename,
  formatBytes
} from './metadata.js';

export { sniffModelFormat } from './magic.js';

export {
  DEFAULT_MAX_DEEP_SCAN_BYTES,
  MIN_DEEP_SCAN_BYTES,
  createDetectedModelRecord,
  inspectResponseHeaders,
  inspectStreamSample
} from './inspector.js';

export { DeepScanner } from './deep-scanner.js';

export {
  DEFAULT_MAX_CATALOG_ENTRIES,
  normalizeCatalogRecord,
  ModelCatalog,
  queryModels,
  groupModelsByOrigin,
  getFormatCounts
} from './catalog.js';

export {
  STORAGE_KEYS,
  MESSAGE_TYPES,
  AuditEngine
} from './engine.js';

export {
  MIN_VIEWPORT_WIDTH,
  MIN_VIEWPORT_HEIGHT,
  MIN_VIEWPORT_SCORE,
  scoreViewportCandidate,
  extractDomModelHints,
  matchModelsToViewports
} from './viewport.js';
