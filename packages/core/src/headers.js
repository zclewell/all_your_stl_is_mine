// packages/core/src/headers.js
// Runtime-agnostic HTTP header parsing and content-type classification.

const DISALLOWED_EXACT_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/css',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/pdf',
  'application/wasm',
  'text/event-stream',
  'application/xml',
  'text/xml',
  'application/rss+xml',
  'application/atom+xml',
  'application/x-www-form-urlencoded',
  'multipart/form-data'
]);

const DISALLOWED_MIME_PREFIXES = Object.freeze([
  'image/',
  'font/',
  'audio/',
  'video/'
]);

export const DEEP_SCAN_CANDIDATE_MIMES = new Set([
  '',
  'application/octet-stream',
  'application/binary',
  'binary/octet-stream',
  'application/x-unknown-content-type',
  'application/download',
  'application/force-download',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-zip'
]);

/**
 * Normalizes headers from WebExtension `[{ name, value }]` arrays, Fetch `Headers`,
 * `Map`, or plain objects into a lowercase-keyed `Map<string, string>`.
 */
export function normalizeHeaders(rawHeaders) {
  const map = new Map();
  if (!rawHeaders) return map;

  if (rawHeaders instanceof Map) {
    for (const [key, value] of rawHeaders.entries()) {
      if (typeof key === 'string' && value != null) {
        map.set(key.toLowerCase(), String(value));
      }
    }
    return map;
  }

  if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
    rawHeaders.forEach((value, key) => {
      map.set(key.toLowerCase(), value);
    });
    return map;
  }

  if (Array.isArray(rawHeaders)) {
    for (const entry of rawHeaders) {
      if (!entry || typeof entry.name !== 'string') continue;
      const key = entry.name.toLowerCase();
      const val = entry.value != null ? String(entry.value) : '';
      if (!map.has(key)) {
        map.set(key, val);
      } else if (key === 'content-disposition' || key === 'content-type' || key === 'content-range' || key === 'content-length') {
        map.set(key, val);
      } else {
        map.set(key, `${map.get(key)}, ${val}`);
      }
    }
    return map;
  }

  if (typeof rawHeaders === 'object') {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (value == null) continue;
      const normalizedVal = Array.isArray(value) ? value.join(', ') : String(value);
      map.set(key.toLowerCase(), normalizedVal);
    }
  }

  return map;
}

export function getHeader(headers, name) {
  if (!headers || typeof name !== 'string') return null;
  const normalized = headers instanceof Map ? headers : normalizeHeaders(headers);
  const value = normalized.get(name.toLowerCase());
  return value !== undefined ? value : null;
}

export function parseContentType(rawHeader) {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) {
    return { mime: '', params: {} };
  }

  const parts = rawHeader.split(';');
  const mime = parts[0].trim().toLowerCase();
  const params = {};

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i].trim();
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    let val = part.slice(eqIdx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    params[key] = val;
  }

  return { mime, params };
}

/**
 * Parses the total entity size from an HTTP `Content-Range` header.
 * Example: `bytes 0-511/1048576` -> `1048576`.
 * Returns `null` if missing, malformed, or unknown (`/*`).
 */
export function parseContentRangeTotal(rawHeader) {
  if (typeof rawHeader !== 'string') return null;
  const match = rawHeader.trim().match(/^bytes\s+(?:\d+-\d+|\*)\/(\d+)$/i);
  if (!match) return null;
  const total = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/**
 * Resolves the total response size in bytes.
 * Prefers `Content-Range` total (accurate on HTTP 206 partial responses) over `Content-Length`.
 */
export function parseContentLength(headers, { preferContentRange = true } = {}) {
  const normalized = headers instanceof Map ? headers : normalizeHeaders(headers);

  if (preferContentRange) {
    const rangeTotal = parseContentRangeTotal(normalized.get('content-range'));
    if (rangeTotal !== null) return rangeTotal;
  }

  const rawLength = normalized.get('content-length');
  if (typeof rawLength !== 'string' || !/^\s*\d+\s*$/.test(rawLength)) {
    return null;
  }
  const parsed = Number.parseInt(rawLength.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Extracts a filename from a `Content-Disposition` header, supporting both
 * RFC 5987 (`filename*=UTF-8''...`) and standard `filename="..."` / `filename=...`.
 * Strips any directory segments to guard against path traversal.
 */
export function parseContentDispositionFilename(rawHeader) {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return null;

  let extracted = null;

  // 1. Prefer RFC 5987 extended parameter: filename*=charset'lang'percent-encoded
  const extMatch = rawHeader.match(/filename\*\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/i);
  if (extMatch) {
    const rawValue = (extMatch[1] ?? extMatch[2] ?? '').trim();
    const parts = rawValue.split("'");
    const encoded = parts.length >= 3 ? parts.slice(2).join("'") : rawValue;
    try {
      extracted = decodeURIComponent(encoded);
    } catch {
      extracted = encoded;
    }
  }

  // 2. Fallback to standard filename="..." or filename=...
  if (!extracted) {
    const stdMatch = rawHeader.match(/(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\r\n]+))/i);
    if (stdMatch) {
      if (stdMatch[1] !== undefined) {
        extracted = stdMatch[1].replace(/\\(.)/g, '$1').trim();
      } else if (stdMatch[2] !== undefined) {
        extracted = stdMatch[2].trim();
      }
    }
  }

  if (!extracted) return null;

  // Strip any leading path components
  const basename = extracted.split(/[\\/]/).pop()?.trim() || '';
  return basename || null;
}

export function isDefinitelyNonModelContentType(mime) {
  if (typeof mime !== 'string') return false;
  const normalized = mime.split(';')[0].trim().toLowerCase();
  if (!normalized) return false;
  if (DISALLOWED_EXACT_MIMES.has(normalized)) return true;
  return DISALLOWED_MIME_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Checks whether a response Content-Type is plausible for a candidate 3D format.
 * Prevents HTML pages, thumbnails, JS bundles, XML error responses, or JSON metadata
 * API responses from being falsely captured simply because the URL ends in `.stl`.
 */
export function isContentTypeCompatibleWithFormat(mime, ext) {
  const normalizedMime = typeof mime === 'string' ? mime.split(';')[0].trim().toLowerCase() : '';
  if (!normalizedMime) return true;
  if (isDefinitelyNonModelContentType(normalizedMime)) return false;

  if (normalizedMime === 'application/json' || normalizedMime.endsWith('+json')) {
    return ext === '.gltf';
  }

  if (normalizedMime.startsWith('text/')) {
    // Plain text is valid for text-capable 3D formats (ASCII STL, OBJ, PLY, ASCII FBX, GLTF)
    // but never for binary-only container formats (GLB, USDZ, 3MF).
    return ext === '.stl' || ext === '.obj' || ext === '.ply' || ext === '.fbx' || ext === '.gltf';
  }

  return true;
}

export function isDeepScanCandidateMime(mime) {
  const normalized = typeof mime === 'string' ? mime.split(';')[0].trim().toLowerCase() : '';
  return DEEP_SCAN_CANDIDATE_MIMES.has(normalized);
}
