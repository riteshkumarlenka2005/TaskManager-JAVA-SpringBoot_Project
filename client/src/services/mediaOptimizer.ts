/**
 * Lossless media optimization and zero-dependency ZIP archive builder
 * for document exports (zero pixel/audio/video quality loss).
 */

export interface ParsedDataUri {
  mimeType: string;
  extension: string;
  bytes: Uint8Array;
}

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/webm': 'weba',
  'audio/aac': 'aac',
  'audio/mp4': 'm4a',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/ogg': 'ogv',
  'video/quicktime': 'mov',
};

/**
 * Decodes a base64 data URI into raw bytes and MIME metadata.
 * Returns null for non-data URIs or non-base64 URIs.
 */
export function parseDataUri(uri: string): ParsedDataUri | null {
  if (!uri.startsWith('data:')) return null;
  const commaIdx = uri.indexOf(',');
  if (commaIdx === -1) return null;

  const header = uri.slice(5, commaIdx);
  const payload = uri.slice(commaIdx + 1);
  if (!header.includes(';base64')) return null;

  const mimeType = (header.split(';')[0] || 'application/octet-stream').toLowerCase();
  const binaryStr = atob(payload);
  const bytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }

  const extension =
    MIME_EXTENSIONS[mimeType] ||
    mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') ||
    'bin';

  return { mimeType, extension, bytes };
}

/**
 * Encodes raw bytes + MIME type back to a base64 data URI.
 */
export function toDataUri(bytes: Uint8Array, mimeType: string): string {
  const CHUNK_SIZE = 0x4000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE)));
  }
  return `data:${mimeType};base64,${btoa(parts.join(''))}`;
}

/**
 * Losslessly strips non-pixel metadata from JPEG (EXIF, XMP, IPTC, COM)
 * and PNG (tEXt, zTXt, iTXt, eXIf, tIME) without decoding or re-encoding pixels.
 */
export function stripLosslessMetadata(bytes: Uint8Array, mimeType: string): Uint8Array {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
    return stripJpegMetadata(bytes);
  }
  if (mimeType === 'image/png') {
    return stripPngMetadata(bytes);
  }
  return bytes;
}

/**
 * Optimizes a base64 data URI losslessly (returns the original URI if no savings).
 */
export function optimizeDataUriLossless(uri: string): string {
  const parsed = parseDataUri(uri);
  if (!parsed) return uri;

  const stripped = stripLosslessMetadata(parsed.bytes, parsed.mimeType);
  if (stripped.length >= parsed.bytes.length) return uri;
  return toDataUri(stripped, parsed.mimeType);
}

function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return bytes;
  }

  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let pos = 2;

  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) return bytes;
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) return bytes;

    const marker = bytes[pos++];
    // Standalone markers (TEM, RST0..RST7, SOI, EOI)
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      kept.push(new Uint8Array([0xff, marker]));
      if (marker === 0xd9) break;
      continue;
    }

    // Start of Scan: copy remaining entropy-coded image stream verbatim
    if (marker === 0xda) {
      kept.push(new Uint8Array([0xff, marker]));
      kept.push(bytes.subarray(pos));
      break;
    }

    if (pos + 1 >= bytes.length) return bytes;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.length) return bytes;

    // Strip APP1 (EXIF/XMP/thumbnails), APP12, APP13 (IPTC), COM (comments)
    const shouldDrop =
      marker === 0xe1 || marker === 0xec || marker === 0xed || marker === 0xfe;

    if (!shouldDrop) {
      kept.push(new Uint8Array([0xff, marker]));
      kept.push(bytes.subarray(pos, pos + segLen));
    }
    pos += segLen;
  }

  const totalLen = kept.reduce((sum, part) => sum + part.length, 0);
  if (totalLen >= bytes.length) return bytes;

  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const part of kept) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_DROP_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);

function stripPngMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 8) return bytes;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIG[i]) return bytes;
  }

  const kept: Uint8Array[] = [bytes.subarray(0, 8)];
  let pos = 8;
  let sawEnd = false;

  while (pos + 12 <= bytes.length) {
    const chunkLen =
      ((bytes[pos] << 24) |
        (bytes[pos + 1] << 16) |
        (bytes[pos + 2] << 8) |
        bytes[pos + 3]) >>>
      0;
    const totalChunkLen = 12 + chunkLen;
    if (pos + totalChunkLen > bytes.length) return bytes;

    const chunkType = String.fromCharCode(
      bytes[pos + 4],
      bytes[pos + 5],
      bytes[pos + 6],
      bytes[pos + 7]
    );

    if (!PNG_DROP_CHUNKS.has(chunkType)) {
      kept.push(bytes.subarray(pos, pos + totalChunkLen));
    }

    pos += totalChunkLen;
    if (chunkType === 'IEND') {
      sawEnd = true;
      break;
    }
  }

  if (!sawEnd) return bytes;
  const totalLen = kept.reduce((sum, part) => sum + part.length, 0);
  if (totalLen >= bytes.length) return bytes;

  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const part of kept) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// --- Zero-Dependency ZIP Archive Builder ---

export interface ZipEntryInput {
  path: string;
  data: Uint8Array;
  compress?: boolean;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    await writer.write(copy);
    await writer.close();

    const chunks: Uint8Array[] = [];
    const reader = cs.readable.getReader();
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }

    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Packages entries into a standard PKZIP Blob without copying large media
 * buffers more than necessary.
 */
export async function createZipBlob(entries: ZipEntryInput[]): Promise<Blob> {
  const encoder = new TextEncoder();
  const parts: BlobPart[] = [];
  const centralDir: Uint8Array[] = [];
  let localOffset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(now.getFullYear(), 1980) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path);
    const uncompressed = entry.data;
    const crc = crc32(uncompressed);

    let method = 0; // STORE
    let payload = uncompressed;
    if (entry.compress) {
      const deflated = await deflateRaw(uncompressed);
      if (deflated && deflated.length < uncompressed.length) {
        method = 8; // DEFLATE
        payload = deflated;
      }
    }

    // Local File Header (30 bytes + filename)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, uncompressed.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    const payloadCopy = new Uint8Array(payload.length);
    payloadCopy.set(payload);

    parts.push(lfh, payloadCopy);

    // Central Directory Header (46 bytes + filename)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, uncompressed.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, localOffset, true);
    cdh.set(nameBytes, 46);

    centralDir.push(cdh);
    localOffset += lfh.length + payload.length;
  }

  let cdSize = 0;
  for (const cdh of centralDir) {
    parts.push(new Uint8Array(cdh));
    cdSize += cdh.length;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, localOffset, true);
  ev.setUint16(20, 0, true);
  parts.push(eocd);

  return new Blob(parts, { type: 'application/zip' });
}
