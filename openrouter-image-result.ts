import { z } from 'zod';

// Same bound as BB's projects attachment upload (PROMPT_ATTACHMENT_MAX_BYTES).
export const MAX_IMAGE_BYTES = 35 * 1024 * 1024;
const MAX_BASE64_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_IMAGE_JSON_BYTES = MAX_BASE64_BYTES + 64 * 1024;
const image = z.object({ data: z.array(z.object({ b64_json: z.string().min(1) })).length(1) });
const tooLarge = 'OpenRouter вернул изображение больше лимита вложений BB в 35 МиБ.';
const noImage = 'OpenRouter не вернул растровое изображение.';
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pngEnd = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);

export async function readBoundedImageJson(response: Response, maxBytes = MAX_IMAGE_JSON_BYTES): Promise<unknown> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error(tooLarge);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(noImage);
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(tooLarge);
      }
      chunks.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    } catch {
      throw new Error(noImage);
    }
  } finally {
    reader.releaseLock();
  }
}

export function decodeImageResult(raw: unknown) {
  const result = image.safeParse(raw);
  if (!result.success) throw new Error(noImage);
  const base64 = result.data.data[0]!.b64_json;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  if (base64.length > MAX_BASE64_BYTES || (base64.length * 3 / 4) - padding > MAX_IMAGE_BYTES) {
    throw new Error(tooLarge);
  }
  if (base64.length % 4 !== 0 || /[^a-zA-Z0-9+/]/.test(base64.slice(0, base64.length - padding))) {
    throw new Error('OpenRouter вернул некорректные данные изображения.');
  }
  return Buffer.from(base64, 'base64');
}

// Structural guards, not full pixel decoders. Demand at least one complete image
// data unit, not just the format's signature or a metadata-only container.
function hasPngPixels(bytes: Buffer) {
  if (bytes.length <= 33 + pngEnd.length || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('latin1', 12, 16) !== 'IHDR' || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20) ||
      !bytes.subarray(-pngEnd.length).equals(pngEnd)) return false;
  const end = bytes.length - pngEnd.length;
  let offset = 33;
  let data = false;
  while (offset + 12 <= end) {
    const length = bytes.readUInt32BE(offset);
    if (offset + length + 12 > end) return false;
    if (bytes.toString('latin1', offset + 4, offset + 8) === 'IDAT') data ||= length > 0;
    offset += length + 12;
  }
  return offset === end && data;
}

function hasJpegPixels(bytes: Buffer) {
  if (bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return false;
  let offset = 2;
  let frame = false;
  while (offset + 4 < bytes.length) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9) || offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length - 2) return false;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 11 || !bytes.readUInt16BE(offset + 3) || !bytes.readUInt16BE(offset + 5) ||
          length !== 8 + 3 * bytes[offset + 7]!) return false;
      frame = true;
    }
    if (marker === 0xda) {
      return frame && length >= 8 && length === 6 + 2 * bytes[offset + 2]! && offset + length < bytes.length - 2;
    }
    offset += length;
  }
  return false;
}

function hasWebpPixels(bytes: Buffer, offset = 12, end = bytes.length, topLevel = true): boolean {
  let frame = false;
  while (offset + 8 <= end) {
    const tag = bytes.toString('latin1', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const next = start + length + (length & 1);
    if (next > end) return false;
    if (tag === 'VP8 ') {
      if (length <= 10 || (bytes[start]! & 1) || bytes.readUIntBE(start + 3, 3) !== 0x9d012a ||
          !(bytes.readUInt16LE(start + 6) & 0x3fff) || !(bytes.readUInt16LE(start + 8) & 0x3fff)) return false;
      frame = true;
    } else if (tag === 'VP8L') {
      if (length <= 5 || bytes[start] !== 0x2f || (bytes[start + 4]! & 0xe0)) return false;
      frame = true;
    } else if (tag === 'VP8X') {
      if (!topLevel || offset !== 12 || length !== 10) return false;
    } else if (tag === 'ANMF' && topLevel) {
      if (length <= 16 || !hasWebpPixels(bytes, start + 16, start + length, false)) return false;
      frame = true;
    }
    offset = next;
  }
  return frame && offset === end;
}

function hasGifPixels(bytes: Buffer) {
  if (bytes.length < 15 || !bytes.readUInt16LE(6) || !bytes.readUInt16LE(8)) return false;
  const colorTableSize = (flags: number) => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
  let offset = 13 + colorTableSize(bytes[10]!);
  let frame = false;
  while (offset < bytes.length) {
    const tag = bytes[offset++];
    if (tag === 0x3b) return frame && offset === bytes.length;
    if (tag === 0x21) {
      offset++; // extension label
    } else if (tag === 0x2c) {
      if (offset + 9 > bytes.length || !bytes.readUInt16LE(offset + 4) || !bytes.readUInt16LE(offset + 6)) return false;
      offset += 9 + colorTableSize(bytes[offset + 8]!);
      const codeSize = bytes[offset++];
      if (codeSize === undefined || codeSize < 2 || codeSize > 8 || !bytes[offset]) return false;
      frame = true;
    } else {
      return false;
    }
    while (offset < bytes.length && bytes[offset]) offset += 1 + bytes[offset]!;
    if (offset >= bytes.length) return false;
    offset++;
  }
  return false;
}

export function rasterFormat(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(pngSignature)) {
    if (!hasPngPixels(bytes)) throw new Error('OpenRouter вернул повреждённый PNG.');
    return { ext: 'png', mimeType: 'image/png', label: 'PNG' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && hasJpegPixels(bytes)) {
    return { ext: 'jpg', mimeType: 'image/jpeg', label: 'JPEG' };
  }
  if (bytes.length >= 20 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) === bytes.length - 8 &&
      bytes.toString('latin1', 8, 12) === 'WEBP' && hasWebpPixels(bytes)) {
    return { ext: 'webp', mimeType: 'image/webp', label: 'WebP' };
  }
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6)) && hasGifPixels(bytes)) {
    return { ext: 'gif', mimeType: 'image/gif', label: 'GIF' };
  }
  throw new Error('OpenRouter вернул повреждённое изображение или неподдерживаемый формат.');
}
