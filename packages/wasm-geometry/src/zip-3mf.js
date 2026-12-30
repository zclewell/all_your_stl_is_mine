// packages/wasm-geometry/src/zip-3mf.js
// Zero-dependency ZIP entry extractor for .3mf archives using native DecompressionStream('deflate-raw').

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

async function inflateRawBytes(compressedBytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not supported in this runtime.');
  }
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(compressedBytes).then(() => writer.close());

  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  await writePromise;

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Finds the End of Central Directory (EOCD) record in a ZIP archive.
 */
function findEocdOffset(bytes) {
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Extracts all `.model` XML payloads from a `.3mf` ZIP archive (supporting both
 * uncompressed Store method 0 and Deflate method 8 via native DecompressionStream).
 * Returns an array of `{ name, bytes: Uint8Array }`.
 */
export async function extract3mfModelEntries(inputBuffer) {
  const bytes =
    inputBuffer instanceof Uint8Array
      ? inputBuffer
      : new Uint8Array(inputBuffer);

  if (bytes.length < 22) {
    throw new Error('Invalid 3MF archive: file is too small.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(bytes);
  const entries = [];

  if (eocdOffset >= 0) {
    const entryCount = view.getUint16(eocdOffset + 10, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    let offset = cdOffset;

    for (let i = 0; i < entryCount && offset + 46 <= bytes.length; i++) {
      if (view.getUint32(offset, true) !== 0x02014b50) break;

      const method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localHeaderOffset = view.getUint32(offset + 42, true);

      const name = TEXT_DECODER.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
      offset += 46 + nameLen + extraLen + commentLen;

      if (!name.toLowerCase().endsWith('.model')) continue;

      if (localHeaderOffset + 30 > bytes.length) continue;
      if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) continue;

      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > bytes.length) continue;

      const slice = bytes.subarray(dataStart, dataEnd);
      if (method === 0) {
        entries.push({ name, bytes: slice });
      } else if (method === 8) {
        entries.push({ name, bytes: await inflateRawBytes(slice) });
      } else {
        throw new Error(`Unsupported 3MF ZIP compression method: ${method}`);
      }
    }
  } else {
    // Fallback: walk sequential local file headers (for archives without EOCD)
    let offset = 0;
    while (offset + 30 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
      const method = view.getUint16(offset + 8, true);
      const compressedSize = view.getUint32(offset + 18, true);
      const nameLen = view.getUint16(offset + 26, true);
      const extraLen = view.getUint16(offset + 28, true);
      const nameStart = offset + 30;
      const dataStart = nameStart + nameLen + extraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > bytes.length || compressedSize === 0) break;

      const name = TEXT_DECODER.decode(bytes.subarray(nameStart, nameStart + nameLen));
      if (name.toLowerCase().endsWith('.model')) {
        const slice = bytes.subarray(dataStart, dataEnd);
        if (method === 0) {
          entries.push({ name, bytes: slice });
        } else if (method === 8) {
          entries.push({ name, bytes: await inflateRawBytes(slice) });
        }
      }
      offset = dataEnd;
    }
  }

  if (entries.length === 0) {
    throw new Error('No .model mesh entries found inside 3MF archive.');
  }

  return entries;
}
