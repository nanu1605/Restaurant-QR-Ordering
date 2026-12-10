import 'server-only';

import { crc32, inflateSync } from 'node:zlib';

import {
  SIGNATURE_IMAGE_HEIGHT,
  SIGNATURE_IMAGE_MAX_BYTES,
  SIGNATURE_IMAGE_WIDTH,
  type SignatureImageProblem,
} from './signature-image';

/**
 * A signature image's PNG, read by its own bytes and never by a name or a claimed type
 * (docs/DECISIONS.md SA-113): the 8-byte PNG signature, then the IHDR chunk (13 bytes: the size,
 * a bit depth and colour type a PNG may have, compression and filter method 0, interlace 0 or 1),
 * every chunk whole with its CRC, IEND last, nothing after it, no animation, and the compressed
 * pixels (IDAT) one complete zlib stream that inflates to exactly the rows its header promises.
 *
 * Checked before pdf-lib ever sees a file: pdf-lib's PNG decoder (UPNG) inflates with its own
 * code, which never returns on some broken streams, and would stop the server's event loop. So
 * this runs at upload and again before every document is drawn with a stored image.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Colour types and the bit depths each may have, with its channels a pixel. */
const COLOUR_TYPES: Record<number, { channels: number; depths: number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};

/** Adam7's passes: where each starts and how far apart its pixels are. */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

export type SignaturePng =
  | { ok: true; width: number; height: number; bitDepth: number; colourType: number }
  | { ok: false; problem: SignatureImageProblem };

const refused = (problem: SignatureImageProblem): SignaturePng => ({ ok: false, problem });

function u32(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0
  );
}

/** The bytes the filtered rows take, a filter byte each: one image, or Adam7's seven. */
function rawLength(width: number, height: number, bitsPerPixel: number, interlace: number) {
  const rows = (w: number, h: number) =>
    w > 0 && h > 0 ? h * (1 + Math.ceil((w * bitsPerPixel) / 8)) : 0;
  if (interlace === 0) return rows(width, height);
  return ADAM7.reduce(
    (sum, [x0, y0, dx, dy]) =>
      sum + rows(Math.ceil((width - x0) / dx), Math.ceil((height - y0) / dy)),
    0,
  );
}

/** The image's size if it is a whole PNG this app draws, else why not. */
export function readSignaturePng(bytes: Uint8Array): SignaturePng {
  if (bytes.length > SIGNATURE_IMAGE_MAX_BYTES) return refused('too_large');
  // The signature, then IHDR: 13 bytes, always the first chunk.
  if (
    bytes.length < 8 + 25 ||
    PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte) ||
    u32(bytes, 8) !== 13 ||
    String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR'
  ) {
    return refused('not_png');
  }
  const width = u32(bytes, 16);
  const height = u32(bytes, 20);
  const [bitDepth, colourType, compression, filter, interlace] = bytes.subarray(24, 29);
  const colour = COLOUR_TYPES[colourType!];
  if (
    width === 0 ||
    height === 0 ||
    !colour?.depths.includes(bitDepth!) ||
    compression !== 0 ||
    filter !== 0 ||
    (interlace !== 0 && interlace !== 1)
  ) {
    return refused('not_png');
  }
  if (width < SIGNATURE_IMAGE_WIDTH.min || height < SIGNATURE_IMAGE_HEIGHT.min) {
    return refused('too_small');
  }
  if (width > SIGNATURE_IMAGE_WIDTH.max || height > SIGNATURE_IMAGE_HEIGHT.max) {
    return refused('too_big');
  }

  // Every chunk whole, its CRC right; IEND last and nothing after it.
  const idat: Uint8Array[] = [];
  let at = 8;
  let ended = false;
  while (at < bytes.length) {
    if (ended || bytes.length - at < 12) return refused('damaged');
    const length = u32(bytes, at);
    if (length > bytes.length - at - 12) return refused('damaged');
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (!/^[A-Za-z]{4}$/.test(type)) return refused('damaged');
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (crc32(bytes.subarray(at + 4, at + 8 + length)) !== u32(bytes, at + 8 + length)) {
      return refused('damaged');
    }
    if (type === 'IHDR' && at !== 8) return refused('damaged');
    // An animated PNG: pdf-lib draws none.
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') return refused('unreadable');
    if (type === 'IDAT') idat.push(data);
    if (type === 'IEND') {
      if (length !== 0) return refused('damaged');
      ended = true;
    }
    at += 12 + length;
  }
  if (!ended || idat.length === 0) return refused('damaged');

  // The pixels: one complete zlib stream (its checksum too), exactly as long as the rows.
  const expected = rawLength(width, height, colour.channels * bitDepth!, interlace!);
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    return refused('damaged');
  }
  if (inflated.length !== expected) return refused('damaged');
  return { ok: true, width, height, bitDepth: bitDepth!, colourType: colourType! };
}
