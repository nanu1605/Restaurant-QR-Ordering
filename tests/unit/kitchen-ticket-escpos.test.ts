import { describe, expect, it } from 'vitest';

import {
  escposTicket,
  LONGEST_COMMAND,
  type Painter,
  RESET,
  toPlain,
} from '@/features/kitchen-tickets/escpos';
import { printedTicket, type PrintedTicket, testTicket } from '@/features/kitchen-tickets/paper';
import type { KitchenTicket, KitchenTicketLine } from '@/features/kitchen-tickets/ticket';

// Kitchen tickets as bytes for a Bluetooth printer (docs/DECISIONS.md P11-24).

const TZ = 'Asia/Kolkata';
const PAPERS = ['80mm', '58mm'] as const;
const COLUMNS = { '80mm': 48, '58mm': 32 };

const line = (name: string, more: Partial<KitchenTicketLine> = {}): KitchenTicketLine => ({
  quantity: 1,
  name,
  variant: null,
  addons: [],
  note: null,
  ...more,
});

const printed = (more: Partial<KitchenTicket> = {}): PrintedTicket =>
  printedTicket(
    {
      id: 't1',
      number: 47,
      kind: 'order',
      status: 'printing',
      stationId: 's1',
      station: 'Tandoor',
      table: '12',
      tokenNumber: null,
      roundNumber: 2,
      movedFrom: null,
      forNumbers: [],
      note: null,
      lines: [line('Tandoori Roti', { quantity: 4 })],
      again: false,
      claimable: true,
      createdAt: '2027-01-02T15:12:00.000Z',
      printedAt: null,
      ...more,
    },
    TZ,
  );

// ─── A printer that knows only these commands ───────────────────────────────

type Row = {
  /** What is on the line: "2x2 TABLE 12", with a bar between parts of different size. */
  text: string;
  /** The same without the sizes and the blanks around it. */
  words: string;
  /** How much of the line it takes, in letters of normal width. */
  columns: number;
  center: boolean;
  bold: boolean;
  inverse: boolean;
};
type Picture = { widthBytes: number; rows: number; data: Uint8Array };

/** Reads a ticket as a printer would, and fails on anything that isn't text or a known command. */
function read(bytes: Uint8Array) {
  const rows: Row[] = [];
  const pictures: Picture[] = [];
  let cuts = 0;
  let style = { size: [1, 1], center: false, bold: false, inverse: false };
  let parts: { size: string; text: string; wide: number }[] = [];
  let inverse = false;
  const next = (at: number) => bytes[at] ?? expect.fail('the ticket ends inside a command');

  for (let at = 0; at < bytes.length;) {
    const [code, command, value] = [next(at), bytes[at + 1], bytes[at + 2]];
    if (code >= 0x20 && code <= 0x7e) {
      const size = style.size.join('x');
      if (parts.at(-1)?.size !== size) parts.push({ size, text: '', wide: style.size[0]! });
      parts.at(-1)!.text += String.fromCharCode(code);
      inverse ||= style.inverse;
      at += 1;
    } else if (code === 0x0a) {
      rows.push({
        text: parts.map(({ size, text }) => `${size} ${text}`).join('|'),
        words: parts
          .map(({ text }) => text)
          .join('')
          .trim(),
        columns: parts.reduce((sum, { text, wide }) => sum + text.length * wide, 0),
        center: style.center,
        bold: style.bold,
        inverse,
      });
      parts = [];
      inverse = false;
      at += 1;
    } else if (code === 0x1b && command === 0x40) {
      style = { size: [1, 1], center: false, bold: false, inverse: false };
      at += 2;
    } else if (code === 0x1b && command === 0x61) {
      style.center = value === 1;
      at += 3;
    } else if (code === 0x1b && command === 0x45) {
      style.bold = value === 1;
      at += 3;
    } else if (code === 0x1b && (command === 0x4a || command === 0x64)) {
      at += 3;
    } else if (code === 0x1d && command === 0x21) {
      style.size = [(value! >> 4) + 1, (value! & 15) + 1];
      at += 3;
    } else if (code === 0x1d && command === 0x42) {
      style.inverse = value === 1;
      at += 3;
    } else if (code === 0x1d && command === 0x56) {
      cuts += 1;
      at += 3;
    } else if (code === 0x1d && command === 0x76) {
      // GS v 0 m xL xH yL yH, then exactly that many bytes.
      expect([value, next(at + 3)]).toEqual([0x30, 0]);
      const widthBytes = next(at + 4) + 256 * next(at + 5);
      const height = next(at + 6) + 256 * next(at + 7);
      const data = bytes.slice(at + 8, at + 8 + widthBytes * height);
      expect(data.length).toBe(widthBytes * height);
      expect(parts).toEqual([]);
      pictures.push({ widthBytes, rows: height, data });
      at += 8 + data.length;
    } else {
      expect.fail(`unknown byte ${code.toString(16)} ${command?.toString(16)} at ${at}`);
    }
  }
  expect(parts).toEqual([]);
  return { rows, pictures, cuts };
}

const texts = (ticket: PrintedTicket, paper: '80mm' | '58mm') =>
  read(escposTicket(ticket, paper)).rows.map((row) => row.text);

describe('a ticket in plain letters', () => {
  it('is these bytes, one by one', () => {
    const ticket = printed({
      number: 3,
      station: 'Bar',
      table: '5',
      roundNumber: 1,
      lines: [line('Lassi')],
    });
    const ascii = (text: string) => Array.from(text, (letter) => letter.charCodeAt(0));
    expect(Array.from(escposTicket(ticket, '58mm'))).toEqual([
      ...[0x1b, 0x40],
      // Station: centred, bold, double.
      ...[0x1b, 0x61, 1, 0x1b, 0x45, 1, 0x1d, 0x21, 0x11, ...ascii('BAR'), 0x0a],
      ...[0x1b, 0x4a, 12],
      // Table: four times as wide and high.
      ...[0x1b, 0x61, 1, 0x1b, 0x45, 1, 0x1d, 0x21, 0x33, ...ascii('TABLE 5'), 0x0a],
      ...[0x1b, 0x4a, 12],
      ...[0x1b, 0x61, 0, 0x1b, 0x45, 0, 0x1d, 0x21, 0x01],
      ...[...ascii('KOT 3      Round 1       8:42 pm'), 0x0a],
      ...[0x1b, 0x61, 0, 0x1b, 0x45, 0, 0x1d, 0x21, 0x00, ...ascii('-'.repeat(32)), 0x0a],
      // Dish: bold and double, the quantity apart from the name.
      ...[0x1b, 0x61, 0, 0x1b, 0x45, 1, 0x1d, 0x21, 0x11, ...ascii('1 x')],
      ...[0x1d, 0x21, 0x00, ...ascii('  '), 0x1d, 0x21, 0x11, ...ascii('LASSI'), 0x0a],
      ...[0x1b, 0x4a, 12],
      ...[0x1b, 0x61, 0, 0x1b, 0x45, 0, 0x1d, 0x21, 0x00, ...ascii('-'.repeat(32)), 0x0a],
      // Feed five lines, then cut.
      ...[0x1b, 0x64, 5, 0x1d, 0x56, 1],
    ]);
  });

  it('lays out an order for 80 mm paper', () => {
    const order = printed({
      note: 'serve together',
      lines: [
        line('Paneer Tikka', {
          quantity: 2,
          variant: 'Half',
          addons: ['Mint chutney'],
          note: 'less spicy',
        }),
        line('Tandoori Roti', { quantity: 12 }),
      ],
    });
    expect(texts(order, '80mm')).toEqual([
      '2x2 TANDOOR',
      '5x5 TABLE 12',
      '1x2 KOT 47              Round 2              8:42 pm',
      `1x1 ${'-'.repeat(48)}`,
      '2x2  2 x|1x1   |2x2 PANEER TIKKA (Half)',
      '1x1           |1x2 +|1x1  |1x2 Mint chutney',
      '1x1           |1x2 >|1x1  |1x2 less spicy',
      '2x2 12 x|1x1   |2x2 TANDOORI ROTI',
      `1x1 ${'-'.repeat(48)}`,
      '1x2 Note: serve together',
    ]);
  });

  it('uses the largest heading that fits, on both papers', () => {
    const heading = (table: string) =>
      PAPERS.map((paper) =>
        texts(printed({ table }), paper)
          .slice(1)
          .filter((text, index, all) => index < all.findIndex((row) => row.includes('KOT 47'))),
      );
    expect(heading('12')).toEqual([['5x5 TABLE 12'], ['4x4 TABLE 12']]);
    expect(heading('Takeaway 23')).toEqual([['4x4 TAKEAWAY 23'], ['4x4 TAKEAWAY', '4x4 23']]);
    expect(heading('Terrace 12 window side')).toEqual([
      ['4x4 TERRACE 12', '4x4 WINDOW SIDE'],
      ['3x3 TERRACE 12', '3x3 WINDOW', '3x3 SIDE'],
    ]);
    // A table's label has 30 letters at most.
    expect(heading('Rooftopterracebalconycornerten')).toEqual([
      ['2x2 ROOFTOPTERRACEBALCONYCOR', '2x2 NERTEN'],
      ['2x2 ROOFTOPTERRACEBA', '2x2 LCONYCORNERTEN'],
    ]);
  });

  it('prints a long dish name high but not wide, under itself', () => {
    const long = printed({
      lines: [
        line('Paneer Butter Masala', {
          variant: 'Half',
          note: 'no onion, no garlic, extra butter',
        }),
      ],
    });
    const dish = (paper: '80mm' | '58mm') => texts(long, paper).slice(4, -1);
    expect(dish('80mm')).toEqual([
      '2x2 1 x|1x1   |2x2 PANEER BUTTER MASALA',
      '1x1         |2x2 (Half)',
      '1x1         |1x2 >|1x1  |1x2 no onion, no garlic, extra butter',
    ]);
    expect(dish('58mm')).toEqual([
      '2x2 1 x|1x1   |1x2 PANEER BUTTER MASALA',
      '1x1         |1x2 (Half)',
      '1x1         |1x2 >|1x1  |1x2 no onion, no garlic,',
      '1x1           |1x2 extra butter',
    ]);
  });

  it('never makes a line wider than the paper', () => {
    const wide = printed({
      station: 'Chinese and Tandoor live counter',
      table: 'First floor balcony corner 12',
      number: 1047,
      roundNumber: 112,
      kind: 'cancelled',
      again: true,
      forNumbers: [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008],
      createdAt: '2027-01-02T07:12:00.000Z',
      note: 'n'.repeat(200),
      lines: [
        line('Chicken Hakka Noodles with Schezwan Sauce', {
          quantity: 20,
          variant: 'Family pack for six',
          addons: ['Crispy fried garlic and spring onion'],
          note: 'x'.repeat(120),
        }),
      ],
    });
    for (const paper of PAPERS) {
      const { rows } = read(escposTicket(wide, paper));
      for (const row of rows) expect(row.columns, row.text).toBeLessThanOrEqual(COLUMNS[paper]);
      // Nothing is lost on the way, not even of a word longer than a line.
      const all = rows.map((row) => row.words).join('');
      expect(all).toContain(`Note:${'n'.repeat(200)}`);
      expect(all).toContain('x'.repeat(120));
      expect(all).toContain('For KOT 1001, 1002, 1003,');
    }
  });

  it('shows what is special about a ticket white on black', () => {
    const cancelled = read(
      escposTicket(printed({ kind: 'cancelled', again: true, forNumbers: [47] }), '80mm'),
    ).rows;
    expect(cancelled.slice(0, 5).map(({ text, inverse }) => [text, inverse])).toEqual([
      ['2x2 TANDOOR', false],
      ['3x3  CANCELLED ', true],
      ['3x3  REPRINT ', true],
      ['5x5 TABLE 12', false],
      ['2x2 For KOT 47', false],
    ]);

    const moved = printed({
      kind: 'moved',
      movedFrom: '5',
      forNumbers: [47, 48],
      roundNumber: null,
      lines: [],
    });
    expect(texts(moved, '58mm')).toEqual([
      '2x2 TANDOOR',
      '2x2  TABLE CHANGED ',
      '2x2 TABLE 5 to',
      '4x4 TABLE 12',
      '2x2 For KOT 47, 48',
      '1x2 KOT 47                   8:42 pm',
      `1x1 ${'-'.repeat(32)}`,
    ]);
  });

  it('starts clean and ends with a cut', () => {
    for (const paper of PAPERS) {
      const bytes = escposTicket(printed(), paper);
      expect(bytes.slice(0, 2)).toEqual(RESET);
      expect(Array.from(bytes.slice(-6))).toEqual([0x1b, 0x64, 5, 0x1d, 0x56, 1]);
      expect(read(bytes).cuts).toBe(1);
    }
  });
});

describe('letters a printer may not have', () => {
  it('takes accents off and spells signs out', () => {
    expect(toPlain('Crème Brûlée')).toBe('Creme Brulee');
    expect(toPlain('CHEF’S “SPECIAL” – ½ PLATE…')).toBe('CHEF\'S "SPECIAL" - 1/2 PLATE...');
    expect(toPlain('Jalapeño × 2 • ₹')).toBe('Jalapeno x 2 * Rs');
    expect(toPlain('Smørrebrød Großer Æ')).toBe('Smorrebrod Grosser AE');
    expect(toPlain('a\u00a0b\u202fc')).toBe('a b c');
  });

  it('knows a text it can’t spell', () => {
    for (const text of [
      'पनीर',
      'दाल makhani',
      'பன்னீர்',
      'چکن',
      '🌶 hot',
      'Щи',
      'a\u001bb',
      'a\nb',
    ]) {
      expect(toPlain(text), text).toBeNull();
    }
  });
});

// ─── Pictures ───────────────────────────────────────────────────────────────

/** Draws each text as a black box of its size, and notes what it was asked for. */
function boxes() {
  const drawn: { text: string; x: number; size: number; bold: boolean }[] = [];
  const painter: Painter = {
    measure: (text, size) => Array.from(text).length * size * 0.5,
    paint(width, height, list, bold) {
      const rows = new Uint8Array((width / 8) * height);
      for (const { text, x, y, size } of list) {
        drawn.push({ text, x, size, bold });
        const right = Math.min(width, x + Array.from(text).length * size * 0.5);
        for (let row = Math.max(0, y - Math.round(size * 0.7)); row < y; row += 1) {
          for (let dot = x; dot < right; dot += 1) {
            rows[row * (width / 8) + (dot >> 3)]! |= 0x80 >> (dot & 7);
          }
        }
      }
      return rows;
    },
  };
  return { painter, drawn };
}

describe('a ticket with Hindi on it', () => {
  const hindi = printed({
    note: 'बच्चे के लिए, please',
    lines: [
      line('पनीर टिक्का', { quantity: 2, note: 'less spicy' }),
      line('Tandoori Roti', { note: 'मक्खन के साथ' }),
    ],
  });

  it('draws only the parts that need it, each where the text would stand', () => {
    const { painter, drawn } = boxes();
    const { rows } = read(escposTicket(hindi, '80mm', painter));
    expect(rows.map((row) => row.text)).toEqual([
      '2x2 TANDOOR',
      '5x5 TABLE 12',
      '1x2 KOT 47              Round 2              8:42 pm',
      `1x1 ${'-'.repeat(48)}`,
      // The first dish's name is a picture, its note is not.
      '1x1         |1x2 >|1x1  |1x2 less spicy',
      '2x2 1 x|1x1   |2x2 TANDOORI ROTI',
      `1x1 ${'-'.repeat(48)}`,
    ]);
    expect(drawn.map(({ text, x, bold }) => [text, x, bold])).toEqual([
      ['पनीर टिक्का', 96, true],
      ['2 x', 0, true],
      // Past its mark, which drawn letters make wider.
      ['मक्खन के साथ', 125, true],
      ['>', 96, true],
      ['Note: बच्चे के लिए, please', 0, true],
    ]);
  });

  it('sends pictures in low strips that say exactly how much is coming', () => {
    for (const paper of PAPERS) {
      const { painter } = boxes();
      const { pictures } = read(escposTicket(hindi, paper, painter));
      expect(pictures.length).toBeGreaterThan(5);
      for (const { widthBytes, rows, data } of pictures) {
        expect(rows).toBeLessThanOrEqual(24);
        expect(widthBytes * 8).toBeLessThanOrEqual(paper === '80mm' ? 576 : 384);
        expect(8 + data.length).toBeLessThanOrEqual(LONGEST_COMMAND);
      }
    }
  });

  it('puts the strips together to what was drawn, and leaves out the white around it', () => {
    const { painter } = boxes();
    const only = { ...printed({ lines: [] }), heading: 'बगीचा 2', details: ['KOT 47', '8:42 pm'] };
    const { pictures } = read(escposTicket(only, '58mm', painter));
    const joined = Uint8Array.from(pictures.flatMap(({ data }) => Array.from(data)));
    const width = pictures[0]!.widthBytes;
    // Seven letters of 125 dots, half as wide, are wider than 58 mm paper: the next size fits.
    const [left, right] = [Math.round((384 - 350) / 2), Math.round((384 + 350) / 2)];
    expect(width).toBe(Math.ceil(right / 8));
    expect(pictures.map(({ rows }) => rows)).toEqual([24, 24, 22]);
    const black = (row: number) =>
      Array.from({ length: width * 8 }, (_, dot) => dot).filter(
        (dot) => (joined[row * width + (dot >> 3)]! & (0x80 >> (dot & 7))) !== 0,
      );
    for (const row of [0, 23, 24, 69]) {
      expect([black(row)[0], black(row).length], `row ${row}`).toEqual([left, 350]);
    }
  });

  it('wraps drawn names by their real width, and takes smaller letters for a long one', () => {
    const name = 'पनीर बटर मसाला विशेष थाली बड़ी';
    const { painter, drawn } = boxes();
    read(escposTicket(printed({ lines: [line(name)] }), '58mm', painter));
    const names = drawn.filter(({ text }) => text !== '1 x');
    expect(names.map(({ text }) => text).join(' ')).toBe(name);
    for (const { text, x, size } of names) {
      expect(x + Array.from(text).length * size * 0.5).toBeLessThanOrEqual(384);
      expect(size).toBe(38);
    }
  });

  it('prints with question marks where nothing can be drawn', () => {
    const broken: Painter = {
      measure: () => {
        throw new Error('no canvas');
      },
      paint: () => new Uint8Array(),
    };
    const blank: Painter = { measure: () => 10, paint: (w, h) => new Uint8Array((w / 8) * h) };
    for (const painter of [broken, blank]) {
      const { rows, pictures } = read(escposTicket(hindi, '80mm', painter));
      expect(pictures).toEqual([]);
      expect(rows.map((row) => row.text)).toContain('2x2 2 x|1x1   |2x2 ???? ??????');
    }
  });
});

describe('what guests type', () => {
  const hostile =
    '\u001b@\u001d\u0056\u0000cut\u001bp\u0000\u0019\u0019 \u0010\u0014\u0001\r\n\u007f';

  it('can’t become a command', () => {
    const { painter } = boxes();
    const ticket = printed({
      table: `${hostile}7`,
      note: hostile,
      lines: [line(`Roti${hostile}`, { addons: [hostile], note: hostile })],
    });
    for (const paper of PAPERS) expect(read(escposTicket(ticket, paper, painter)).cuts).toBe(1);
  });

  it('can’t become one even when it reaches the printer part as it is', () => {
    const { painter } = boxes();
    const raw: PrintedTicket = {
      station: hostile,
      banners: [hostile],
      from: hostile,
      heading: hostile,
      about: hostile,
      details: [hostile, hostile],
      dishes: [{ quantity: hostile, name: hostile, extras: [{ mark: '>', text: hostile }] }],
      note: hostile,
    };
    const none: Painter = {
      measure: () => 0,
      paint: () => {
        throw new Error('no canvas');
      },
    };
    for (const draw of [painter, none]) {
      expect(read(escposTicket(raw, '80mm', draw)).cuts).toBe(1);
    }
  });
});

it('prints the test ticket on both papers', () => {
  for (const paper of PAPERS) {
    const { painter, drawn } = boxes();
    const { rows, cuts } = read(escposTicket(testTicket('Tandoor', TZ), paper, painter));
    expect(rows[1]).toMatchObject({ text: '3x3  TEST ', inverse: true });
    expect(drawn.map(({ text }) => text)).toContain('कम तीखा');
    expect(cuts).toBe(1);
  }
});
