// packages/core/src/magic.js
// Binary and text magic-byte / header sniffing for 3D model streams.

const FBX_BINARY_MAGIC = new Uint8Array([
  0x4b, 0x61, 0x79, 0x64, 0x61, 0x72, 0x61, 0x20,
  0x46, 0x42, 0x58, 0x20, 0x42, 0x69, 0x6e, 0x61,
  0x72, 0x79, 0x20, 0x20, 0x00, 0x1a, 0x00
]);

const NON_STL_SIGNATURES = Object.freeze([
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff],       // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF8
  [0x25, 0x50, 0x44, 0x46], // %PDF
  [0x50, 0x4b, 0x03, 0x04], // ZIP
  [0x50, 0x4b, 0x05, 0x06], // ZIP empty
  [0x1f, 0x8b],             // GZIP
  [0x52, 0x49, 0x46, 0x46], // RIFF (WEBP/WAV/AVI)
  [0x00, 0x61, 0x73, 0x6d], // WASM
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4f, 0x67, 0x67, 0x53], // OggS
  [0x66, 0x74, 0x79, 0x70], // ftyp (offset 4 checked separately)
  [0x1a, 0x45, 0xdf, 0xa3]  // WebM/Matroska
]);

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

function startsWithBytes(bytes, signature, offset = 0) {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function hasNullByte(bytes, limit = 512) {
  const end = Math.min(bytes.length, limit);
  for (let i = 0; i < end; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function sniffGlb(bytes) {
  // glTF binary header: 4-byte magic ("glTF"), 4-byte uint32 version (1 or 2), 4-byte uint32 total length
  if (bytes.length < 12) return null;
  if (
    bytes[0] !== 0x67 || // g
    bytes[1] !== 0x6c || // l
    bytes[2] !== 0x54 || // T
    bytes[3] !== 0x46    // F
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  const declaredLength = view.getUint32(8, true);
  if ((version !== 1 && version !== 2) || declaredLength < 12) {
    return null;
  }
  return { format: '.glb', confidence: 'high', reason: `glb-header-v${version}` };
}

function sniffFbxBinary(bytes) {
  if (startsWithBytes(bytes, FBX_BINARY_MAGIC)) {
    return { format: '.fbx', confidence: 'high', reason: 'fbx-binary-magic' };
  }
  return null;
}

function sniffZipContainer(bytes) {
  // ZIP Local File Header signature: PK\x03\x04
  if (bytes.length < 30 || !startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let inspectedEntries = 0;
  const MAX_ENTRIES = 16;

  while (offset + 30 <= bytes.length && inspectedEntries < MAX_ENTRIES) {
    if (!startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04], offset)) {
      break;
    }

    const compressionMethod = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const filenameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);

    const nameStart = offset + 30;
    const nameEnd = nameStart + filenameLength;
    if (filenameLength === 0 || nameEnd > bytes.length) {
      break;
    }

    const entryName = TEXT_DECODER.decode(bytes.subarray(nameStart, nameEnd)).toLowerCase();
    inspectedEntries++;

    // USDZ archives store an uncompressed USD scene (.usd / .usda / .usdc)
    if (
      entryName.endsWith('.usd') ||
      entryName.endsWith('.usda') ||
      entryName.endsWith('.usdc')
    ) {
      return { format: '.usdz', confidence: 'high', reason: 'zip-usdz-entry' };
    }

    // 3MF archives contain 3D/*.model (commonly 3D/3dmodel.model)
    if (entryName.endsWith('.model') && (entryName.includes('3d/') || entryName.includes('3dmodel'))) {
      return { format: '.3mf', confidence: 'high', reason: 'zip-3mf-model-entry' };
    }

    const dataStart = nameEnd + extraLength;

    // If [Content_Types].xml is stored uncompressed in the sample, inspect its XML namespaces
    if (
      entryName === '[content_types].xml' &&
      compressionMethod === 0 &&
      compressedSize > 0 &&
      dataStart + compressedSize <= bytes.length
    ) {
      const xmlSnippet = TEXT_DECODER.decode(
        bytes.subarray(dataStart, dataStart + compressedSize)
      ).toLowerCase();
      if (xmlSnippet.includes('3dmanufacturing') || xmlSnippet.includes('3dmodel')) {
        return { format: '.3mf', confidence: 'high', reason: 'zip-3mf-content-types' };
      }
    }

    // Advance to the next local file header if data descriptor isn't hiding size
    if (compressedSize === 0 || dataStart + compressedSize <= offset) {
      break;
    }
    offset = dataStart + compressedSize;
  }

  // Plain ZIP, DOCX, XLSX, APK, JAR, etc. must NOT be misclassified as USDZ.
  return null;
}

function sniffBinaryStl(bytes, totalSize) {
  // Binary STL format:
  // - 80-byte arbitrary header
  // - 4-byte uint32 LE triangle count N (N >= 1)
  // - N * 50-byte triangle records -> exact total size MUST equal 84 + 50 * N
  if (typeof totalSize !== 'number' || !Number.isSafeInteger(totalSize) || totalSize < 134) {
    return null;
  }
  if (bytes.length < 84) return null;
  if ((totalSize - 84) % 50 !== 0) return null;

  // Reject well-known non-STL file signatures
  for (const sig of NON_STL_SIGNATURES) {
    if (startsWithBytes(bytes, sig)) return null;
  }
  if (bytes.length >= 8 && startsWithBytes(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
    return null; // MP4/MOV/HEIF ftyp box
  }

  // Reject obvious text markup/JSON headers (ASCII STL starting with "solid " is still allowed
  // because some CAD tools write "solid ..." inside the 80-byte header of a binary STL!)
  const leadChar = bytes[0];
  if (leadChar === 0x3c || leadChar === 0x7b || leadChar === 0x5b) {
    // '<', '{', '['
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const triangleCount = view.getUint32(80, true);
  if (triangleCount === 0 || 84 + triangleCount * 50 !== totalSize) {
    return null;
  }

  // Validate first triangle's 12 IEEE-754 float32 values (normal + 3 vertices) if present in sample
  if (bytes.length >= 134) {
    for (let i = 0; i < 12; i++) {
      const f = view.getFloat32(84 + i * 4, true);
      if (!Number.isFinite(f)) {
        return null;
      }
    }
  }

  return { format: '.stl', confidence: 'high', reason: 'stl-binary-size-and-header' };
}

function sniffTextFormats(bytes) {
  // Strip optional UTF-8 BOM
  let slice = bytes;
  if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
    slice = slice.subarray(3);
  }

  if (slice.length === 0 || hasNullByte(slice, 512)) {
    return null;
  }

  const text = TEXT_DECODER.decode(slice.subarray(0, Math.min(slice.length, 4096)));
  const trimmedStart = text.trimStart();

  // Reject HTML / XML immediately
  if (/^<(?:!doctype|html|head|body|svg|\?xml)/i.test(trimmedStart)) {
    return null;
  }

  // 1. PLY (ASCII or Binary header starts with "ply\n" / "ply\r\n" + "format ...")
  if (/^ply\r?\n/i.test(text)) {
    if (/^format\s+(?:ascii|binary_little_endian|binary_big_endian)\s+\d/m.test(text)) {
      return { format: '.ply', confidence: 'high', reason: 'ply-header' };
    }
  }

  // 2. ASCII FBX
  if (/^;\s*FBX\s+\d+\.\d+/i.test(trimmedStart)) {
    return { format: '.fbx', confidence: 'high', reason: 'fbx-ascii-header' };
  }

  // 3. ASCII STL
  if (/^solid(?:\s|$)/i.test(trimmedStart)) {
    if (
      /\bfacet\s+normal\s+[-+]?\d/i.test(text) ||
      /\bendsolid\b/i.test(text) ||
      (/\bouter\s+loop\b/i.test(text) && /\bvertex\s+[-+]?\d/i.test(text))
    ) {
      return { format: '.stl', confidence: 'high', reason: 'stl-ascii-structure' };
    }
  }

  // 4. glTF JSON
  if (trimmedStart.startsWith('{')) {
    const hasAsset = /"asset"\s*:\s*\{/.test(text);
    const hasVersion = /"version"\s*:\s*"[12]\.\d/.test(text);
    const hasGltfKeys = /"(?:scenes|nodes|meshes|accessors|bufferViews|buffers)"\s*:\s*\[/.test(text);
    if (hasAsset && (hasVersion || hasGltfKeys)) {
      return { format: '.gltf', confidence: 'high', reason: 'gltf-json-header' };
    }
  }

  // 5. Wavefront OBJ
  const vertexLines = text.match(/^[ \t]*v[ \t]+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?[ \t]+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?[ \t]+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/gm);
  const hasSecondaryObj =
    /^[ \t]*(?:vn|vt)[ \t]+[-+]?\d/m.test(text) ||
    /^[ \t]*f[ \t]+\d+(?:\/\d*){0,2}[ \t]+\d+/m.test(text) ||
    /^[ \t]*(?:mtllib|usemtl)[ \t]+\S+/m.test(text) ||
    /^[ \t]*[og][ \t]+\S+/m.test(text);

  if (vertexLines && vertexLines.length >= 2 && (hasSecondaryObj || vertexLines.length >= 4)) {
    return { format: '.obj', confidence: 'medium', reason: 'obj-vertex-structure' };
  }

  return null;
}

/**
 * Sniffs a 3D model format from an initial byte sample of a network response.
 * Pure, synchronous, and zero-allocation friendly — works identically with
 * Range-fetch probes and passive stream taps (e.g. Firefox `filterResponseData`).
 */
export function sniffModelFormat(input, options = {}) {
  const bytes = toUint8Array(input);
  if (!bytes || bytes.length < 4) return null;

  const totalSize = typeof options.totalSize === 'number' ? options.totalSize : null;

  // Binary container signatures first (fast O(1) prefix checks)
  const glb = sniffGlb(bytes);
  if (glb) return glb;

  const fbx = sniffFbxBinary(bytes);
  if (fbx) return fbx;

  const zipModel = sniffZipContainer(bytes);
  if (zipModel) return zipModel;

  // Check binary STL before ASCII STL so binary STLs with "solid ..." in their
  // 80-byte header still get verified via exact triangle-count math.
  const binStl = sniffBinaryStl(bytes, totalSize);
  if (binStl) return binStl;

  // Text-based 3D formats (PLY, ASCII FBX, ASCII STL, glTF JSON, Wavefront OBJ)
  const textMatch = sniffTextFormats(bytes);
  if (textMatch) return textMatch;

  return null;
}
