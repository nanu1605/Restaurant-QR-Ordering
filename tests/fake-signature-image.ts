import { crc32, deflateSync } from 'node:zlib';

/**
 * A made-up "signature" for the tests of the signature image (docs/DECISIONS.md SA-113): a PNG of
 * a dark squiggle, drawn here in code, that is nobody's signature. The options make the PNGs a
 * test needs: other sizes and encodings (16-bit, Adam7-interlaced, no alpha), a text chunk (whose
 * words must never reach a PDF), and broken ones.
 */
export type FakeSignatureOptions = {
  width?: number;
  height?: number;
  /** 8 (default) or 16 bits a channel. */
  bitDepth?: 8 | 16;
  /** 6, RGBA on a transparent background (default); 2, RGB on white. */
  colourType?: 2 | 6;
  /** 1 for Adam7. */
  interlace?: 0 | 1;
  /** A tEXt chunk before the pixels, as cameras and editors write them. */
  text?: { keyword: string; value: string };
  /** In place of the compressed pixels. */
  idat?: Uint8Array;
  /** More chunks, as [type, data], after the header. */
  chunks?: [string, Uint8Array][];
};

const SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** One chunk: length, type, data, CRC. `crc` overrides the right one. */
export function pngChunk(type: string, data: Uint8Array, crc?: number): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc ?? crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, tail]);
}

/** The squiggle's ink at a pixel: a thick wavy stroke with a loop, left to right. */
function inked(x: number, y: number, width: number, height: number): boolean {
  const t = x / width;
  if (t < 0.06 || t > 0.94) return false;
  const middle = height / 2 + Math.sin(t * Math.PI * 5) * height * 0.28 * (1 - t * 0.5);
  const pen = Math.max(2, height / 40);
  const loopX = width * 0.3;
  const loopY = height * 0.45;
  const loop = Math.abs(Math.hypot(x - loopX, (y - loopY) * 1.6) - height * 0.18) < pen;
  return Math.abs(y - middle) < pen || loop;
}

/** The pixels' samples, a filter byte before each row, as one image or Adam7's seven passes. */
function rows(
  o: Required<
    Pick<FakeSignatureOptions, 'width' | 'height' | 'bitDepth' | 'colourType' | 'interlace'>
  >,
) {
  const channels = o.colourType === 6 ? 4 : 3;
  const sample = (x: number, y: number): number[] => {
    const ink = inked(x, y, o.width, o.height);
    if (o.colourType === 6) return ink ? [24, 28, 64, 255] : [255, 255, 255, 0];
    return ink ? [24, 28, 64] : [255, 255, 255];
  };
  const passes =
    o.interlace === 1
      ? [
          [0, 0, 8, 8],
          [4, 0, 8, 8],
          [0, 4, 4, 8],
          [2, 0, 4, 4],
          [0, 2, 2, 4],
          [1, 0, 2, 2],
          [0, 1, 1, 2],
        ]
      : [[0, 0, 1, 1]];
  const out: number[] = [];
  for (const [x0, y0, dx, dy] of passes) {
    if (x0! >= o.width || y0! >= o.height) continue;
    for (let y = y0!; y < o.height; y += dy!) {
      out.push(0);
      for (let x = x0!; x < o.width; x += dx!) {
        for (const value of sample(x, y).slice(0, channels)) {
          if (o.bitDepth === 16) out.push(value, value);
          else out.push(value);
        }
      }
    }
  }
  return Buffer.from(out);
}

/** A whole PNG of the squiggle (600 x 200, RGBA, 8-bit unless asked otherwise). */
export function fakeSignaturePng(options: FakeSignatureOptions = {}): Uint8Array {
  const o = {
    width: options.width ?? 600,
    height: options.height ?? 200,
    bitDepth: options.bitDepth ?? 8,
    colourType: options.colourType ?? 6,
    interlace: options.interlace ?? 0,
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(o.width, 0);
  header.writeUInt32BE(o.height, 4);
  header[8] = o.bitDepth;
  header[9] = o.colourType;
  header[12] = o.interlace;
  return new Uint8Array(
    Buffer.concat([
      SIGNATURE,
      pngChunk('IHDR', header),
      ...(options.text
        ? [
            pngChunk(
              'tEXt',
              Buffer.from(`${options.text.keyword}\0${options.text.value}`, 'latin1'),
            ),
          ]
        : []),
      ...(options.chunks ?? []).map(([type, data]) => pngChunk(type, data)),
      pngChunk('IDAT', options.idat ?? deflateSync(rows(o))),
      pngChunk('IEND', new Uint8Array(0)),
    ]),
  );
}
