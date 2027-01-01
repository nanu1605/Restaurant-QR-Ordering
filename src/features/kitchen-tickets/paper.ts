import { formatClockTime, tableHeading } from '@/features/ordering/format';

import type { KitchenTicket, KitchenTicketLine } from './ticket';

/**
 * What a kitchen ticket says on paper (docs/DECISIONS.md P11-24), worked out once. Both printers lay
 * out this one description, from top to bottom in the order of its fields: the browser's
 * (components/ticket-paper.tsx) and the Bluetooth one (escpos.ts), so they say the same. Our own
 * words are English. Names and notes stay as typed, in any script, except that dishes, tables and
 * stations are in capitals, to read from two metres. A price is never on it.
 */

export type PrintedTicket = {
  /** "TANDOOR" */
  station: string;
  /** What is special about it, white on black: CANCELLED, TABLE CHANGED, REPRINT, TEST. */
  banners: string[];
  /** For a table change, read on into the heading: "TABLE 5 to". */
  from: string | null;
  /** Very large: "TABLE 12", "TAKEAWAY 23", "TERRACE 2". */
  heading: string;
  /** The tickets a cancelled or moved one is about: "For KOT 47, 48". */
  about: string | null;
  /** In one row: "KOT 47", "Round 2", "8:42 pm". */
  details: string[];
  dishes: PrintedDish[];
  /** "Note: serve together" */
  note: string | null;
};

export type PrintedDish = {
  /** "2 x" */
  quantity: string;
  /** "PANEER TIKKA (Half)" */
  name: string;
  /** Under the name: "+ Mint chutney" for an add-on, "> less spicy" for the note, which stands out. */
  extras: { mark: '+' | '>'; text: string }[];
};

/**
 * Typed text as one clean line. To a printer a control character is a command, and the marks that
 * turn a line's direction can make it read as something else. Joiners stay: Hindi is written with
 * them.
 */
function clean(text: string): string {
  return text
    .replace(/\p{Cf}/gu, (mark) => ('\u200c\u200d'.includes(mark) ? mark : ''))
    .replace(/[\p{Cc}\p{Z}]+/gu, ' ')
    .trim();
}

const capitals = (text: string) => clean(text).toUpperCase();
const headingOf = (label: string) => tableHeading(clean(label)).toUpperCase();

function printedDish(line: KitchenTicketLine): PrintedDish {
  const note = clean(line.note ?? '');
  return {
    quantity: `${line.quantity} x`,
    name: line.variant ? `${capitals(line.name)} (${clean(line.variant)})` : capitals(line.name),
    extras: [
      ...line.addons.map((addon) => ({ mark: '+' as const, text: clean(addon) })),
      ...(note ? [{ mark: '>' as const, text: note }] : []),
    ],
  };
}

const BANNERS = { order: null, cancelled: 'CANCELLED', moved: 'TABLE CHANGED' } as const;

/** The ticket as it goes on paper, with times in the restaurant's timezone. */
export function printedTicket(ticket: KitchenTicket, timezone: string): PrintedTicket {
  const banner = BANNERS[ticket.kind];
  const note = clean(ticket.note ?? '');
  return {
    station: capitals(ticket.station),
    banners: [...(banner ? [banner] : []), ...(ticket.again ? ['REPRINT'] : [])],
    from: ticket.kind === 'moved' && ticket.movedFrom ? `${headingOf(ticket.movedFrom)} to` : null,
    heading: headingOf(ticket.table),
    about: ticket.forNumbers.length > 0 ? `For KOT ${ticket.forNumbers.join(', ')}` : null,
    details: [
      `KOT ${ticket.number}`,
      ...(ticket.roundNumber === null ? [] : [`Round ${ticket.roundNumber}`]),
      clean(formatClockTime(ticket.createdAt, timezone)),
    ],
    dishes: ticket.lines.map(printedDish),
    note: note ? `Note: ${note}` : null,
  };
}

/**
 * What Test ticket prints: a long name, an option, an add-on and a note in Hindi, so that whatever
 * this printer can't do shows before a real order does. KOT 0 is never a real ticket's number.
 */
export function testTicket(
  station: string,
  timezone: string,
  now: Date = new Date(),
): PrintedTicket {
  const line = { variant: null, addons: [], note: null };
  const ticket: KitchenTicket = {
    id: 'test',
    number: 0,
    kind: 'order',
    status: 'printing',
    stationId: null,
    station,
    table: '12',
    tokenNumber: null,
    roundNumber: 1,
    movedFrom: null,
    forNumbers: [],
    note: 'Test print. Nothing to cook.',
    lines: [
      {
        quantity: 2,
        name: 'Paneer Tikka',
        variant: 'Half',
        addons: ['Mint chutney'],
        note: 'less spicy',
      },
      { ...line, quantity: 1, name: 'Paneer Butter Masala', variant: 'Full', note: 'कम तीखा' },
      { ...line, quantity: 12, name: 'Tandoori Roti' },
    ],
    again: false,
    claimable: false,
    createdAt: now.toISOString(),
    printedAt: null,
  };
  return { ...printedTicket(ticket, timezone), banners: ['TEST'] };
}

// ─── Lines and sizes ────────────────────────────────────────────────────────

/** A word as its letters, so a split never tears a Hindi syllable apart (but in an old browser). */
const letters = (word: string) =>
  'Segmenter' in Intl
    ? Array.from(new Intl.Segmenter('en').segment(word), ({ segment }) => segment)
    : Array.from(word);

/**
 * Breaks a text between words into lines no wider than `room`, by `measure`. Only a word that is
 * wider than a whole line is split, so nothing is ever cut off.
 */
export function wrapText(
  text: string,
  room: number,
  measure: (text: string) => number = (line) => line.length,
): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const longer = line ? `${line} ${word}` : word;
    if (measure(longer) <= room) {
      line = longer;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const letter of letters(word)) {
      if (line && measure(line + letter) > room) {
        lines.push(line);
        line = '';
      }
      line += letter;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Sizes to try for a text, the best first, each with the most lines it may take there. */
export type Sizes<Size> = readonly (readonly [size: Size, lines: number])[];

/**
 * The first size at which a text takes few enough lines without splitting a word; else the last
 * size, in as many lines as it needs.
 */
export function fitText<Size>(
  text: string,
  sizes: Sizes<Size>,
  room: number,
  measure: (text: string, size: Size) => number,
): { size: Size; lines: string[] } {
  const tried = sizes.map(([size, most]) => {
    const lines = wrapText(text, room, (line) => measure(line, size));
    return { size, lines, fits: lines.length <= most && lines.join(' ') === text };
  });
  const { size, lines } = tried.find(({ fits }) => fits) ?? tried.at(-1)!;
  return { size, lines };
}
