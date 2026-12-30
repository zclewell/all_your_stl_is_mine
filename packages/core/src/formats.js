// packages/core/src/formats.js
// Canonical registry of supported 3D model formats, MIME types, and preview capabilities.

export const MODEL_FORMATS = Object.freeze([
  Object.freeze({
    ext: '.glb',
    label: 'GLB',
    mimes: Object.freeze(['model/gltf-binary']),
    previewable: true,
    kind: 'binary'
  }),
  Object.freeze({
    ext: '.gltf',
    label: 'GLTF',
    mimes: Object.freeze(['model/gltf+json']),
    previewable: true,
    kind: 'json'
  }),
  Object.freeze({
    ext: '.stl',
    label: 'STL',
    mimes: Object.freeze([
      'model/stl',
      'application/sla',
      'application/vnd.ms-pki.stl',
      'application/stl',
      'application/x-stl'
    ]),
    previewable: true,
    kind: 'mixed'
  }),
  Object.freeze({
    ext: '.obj',
    label: 'OBJ',
    mimes: Object.freeze(['model/obj', 'application/x-wavefront-obj']),
    previewable: true,
    kind: 'text'
  }),
  Object.freeze({
    ext: '.3mf',
    label: '3MF',
    mimes: Object.freeze([
      'model/3mf',
      'application/vnd.ms-package.3dmanufacturing-3dmodel+xml'
    ]),
    previewable: false,
    kind: 'zip'
  }),
  Object.freeze({
    ext: '.fbx',
    label: 'FBX',
    mimes: Object.freeze([
      'model/vnd.fbx',
      'application/vnd.autodesk.fbx',
      'application/x-fbx'
    ]),
    previewable: false,
    kind: 'mixed'
  }),
  Object.freeze({
    ext: '.ply',
    label: 'PLY',
    mimes: Object.freeze(['model/ply', 'application/ply', 'application/x-ply']),
    previewable: false,
    kind: 'mixed'
  }),
  Object.freeze({
    ext: '.usdz',
    label: 'USDZ',
    mimes: Object.freeze([
      'model/vnd.usdz+zip',
      'model/vnd.pixar.usd',
      'application/usdz'
    ]),
    previewable: false,
    kind: 'zip'
  })
]);

export const SUPPORTED_EXTENSIONS = Object.freeze(MODEL_FORMATS.map((f) => f.ext));

const FORMAT_BY_EXT = new Map(MODEL_FORMATS.map((f) => [f.ext, f]));
const FORMAT_BY_MIME = new Map();
for (const format of MODEL_FORMATS) {
  for (const mime of format.mimes) {
    FORMAT_BY_MIME.set(mime, format);
  }
}

/**
 * Normalizes an extension string (with or without leading dot) to a supported
 * lowercase dotted extension (e.g. "STL" -> ".stl"), or null if unsupported.
 */
export function normalizeExtension(ext) {
  if (typeof ext !== 'string') return null;
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return null;
  const dotted = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
  return FORMAT_BY_EXT.has(dotted) ? dotted : null;
}

export function isSupportedExtension(ext) {
  return normalizeExtension(ext) !== null;
}

export function getFormatInfo(ext) {
  const normalized = normalizeExtension(ext);
  return normalized ? FORMAT_BY_EXT.get(normalized) : null;
}

export function getFormatByMime(mime) {
  if (typeof mime !== 'string') return null;
  const normalized = mime.split(';')[0].trim().toLowerCase();
  return FORMAT_BY_MIME.get(normalized) || null;
}

export function isPreviewableFormat(ext) {
  const info = getFormatInfo(ext);
  return Boolean(info && info.previewable);
}
