import type { PaperWidth } from '@/features/billing/bill';

import { fitText, type PrintedTicket, type Sizes } from './paper';

/**
 * A kitchen ticket as ESC/POS, the bytes thermal printers take over Bluetooth, for 80 mm and 58 mm
 * paper. Plain letters go as text, in the printer's own font. A part with any other letter, Hindi
 * above all, is drawn on a canvas and sent as a picture: cheap printers have no such letters. Only
 * the oldest commands are used, the ones every copy of an Epson printer knows.
 *
 * Nothing that was typed can become a command: text is only ever sent when all of it is between a
 * space and a tilde.
 */

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

/** Every style back to normal, and a half-received line forgotten. Prints nothing by itself. */
export const RESET = Uint8Array.of(ESC, 0x40);

/** The printer's letters, in dots; 8 dots are a millimetre. */
const LETTER = { width: 12, height: 24 };
const PAPER_DOTS = { '80mm': 576, '58mm': 384 } as const;

/** Pictures go in strips of one letter's height: a cheap printer's memory holds little more. */
const STRIP_ROWS = LETTER.height;
/** The longest single command, which a printer may still wait for after a ticket broke off. */
export const LONGEST_COMMAND = 8 + (PAPER_DOTS['80mm'] / 8) * STRIP_ROWS;

/** How many times as wide and as high as the printer's normal letters. */
type Size = readonly [wide: number, high: number];

const NORMAL: Size = [1, 1];
const DOUBLE: Size = [2, 2];
const TALL: Size = [1, 2];

/**
 * The heading, as large as its words allow. Five times at most, also where six would fit: some
 * 80 mm printers have 42 letters to a line, not 48, and would break "TABLE 12" into "TABLE 1" and
 * "2".
 */
const HEADING: Sizes<Size> = [
  [[5, 5], 1],
  [[4, 4], 1],
  [[3, 3], 1],
  [[4, 4], 2],
  [[3, 3], 2],
  [[3, 3], 3],
  [DOUBLE, Infinity],
];
const BANNER: Sizes<Size> = [
  [[3, 3], 1],
  [DOUBLE, Infinity],
];
/** Double, unless that takes more than two lines. */
const LARGE: Sizes<Size> = [
  [DOUBLE, 2],
  [TALL, Infinity],
];
const SMALL: Sizes<Size> = [[TALL, Infinity]];

type Part = {
  text: string;
  sizes: Sizes<Size>;
  bold?: boolean;
  center?: boolean;
  /** White on black, for our own words only. */
  inverse?: boolean;
  /** Where its lines start, in normal letters from the left. */
  indent?: number;
  /** What stands before its first line: a dish's quantity, or the mark of an add-on or note. */
  lead?: { text: string; at: number; size: Size };
};

// ─── Plain letters ──────────────────────────────────────────────────────────

/** Letters and signs without an accent to take off, in plain letters. */
const PLAIN: Record<string, string> = {
  ß: 'ss',
  æ: 'ae',
  Æ: 'AE',
  œ: 'oe',
  Œ: 'OE',
  ø: 'o',
  Ø: 'O',
  đ: 'd',
  Đ: 'D',
  ł: 'l',
  Ł: 'L',
  ı: 'i',
  '‘': "'",
  '’': "'",
  '‚': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '–': '-',
  '—': '-',
  '−': '-',
  '·': '-',
  '•': '*',
  '×': 'x',
  '⁄': '/',
  '₹': 'Rs',
};

/** A text in the letters every printer has ("Crème" as "Creme"), or null if it has others. */
export function toPlain(text: string): string | null {
  const bare = text
    .replaceAll('´', "'")
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '');
  const plain = Array.from(bare, (letter) => PLAIN[letter] ?? letter).join('');
  return /^[ -~]*$/.test(plain) ? plain : null;
}

/** Text at a size. The one place where a text becomes bytes, so it lets nothing else through. */
function letters(text: string, [wide, high]: Size): number[] {
  const bytes = Array.from(text, (letter) => letter.charCodeAt(0));
  return [GS, 0x21, ((wide - 1) << 4) | (high - 1)].concat(
    bytes.map((byte) => (byte >= 0x20 && byte <= 0x7e ? byte : 0x3f)),
  );
}

const blanks = (count: number) => (count > 0 ? letters(' '.repeat(count), NORMAL) : []);

/** White space between lines, in dots. */
const feed = (height: number) => [ESC, 0x4a, height];

function asText(
  { sizes, bold, center, inverse, indent = 0, lead }: Part,
  text: string,
  dots: number,
) {
  const edge = inverse ? ' ' : '';
  const { size, lines } = fitText(
    text,
    sizes,
    dots / LETTER.width - indent,
    (line, [wide]) => (line.length + 2 * edge.length) * wide,
  );
  const bytes = [ESC, 0x61, center ? 1 : 0, ESC, 0x45, bold ? 1 : 0];
  lines.forEach((line, index) => {
    let at = 0;
    if (lead && index === 0) {
      bytes.push(...blanks(lead.at), ...letters(lead.text, lead.size));
      at = lead.at + lead.text.length * lead.size[0];
    }
    bytes.push(...blanks(indent - at));
    if (inverse) bytes.push(GS, 0x42, 1);
    bytes.push(...letters(edge + line + edge, size));
    if (inverse) bytes.push(GS, 0x42, 0);
    bytes.push(LF);
  });
  return bytes;
}

// ─── Pictures ───────────────────────────────────────────────────────────────

/** Draws text in dots. In the browser a canvas; unit tests have none and bring their own. */
export type Painter = {
  /** How wide a text is, in dots, with letters of `size` dots. */
  measure(text: string, size: number, bold: boolean): number;
  /** Black on white: a bit for each dot, 1 for black, each row in whole bytes. `y` is the baseline. */
  paint(
    width: number,
    height: number,
    texts: { text: string; x: number; y: number; size: number }[],
    bold: boolean,
  ): Uint8Array;
};

let canvas: CanvasRenderingContext2D | null = null;

/** One canvas for every ticket, made when the first one needs it. */
function context(): CanvasRenderingContext2D {
  canvas ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!canvas) throw new Error('no canvas');
  return canvas;
}

const font = (size: number, bold: boolean) => `${bold ? 700 : 500} ${size}px system-ui, sans-serif`;

export const canvasPainter: Painter = {
  measure(text, size, bold) {
    const pen = context();
    pen.font = font(size, bold);
    return pen.measureText(text).width;
  },
  paint(width, height, texts, bold) {
    const pen = context();
    // Setting its size also clears it.
    pen.canvas.width = width;
    pen.canvas.height = height;
    pen.fillStyle = '#fff';
    pen.fillRect(0, 0, width, height);
    pen.fillStyle = '#000';
    for (const { text, x, y, size } of texts) {
      pen.font = font(size, bold);
      pen.fillText(text, x, y);
    }

    const { data } = pen.getImageData(0, 0, width, height);
    const rows = new Uint8Array((width / 8) * height);
    for (let dot = 0; dot < width * height; dot += 1) {
      const [red, green, blue] = [data[dot * 4]!, data[dot * 4 + 1]!, data[dot * 4 + 2]!];
      // A little under white counts as black: thin strokes stay whole.
      if (red * 0.3 + green * 0.59 + blue * 0.11 < 160) rows[dot >> 3]! |= 0x80 >> (dot & 7);
    }
    return rows;
  },
};

/** The letters' size in dots that looks like a size of the printer's own. */
const drawnSize = ([wide, high]: Size) => Math.round((wide + high) * 12.5);

function asPicture(
  { text, sizes, bold = false, center, indent = 0, lead }: Part,
  dots: number,
  painter: Painter,
) {
  const measure = (line: string, size: Size) => painter.measure(line, drawnSize(size), bold);
  // Drawn letters have widths of their own, so what stands before the text may need more room.
  const leadEnd = lead ? lead.at * LETTER.width + measure(lead.text, lead.size) + 10 : 0;
  const left = Math.ceil(Math.max(indent * LETTER.width, leadEnd));
  // A few dots short of the edge: letters can reach a little past their own width.
  const { size, lines } = fitText(text, sizes, dots - left - 4, measure);
  const height = drawnSize(size);
  // Room above and below for the tallest script; what stays white isn't sent.
  const baseline = (index: number) => Math.round(height * (1.2 + 1.35 * index));
  const texts = lines.map((line, index) => ({
    text: line,
    x: center ? Math.max(0, Math.round((dots - measure(line, size)) / 2)) : left,
    y: baseline(index),
    size: height,
  }));
  if (lead) {
    const { at, text: leadText, size: leadSize } = lead;
    texts.push({ text: leadText, x: at * LETTER.width, y: texts[0]!.y, size: drawnSize(leadSize) });
  }

  const rowBytes = dots / 8;
  const drawn = painter.paint(dots, baseline(lines.length), texts, bold);
  // The black part: from its first row to its last, and up to its last column.
  let [first, last, width] = [Infinity, 0, 0];
  drawn.forEach((byte, index) => {
    if (byte === 0) return;
    last = Math.floor(index / rowBytes);
    first = Math.min(first, last);
    width = Math.max(width, (index % rowBytes) + 1);
  });
  if (width === 0) throw new Error('nothing drawn');

  const bytes = [ESC, 0x61, 0, ...feed(6)];
  for (let top = first; top <= last; top += STRIP_ROWS) {
    const rows = Math.min(STRIP_ROWS, last + 1 - top);
    bytes.push(GS, 0x76, 0x30, 0, width, 0, rows, 0);
    for (let row = top; row < top + rows; row += 1) {
      bytes.push(...drawn.subarray(row * rowBytes, row * rowBytes + width));
    }
  }
  return bytes.concat(feed(6));
}

// ─── The ticket ─────────────────────────────────────────────────────────────

/** The parts of a row with the space between them shared out: first at the left, last at the right. */
function spread(parts: string[], columns: number): string {
  const free = columns - parts.join('').length;
  const gaps = parts.length - 1;
  return parts.reduce((row, part, index) => {
    const space = Math.floor((free * index) / gaps) - Math.floor((free * (index - 1)) / gaps);
    return row + ' '.repeat(Math.max(2, space)) + part;
  });
}

/** The whole ticket, ready to send (serial-printer.ts). */
export function escposTicket(
  ticket: PrintedTicket,
  paper: PaperWidth,
  painter: Painter = canvasPainter,
): Uint8Array {
  const dots = PAPER_DOTS[paper];
  const columns = dots / LETTER.width;
  const bytes: number[] = [...RESET];

  const print = (part: Part) => {
    const plain = toPlain(part.text);
    if (plain !== null) {
      bytes.push(...asText(part, plain, dots));
      return;
    }
    let picture: number[];
    try {
      picture = asPicture(part, dots, painter);
    } catch {
      // No canvas: the letters a printer lacks become question marks, but the ticket prints.
      picture = asText(part, part.text, dots);
    }
    for (const byte of picture) bytes.push(byte);
  };
  const space = (height: number) => bytes.push(...feed(height));
  const rule = () => print({ text: '-'.repeat(columns), sizes: [[NORMAL, 1]] });

  print({ text: ticket.station, sizes: LARGE, bold: true, center: true });
  for (const text of ticket.banners) {
    space(8);
    print({ text, sizes: BANNER, bold: true, center: true, inverse: true });
  }
  space(12);
  if (ticket.from) print({ text: ticket.from, sizes: LARGE, bold: true, center: true });
  print({ text: ticket.heading, sizes: HEADING, bold: true, center: true });
  if (ticket.about) print({ text: ticket.about, sizes: LARGE, bold: true, center: true });
  space(12);
  print({ text: spread(ticket.details, columns), sizes: SMALL });

  if (ticket.dishes.length > 0) {
    rule();
    const widest = Math.max(...ticket.dishes.map((dish) => dish.quantity.length));
    const indent = (widest + 1) * DOUBLE[0];
    for (const dish of ticket.dishes) {
      const quantity = dish.quantity.padStart(widest);
      print({
        text: dish.name,
        sizes: LARGE,
        bold: true,
        indent,
        lead: { text: quantity, at: 0, size: DOUBLE },
      });
      for (const { mark, text } of dish.extras) {
        const lead = { text: mark, at: indent, size: TALL };
        print({ text, sizes: SMALL, bold: mark === '>', indent: indent + 2, lead });
      }
      space(12);
    }
  }
  // Also without a note: a ticket that ends in a line is a whole one.
  rule();
  if (ticket.note) print({ text: ticket.note, sizes: SMALL, bold: true });

  // Five lines bring the last one past the blade or the tear bar. Without a blade the cut is ignored,
  // and it is spelled without a byte that could print as a letter.
  bytes.push(ESC, 0x64, 5, GS, 0x56, 1);
  return Uint8Array.from(bytes);
}
