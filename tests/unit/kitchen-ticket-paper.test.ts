import { describe, expect, it } from 'vitest';

import { fitText, printedTicket, testTicket, wrapText } from '@/features/kitchen-tickets/paper';
import type { KitchenTicket, KitchenTicketLine } from '@/features/kitchen-tickets/ticket';

// What a kitchen ticket says on paper (docs/DECISIONS.md P11-24), for both printers.

const TZ = 'Asia/Kolkata';

const line = (name: string, more: Partial<KitchenTicketLine> = {}): KitchenTicketLine => ({
  quantity: 1,
  name,
  variant: null,
  addons: [],
  note: null,
  ...more,
});

const ticket = (more: Partial<KitchenTicket> = {}): KitchenTicket => ({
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
});

describe('a ticket on paper', () => {
  it('is the order as the owner picked it: station, table, KOT, dishes, note', () => {
    const order = ticket({
      note: 'serve together',
      lines: [
        line('Paneer Tikka', {
          quantity: 2,
          variant: 'Half',
          addons: ['Mint chutney', 'Extra paneer'],
          note: 'less spicy',
        }),
        line('Tandoori Roti', { quantity: 4 }),
      ],
    });
    expect(printedTicket(order, TZ)).toEqual({
      station: 'TANDOOR',
      banners: [],
      from: null,
      heading: 'TABLE 12',
      about: null,
      details: ['KOT 47', 'Round 2', '8:42 pm'],
      dishes: [
        {
          quantity: '2 x',
          name: 'PANEER TIKKA (Half)',
          extras: [
            { mark: '+', text: 'Mint chutney' },
            { mark: '+', text: 'Extra paneer' },
            { mark: '>', text: 'less spicy' },
          ],
        },
        { quantity: '4 x', name: 'TANDOORI ROTI', extras: [] },
      ],
      note: 'Note: serve together',
    });
  });

  it('names a numbered table, a named one and a takeaway', () => {
    const heading = (table: string) => printedTicket(ticket({ table }), TZ).heading;
    expect(heading('12')).toBe('TABLE 12');
    expect(heading('12A')).toBe('TABLE 12A');
    expect(heading('Terrace 2')).toBe('TERRACE 2');
    expect(heading('Takeaway 23')).toBe('TAKEAWAY 23');
  });

  it('says what was cancelled, and on which ticket it was', () => {
    const cancelled = ticket({ kind: 'cancelled', number: 49, forNumbers: [47, 48] });
    expect(printedTicket(cancelled, TZ)).toMatchObject({
      banners: ['CANCELLED'],
      heading: 'TABLE 12',
      about: 'For KOT 47, 48',
      details: ['KOT 49', 'Round 2', '8:42 pm'],
    });
  });

  it('says which table moved where, with the new one as its heading', () => {
    const moved = ticket({
      kind: 'moved',
      movedFrom: 'Terrace 2',
      roundNumber: null,
      forNumbers: [47],
      lines: [],
    });
    expect(printedTicket(moved, TZ)).toMatchObject({
      banners: ['TABLE CHANGED'],
      from: 'TERRACE 2 to',
      heading: 'TABLE 12',
      about: 'For KOT 47',
      details: ['KOT 47', '8:42 pm'],
      dishes: [],
    });
  });

  it('says REPRINT on a second copy, whatever kind it is', () => {
    expect(printedTicket(ticket({ again: true }), TZ).banners).toEqual(['REPRINT']);
    expect(printedTicket(ticket({ again: true, kind: 'cancelled' }), TZ).banners).toEqual([
      'CANCELLED',
      'REPRINT',
    ]);
  });

  it('shows the time in the restaurant’s timezone', () => {
    expect(printedTicket(ticket(), 'Asia/Dubai').details.at(-1)).toBe('7:12 pm');
  });

  it('keeps names and notes as typed in any script', () => {
    const hindi = ticket({
      table: 'बगीचा 2',
      note: 'बच्चे के लिए',
      lines: [line('पनीर टिक्का', { variant: 'आधा', note: 'कम तीखा' })],
    });
    expect(printedTicket(hindi, TZ)).toMatchObject({
      heading: 'बगीचा 2',
      dishes: [{ name: 'पनीर टिक्का (आधा)', extras: [{ mark: '>', text: 'कम तीखा' }] }],
      note: 'Note: बच्चे के लिए',
    });
  });

  it('strips what could steer a printer or turn a line around', () => {
    const typed = ticket({
      note: '\u001b@\u001dV\u0000 line one\r\nline\ttwo\u007f',
      lines: [
        line('Roti\u202E gnitseretni\u200B', {
          addons: ['\u0007Ghee\u009b'],
          note: '\u2028plain',
          // The joiner inside is part of the word.
          variant: 'क्\u200dष',
        }),
      ],
    });
    const { note, dishes } = printedTicket(typed, TZ);
    expect(note).toBe('Note: @ V line one line two');
    expect(dishes[0]).toEqual({
      quantity: '1 x',
      name: 'ROTI GNITSERETNI (क्\u200dष)',
      extras: [
        { mark: '+', text: 'Ghee' },
        { mark: '>', text: 'plain' },
      ],
    });
  });

  it('leaves out a note of nothing but blanks', () => {
    const blank = printedTicket(ticket({ note: ' \n ', lines: [line('Roti', { note: ' ' })] }), TZ);
    expect(blank.note).toBeNull();
    expect(blank.dishes[0]!.extras).toEqual([]);
  });

  it('has a test ticket that no cook takes for an order', () => {
    const test = testTicket('Tandoor', TZ, new Date('2027-01-02T15:12:00.000Z'));
    expect(test).toMatchObject({
      station: 'TANDOOR',
      banners: ['TEST'],
      details: ['KOT 0', 'Round 1', '8:42 pm'],
      note: 'Note: Test print. Nothing to cook.',
    });
    // It tries what printers stumble over: a name that wraps, and letters they don't have.
    expect(test.dishes.some((dish) => dish.name.length > 24)).toBe(true);
    expect(JSON.stringify(test.dishes)).toMatch(/\p{Script=Devanagari}/u);
  });
});

describe('wrapping', () => {
  it('breaks between words only', () => {
    expect(wrapText('PANEER BUTTER MASALA (Half)', 20)).toEqual(['PANEER BUTTER MASALA', '(Half)']);
    expect(wrapText('PANEER BUTTER MASALA (Half)', 12)).toEqual([
      'PANEER',
      'BUTTER',
      'MASALA',
      '(Half)',
    ]);
    expect(wrapText('ROTI', 12)).toEqual(['ROTI']);
    expect(wrapText('', 12)).toEqual([]);
  });

  it('splits only a word longer than a line, and loses nothing of it', () => {
    expect(wrapText('1 DONAUDAMPFSCHIFF', 8)).toEqual(['1', 'DONAUDAM', 'PFSCHIFF']);
    expect(wrapText('SUPERCALIFRAGILISTIC ROTI', 9)).toEqual(['SUPERCALI', 'FRAGILIST', 'IC ROTI']);
  });

  it('never tears a Hindi syllable apart', () => {
    const word = 'क्षत्रियों';
    const lines = wrapText(
      word,
      2,
      (text) => Array.from(new Intl.Segmenter().segment(text)).length,
    );
    expect(lines.join('')).toBe(word);
    for (const part of lines) expect(part).not.toMatch(/^\p{M}/u);
  });

  it('takes the largest size that fits, and the smallest when none does', () => {
    const sizes = [
      [4, 1],
      [3, 2],
      [2, Infinity],
    ] as const;
    const fit = (text: string, room: number) =>
      fitText(text, sizes, room, (part, size) => part.length * size);
    expect(fit('TABLE 12', 32)).toEqual({ size: 4, lines: ['TABLE 12'] });
    expect(fit('TERRACE 12', 24)).toEqual({ size: 3, lines: ['TERRACE', '12'] });
    // Two lines at size 3 would fit, but only by splitting the word.
    expect(fit('ROOFTOPTERRACE', 24)).toEqual({ size: 2, lines: ['ROOFTOPTERRA', 'CE'] });
  });
});
