// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TicketPaper } from '@/features/kitchen-tickets/components/ticket-paper';
import { escposTicket } from '@/features/kitchen-tickets/escpos';
import { printedTicket, testTicket } from '@/features/kitchen-tickets/paper';
import { systemPrint, systemPrintReady } from '@/features/kitchen-tickets/system-print';
import type { KitchenTicket } from '@/features/kitchen-tickets/ticket';

// Kitchen tickets printed by the browser (docs/DECISIONS.md P11-24).

const TZ = 'Asia/Kolkata';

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
  note: 'serve together',
  lines: [
    {
      quantity: 2,
      name: 'Paneer Tikka',
      variant: 'Half',
      addons: ['Mint chutney'],
      note: 'less spicy',
    },
    { quantity: 12, name: 'Tandoori Roti', variant: null, addons: [], note: null },
  ],
  again: false,
  claimable: true,
  createdAt: '2027-01-02T15:12:00.000Z',
  printedAt: null,
  ...more,
});

const KINDS: [string, KitchenTicket][] = [
  ['an order', ticket()],
  ['a cancelled one', ticket({ kind: 'cancelled', number: 49, forNumbers: [47], note: null })],
  [
    'a moved one',
    ticket({
      kind: 'moved',
      movedFrom: '5',
      forNumbers: [47, 48],
      roundNumber: null,
      note: null,
      lines: [],
    }),
  ],
  ['a second copy', ticket({ again: true, table: 'Terrace 12 window side' })],
];

describe('the ticket as HTML', () => {
  /** What is on paper from a Bluetooth printer, without commands, blanks and rules. */
  const fromBytes = (bytes: Uint8Array) =>
    Array.from(bytes)
      .reduce(
        ({ text, skip }, byte, at) => {
          if (skip > 0) return { text, skip: skip - 1 };
          // The commands a ticket uses have one byte after their name, but for ESC @.
          if (byte === 0x1b || byte === 0x1d) return { text, skip: bytes[at + 1] === 0x40 ? 1 : 2 };
          return { text: text + String.fromCharCode(byte), skip: 0 };
        },
        { text: '', skip: 0 },
      )
      .text.replace(/^-+$/gm, '')
      .replace(/\s+/g, '');

  it.each(KINDS)('says the same as the Bluetooth printer: %s', (_, kind) => {
    const printed = printedTicket(kind, TZ);
    for (const paper of ['80mm', '58mm'] as const) {
      const { container, unmount } = render(<TicketPaper ticket={printed} paper={paper} />);
      expect(container.textContent!.replace(/\s+/g, '')).toBe(
        fromBytes(escposTicket(printed, paper)),
      );
      unmount();
    }
  });

  it('has a space between what stands apart, for whoever reads it as text', () => {
    const { container } = render(
      <TicketPaper ticket={printedTicket(KINDS[2]![1], TZ)} paper="80mm" />,
    );
    expect(container.textContent).toContain('TABLE 5 to TABLE 12');
    expect(container.textContent).toContain('KOT 47 8:42 pm');
  });

  it('shows typed text as text', () => {
    const typed = ticket({ note: '<img src=x onerror=alert(1)>', table: '<b>7</b>' });
    const { container } = render(<TicketPaper ticket={printedTicket(typed, TZ)} paper="80mm" />);
    expect(container.querySelector('img, b')).toBeNull();
    expect(container).toHaveTextContent('Note: <img src=x onerror=alert(1)>');
  });

  it('is as wide as the paper prints, black on white, and makes the table very large', () => {
    const look = (table: string, paper: '80mm' | '58mm') => {
      const printed = printedTicket(ticket({ table }), TZ);
      const { container, unmount } = render(<TicketPaper ticket={printed} paper={paper} />);
      const { width, color, backgroundColor } = (container.firstElementChild as HTMLElement).style;
      const { fontSize } = screen.getByText(printed.heading).style;
      unmount();
      return [width, color, backgroundColor, fontSize];
    };
    const [black, white] = ['rgb(0, 0, 0)', 'rgb(255, 255, 255)'];
    expect(look('12', '80mm')).toEqual(['72mm', black, white, '15mm']);
    expect(look('12', '58mm')).toEqual(['48mm', black, white, '10mm']);
    expect(look('Terrace 12 window side', '80mm').at(-1)).toBe('10mm');
    expect(look('Terrace 12 window side', '58mm').at(-1)).toBe('8mm');
  });

  it('keeps the head together, so that a second page has the table on it too', () => {
    const { container } = render(<TicketPaper ticket={printedTicket(ticket(), TZ)} paper="80mm" />);
    const head = container.querySelector<HTMLElement>('[style*="table-header-group"]')!;
    expect(head).toHaveTextContent('TANDOOR');
    expect(head).toHaveTextContent('TABLE 12 KOT 47 Round 2 8:42 pm');
    expect(head.style.breakInside).toBe('avoid');
  });
});

describe('printing with the browser', () => {
  const onPage = () => document.querySelectorAll('[data-kitchen-ticket]');
  const test = testTicket('Tandoor', TZ);
  let readyState: DocumentReadyState;

  beforeEach(() => {
    vi.useFakeTimers();
    readyState = 'complete';
    vi.spyOn(document, 'readyState', 'get').mockImplementation(() => readyState);
    document.body.innerHTML = '<main>The page</main>';
  });
  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
  });

  /** A window.print() that blocks for a while, as Chrome's does, and says that it began. */
  const printer = (ms: number, seen = () => {}) =>
    vi.spyOn(window, 'print').mockImplementation(() => {
      window.dispatchEvent(new Event('beforeprint'));
      seen();
      vi.advanceTimersByTime(ms);
    });

  it('has the ticket on the page when it prints, and nowhere before or after', async () => {
    const seen = vi.fn(() => {
      expect(onPage()).toHaveLength(1);
      expect(onPage()[0]!.parentElement).toBe(document.body);
      expect(onPage()[0]).toHaveTextContent('TANDOOR TEST TABLE 12 KOT 0');
      const css = onPage()[0]!.querySelector('style')!.textContent!;
      expect(css).toContain('@page { margin: 0; }');
      expect(css).toContain('body > :not([data-kitchen-ticket]) { display: none !important; }');
    });
    const print = printer(250, seen);
    expect(onPage()).toHaveLength(0);
    await expect(systemPrint(test, '80mm')).resolves.toEqual({
      result: 'printed',
      tookMs: 250,
      asked: false,
    });
    expect(print).toHaveBeenCalledTimes(1);
    expect(seen).toHaveReturned();
    expect(document.body.innerHTML).toBe('<main>The page</main>');
  });

  it('never has two tickets on one paper, also when both print at once', async () => {
    const papers: (string | null)[][] = [];
    const print = printer(250, () =>
      papers.push(Array.from(onPage(), (host) => /KOT \d+/.exec(host.textContent!)![0])),
    );
    const both = [systemPrint(test, '80mm'), systemPrint(printedTicket(ticket(), TZ), '80mm')];
    await expect(Promise.all(both)).resolves.toMatchObject([
      { result: 'printed' },
      { result: 'printed' },
    ]);
    expect(papers).toEqual([['KOT 0'], ['KOT 47']]);
    expect(print).toHaveBeenCalledTimes(2);
    expect(onPage()).toHaveLength(0);
  });

  it('tells when the browser probably asked first', async () => {
    printer(10_001);
    await expect(systemPrint(test, '80mm')).resolves.toMatchObject({
      result: 'printed',
      asked: true,
    });
    // Chrome's first print by itself can be this slow.
    printer(5_300);
    await expect(systemPrint(test, '80mm')).resolves.toMatchObject({ asked: false });
  });

  it('cleans up when print() throws, and says that nothing was sent', async () => {
    vi.spyOn(window, 'print').mockImplementation(() => {
      throw new Error('not here');
    });
    const print = systemPrint(test, '80mm');
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(print).resolves.toMatchObject({ result: 'not_sent', asked: false });
    expect(onPage()).toHaveLength(0);
  });

  it('notices a print the browser dropped', async () => {
    vi.spyOn(window, 'print').mockImplementation(() => {});
    const print = systemPrint(test, '80mm');
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(print).resolves.toMatchObject({ result: 'not_sent' });
    expect(onPage()).toHaveLength(0);
  });

  it('leaves the ticket for a phone that draws it later, until the next one', async () => {
    vi.spyOn(window, 'print').mockImplementation(() => {
      setTimeout(() => window.dispatchEvent(new Event('beforeprint')), 400);
    });
    const first = systemPrint(test, '80mm');
    await vi.advanceTimersByTimeAsync(400);
    await expect(first).resolves.toMatchObject({ result: 'printed', asked: false });
    expect(onPage()).toHaveLength(1);

    const second = systemPrint(printedTicket(ticket(), TZ), '80mm');
    await vi.advanceTimersByTimeAsync(400);
    await second;
    expect(onPage()).toHaveLength(1);
    expect(onPage()[0]).toHaveTextContent('KOT 47');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(onPage()).toHaveLength(0);
  });

  it('waits until the page has loaded, as the browser would put the print off', async () => {
    const print = printer(250);
    readyState = 'interactive';
    const ticketOut = systemPrint(test, '80mm');
    const ready = systemPrintReady();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(print).not.toHaveBeenCalled();

    readyState = 'complete';
    window.dispatchEvent(new Event('load'));
    await vi.advanceTimersByTimeAsync(0);
    await expect(ready).resolves.toBe(true);
    await expect(ticketOut).resolves.toMatchObject({ result: 'printed' });
  });

  it('isn’t ready on a page that doesn’t finish loading', async () => {
    const print = printer(250);
    readyState = 'loading';
    const ready = systemPrintReady();
    const ticketOut = systemPrint(test, '80mm');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(ready).resolves.toBe(false);
    await expect(ticketOut).resolves.toMatchObject({ result: 'not_sent' });
    expect(print).not.toHaveBeenCalled();
    expect(onPage()).toHaveLength(0);
  });
});
