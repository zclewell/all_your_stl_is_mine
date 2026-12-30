// packages/core/src/metadata.js
// Safe URL validation, extension extraction, hostname resolution, filename sanitization, and byte formatting.

import { normalizeExtension } from './formats.js';
import { parseContentDispositionFilename } from './headers.js';

const INSPECTABLE_PROTOCOLS = new Set(['http:', 'https:']);
const PREVIEWABLE_PROTOCOLS = new Set(['http:', 'https:', 'blob:']);
const FILENAME_QUERY_PARAMS = Object.freeze([
  'filename',
  'file',
  'name',
  'download'
]);
const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
]);

const SIZE_UNITS = Object.freeze(['B', 'KB', 'MB', 'GB', 'TB', 'PB']);

export function parseUrlSafe(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) return null;
  try {
    return new URL(urlStr);
  } catch {
    return null;
  }
}

export function isInspectableUrl(urlStr) {
  const parsed = parseUrlSafe(urlStr);
  return Boolean(parsed && INSPECTABLE_PROTOCOLS.has(parsed.protocol));
}

export function isPreviewableUrl(urlStr) {
  const parsed = parseUrlSafe(urlStr);
  return Boolean(parsed && PREVIEWABLE_PROTOCOLS.has(parsed.protocol));
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

/**
 * Extracts a supported 3D extension strictly from the trailing suffix of a filename.
 * Rejects false positives like `model.stl.png`, `api.object`, or `foo.glb.html`.
 */
export function extractExtensionFromFilename(filename) {
  if (typeof filename !== 'string') return null;
  const cleaned = filename.split(/[\\/]/).pop()?.trim() || '';
  if (!cleaned) return null;

  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === cleaned.length - 1) return null;

  const candidateExt = cleaned.slice(dotIdx).toLowerCase();
  return normalizeExtension(candidateExt);
}

/**
 * Inspects a URL's pathname (last segment) and known download query parameters
 * (such as S3 `response-content-disposition`) for a supported 3D model extension.
 */
export function extractExtensionFromUrl(urlStr) {
  const parsed = parseUrlSafe(urlStr);
  if (!parsed) return null;

  // 1. Inspect the trailing pathname segment only
  const pathSegments = parsed.pathname.split('/').filter(Boolean);
  if (pathSegments.length > 0) {
    const lastSegment = safeDecodeURIComponent(pathSegments[pathSegments.length - 1]);
    const ext = extractExtensionFromFilename(lastSegment);
    if (ext) {
      return { ext, filenameHint: lastSegment };
    }
  }

  // 2. Inspect presigned URL response-content-disposition query parameter
  const rcd = parsed.searchParams.get('response-content-disposition');
  if (rcd) {
    const cdFilename = parseContentDispositionFilename(rcd);
    const ext = extractExtensionFromFilename(cdFilename);
    if (ext) {
      return { ext, filenameHint: cdFilename };
    }
  }

  // 3. Inspect explicit filename query parameters (strict trailing extension check)
  for (const param of FILENAME_QUERY_PARAMS) {
    const val = parsed.searchParams.get(param);
    if (!val) continue;
    const decoded = safeDecodeURIComponent(val);
    const ext = extractExtensionFromFilename(decoded);
    if (ext) {
      return { ext, filenameHint: decoded.split(/[\\/]/).pop() || decoded };
    }
  }

  return null;
}

/**
 * Safely resolves a display hostname from an initiator/origin string with optional
 * fallback to the asset URL. Never throws on `'Unknown Origin'`, `'null'`, or malformed values.
 */
export function extractOriginHostname(origin, fallbackUrl = null) {
  const originUrl = parseUrlSafe(origin);
  if (originUrl && originUrl.hostname) {
    return originUrl.hostname;
  }

  const assetUrl = parseUrlSafe(fallbackUrl);
  if (assetUrl && assetUrl.hostname) {
    return assetUrl.hostname;
  }

  return 'Unknown';
}

/**
 * Sanitizes a filename for safe display and cross-platform browser downloads.
 * Removes illegal characters, strips path traversal, handles Windows reserved names,
 * ensures the target extension is appended if absent, and bounds total length.
 */
export function sanitizeFilename(rawName, fallbackExt = '') {
  const normalizedExt = normalizeExtension(fallbackExt) || '';

  let base = typeof rawName === 'string' ? rawName : '';
  base = base.split(/[\\/]/).pop() || '';
  base = base.replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_').trim();
  base = base.replace(/^\.+/, '').replace(/\.+$/, '').trim();

  if (!base) {
    base = 'model';
  }

  // Avoid Windows reserved device names (CON, NUL, COM1, etc.)
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  if (WINDOWS_RESERVED_NAMES.has(stem.toLowerCase())) {
    base = `_${base}`;
  }

  if (normalizedExt && !base.toLowerCase().endsWith(normalizedExt)) {
    base = `${base}${normalizedExt}`;
  }

  const MAX_LEN = 180;
  if (base.length > MAX_LEN) {
    if (normalizedExt && base.toLowerCase().endsWith(normalizedExt)) {
      const keep = MAX_LEN - normalizedExt.length;
      base = `${base.slice(0, Math.max(1, keep))}${normalizedExt}`;
    } else {
      base = base.slice(0, MAX_LEN);
    }
  }

  return base;
}

/**
 * Derives a clean filename from Content-Disposition, URL hints, or URL pathname.
 */
export function deriveFilename({ url, contentDispositionFilename = null, filenameHint = null, type = '' }) {
  if (contentDispositionFilename) {
    return sanitizeFilename(contentDispositionFilename, type);
  }
  if (filenameHint) {
    return sanitizeFilename(filenameHint, type);
  }

  const parsed = parseUrlSafe(url);
  if (parsed) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length > 0) {
      const last = safeDecodeURIComponent(segments[segments.length - 1]);
      if (last) {
        return sanitizeFilename(last, type);
      }
    }
  }

  return sanitizeFilename('model', type);
}

/**
 * Formats a byte count into a human-readable string.
 * Returns `'Unknown'` for null/undefined/NaN/negative/non-finite inputs.
 */
export function formatBytes(bytes, decimals = 1) {
  if (bytes === null || bytes === undefined || typeof bytes !== 'number') {
    return 'Unknown';
  }
  if (!Number.isFinite(bytes) || bytes < 0) {
    return 'Unknown';
  }
  if (bytes === 0) return '0 B';

  const k = 1024;
  const dm = Number.isInteger(decimals) && decimals >= 0 ? decimals : 1;
  const rawIdx = Math.floor(Math.log(bytes) / Math.log(k));
  const idx = Math.max(0, Math.min(rawIdx, SIZE_UNITS.length - 1));
  const value = Number.parseFloat((bytes / Math.pow(k, idx)).toFixed(dm));
  return `${value} ${SIZE_UNITS[idx]}`;
}
