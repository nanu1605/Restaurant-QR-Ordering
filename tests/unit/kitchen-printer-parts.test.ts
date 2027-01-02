// @vitest-environment jsdom
import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  inAppWindow,
  isPrinterReady,
  possiblePrinters,
  printTicket,
  releasePrinter,
  shortcutLine,
} from '@/features/kitchen-tickets/printers';
import {
  fetchKitchenTickets,
  finishTicket,
  setTickets,
  takeTicket,
} from '@/features/kitchen-tickets/queue';
import { SignedOutError } from '@/features/kitchen-tickets/runner';
import { PRINTER_STRINGS } from '@/features/kitchen-tickets/strings';
import type { KitchenTicket } from '@/features/kitchen-tickets/ticket';
import {
  dishesInLine,
  noteArrivals,
  printerStatus,
  splitWaiting,
  stationNames,
  ticketTable,
} from '@/features/kitchen-tickets/view';
import { STAFF_STRINGS } from '@/features/orders/strings';

// The printer page's parts (docs/DECISIONS.md P11-24): what an answer of the server means, what this
// browser can print on, and what the page says.

const NOW = '2027-01-02T15:30:00.000Z';
const ago = (minutes: number) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();

const ticket = (id: string, more: Partial<KitchenTicket> = {}): KitchenTicket => ({
  id,
  number: 47,
  kind: 'order',
  status: 'waiting',
  stationId: 's1',
  station: 'Tandoor',
  table: '12',
  tokenNumber: null,
  roundNumber: 1,
  movedFrom: null,
  forNumbers: [],
  note: null,
  lines: [],
  again: false,
  claimable: true,
  createdAt: ago(1),
  printedAt: null,
  ...more,
});

describe('the server’s answers', () => {
  type Reply = { data: unknown; error: { code: string; message: string } | null; status: number };
  /** A client whose next call gets this reply; keeps what was asked. */
  const clientWith = (reply: Reply) => {
    const rpc = vi.fn<(name: string, args: object) => unknown>(() =>
      Object.assign(Promise.resolve(reply), { abortSignal: async () => reply }),
    );
    return { rpc, client: { rpc } as unknown as Parameters<typeof setTickets>[0] };
  };
  const refused = (status: number, message: string, code = 'P0001'): Reply => ({
    data: null,
    error: { code, message },
    status,
  });
  const { signal } = new AbortController();

  it('tells no login, no answer and a refusal apart', async () => {
    const ask = (reply: Reply) =>
      fetchKitchenTickets(clientWith(reply).client, null, signal).catch((error) => error);
    expect(await ask(refused(401, 'permission denied', '42501'))).toBeInstanceOf(SignedOutError);
    expect(await ask(refused(400, 'FORBIDDEN'))).toBeInstanceOf(SignedOutError);
    for (const status of [0, 429, 500, 502, 503]) {
      expect(await ask(refused(status, 'down', '')), String(status)).toBeInstanceOf(TypeError);
    }
    const no = await ask(refused(400, 'INVALID_INPUT'));
    expect(no).not.toBeInstanceOf(TypeError);
    expect(no).not.toBeInstanceOf(SignedOutError);
  });

  it('takes the next ticket for the chosen stations, or the one named', async () => {
    const { client, rpc } = clientWith({
      data: { enabled: true, ticket: null },
      error: null,
      status: 200,
    });
    await takeTicket(client, 'device-1', { stationIds: ['s1'] }, signal);
    await takeTicket(client, 'device-1', { stationIds: null }, signal);
    await takeTicket(client, 'device-1', { ticketId: 't1' }, signal);
    expect(rpc.mock.calls.map(([, args]) => args)).toEqual([
      { p_device: 'device-1', p_station_ids: ['s1'] },
      { p_device: 'device-1', p_station_ids: undefined },
      { p_device: 'device-1', p_ticket_id: 't1' },
    ]);
  });

  it('takes a refused report as answered, or nothing else would ever print', async () => {
    const finish = (reply: Reply) =>
      finishTicket(clientWith(reply).client, 'device-1', 't1', 'printed', signal);
    await expect(finish({ data: {}, error: null, status: 200 })).resolves.toBeUndefined();
    await expect(finish(refused(400, 'NOT_FOUND'))).resolves.toBeUndefined();
    await expect(finish(refused(0, 'Failed to fetch', ''))).rejects.toBeInstanceOf(TypeError);
    await expect(finish(refused(401, 'JWT expired', 'PGRST303'))).rejects.toBeInstanceOf(
      SignedOutError,
    );
  });

  it('says how many tickets a change reached', async () => {
    const { client, rpc } = clientWith({ data: 2, error: null, status: 200 });
    await expect(setTickets(client, ['t1', 't2'], 'skip')).resolves.toBe(2);
    expect(rpc).toHaveBeenCalledWith('staff_set_kitchen_tickets', {
      p_ticket_ids: ['t1', 't2'],
      p_action: 'skip',
    });
  });
});

describe('what the page shows', () => {
  it('keeps older tickets apart, and those a device took and never printed', () => {
    const { coming, older } = splitWaiting({
      now: NOW,
      waiting: [
        ticket('died', { status: 'printing', claimable: false, createdAt: ago(20) }),
        ticket('old', { claimable: false, createdAt: ago(16) }),
        ticket('printing', { status: 'printing', claimable: false, createdAt: ago(14) }),
        ticket('again', { claimable: true, createdAt: ago(90) }),
        ticket('new'),
      ],
    });
    expect(older.map(({ id }) => id)).toEqual(['died', 'old']);
    expect(coming.map(({ id }) => id)).toEqual(['printing', 'again', 'new']);
  });

  it('names a table, a token and a table change, in both languages', () => {
    const { en, hi } = STAFF_STRINGS;
    const takeaway = ticket('t', { table: 'Takeaway 23', tokenNumber: 23 });
    const moved = ticket('t', { kind: 'moved', movedFrom: '5', table: 'Terrace 2' });
    expect([ticket('t'), takeaway, moved].map((one) => ticketTable(one, en))).toEqual([
      'Table 12',
      'Takeaway 23',
      'Table 5 to Terrace 2',
    ]);
    expect([ticket('t'), takeaway, moved].map((one) => ticketTable(one, hi))).toEqual([
      'टेबल 12',
      'पार्सल 23',
      'टेबल 5 से Terrace 2',
    ]);
  });

  it('puts the dishes in one line', () => {
    const line = { variant: null, addons: [], note: null };
    const lines = [
      { ...line, quantity: 2, name: 'Paneer Tikka', variant: 'Half' },
      { ...line, quantity: 4, name: 'Tandoori Roti' },
    ];
    expect(dishesInLine(ticket('t', { lines }))).toBe('2 × Paneer Tikka (Half), 4 × Tandoori Roti');
    expect(dishesInLine(ticket('t'))).toBe('');
  });

  it('knows its stations, and when they are all gone', () => {
    const stations = [
      { id: 's1', name: 'Main kitchen' },
      { id: 's2', name: 'Tandoor' },
    ];
    expect(stationNames(null, stations)).toEqual(['Main kitchen', 'Tandoor']);
    expect(stationNames(['s2', 'gone'], stations)).toEqual(['Tandoor']);
    expect(stationNames(['gone'], stations)).toBeNull();
  });

  it('says one thing at a time: what a person has to do first', () => {
    const quiet = { asked: false };
    const status = (
      state: Parameters<typeof printerStatus>[0]['printing']['state'],
      more: Partial<Parameters<typeof printerStatus>[0]> = {},
    ) =>
      printerStatus({
        printing: { state, ...quiet },
        listError: null,
        offline: false,
        stationsGone: false,
        ...more,
      });
    const down = new TypeError('Failed to fetch');
    expect(status({ status: 'ready' })).toBe('ready');
    expect(status({ status: 'ready' }, { listError: down })).toBe('offline');
    expect(status({ status: 'ready' }, { offline: true })).toBe('offline');
    expect(status({ status: 'ready' }, { listError: new SignedOutError() })).toBe('signed-out');
    expect(status({ status: 'ready' }, { stationsGone: true })).toBe('stations-gone');
    expect(
      status({ status: 'ready' }, { printing: { state: { status: 'ready' }, asked: true } }),
    ).toBe('asked');
    // The printer can be put right without a network, and another window prints on.
    expect(status({ status: 'printer-problem' }, { offline: true })).toBe('printer-problem');
    expect(status({ status: 'elsewhere' }, { listError: down })).toBe('elsewhere');
    expect(status({ status: 'off' }, { stationsGone: true })).toBe('off');
    expect(
      status({ status: 'printing', ticket: ticket('t') }, { listError: new SignedOutError() }),
    ).toBe('printing');
  });

  it('lets each new ticket slide out once, in the list it first shows up in', () => {
    const lists = (waiting: string[], printed: string[]) => ({
      waiting: waiting.map((id) => ticket(id)),
      printed: printed.map((id) => ticket(id, { status: 'printed' })),
    });
    const opened = noteArrivals(null, lists(['a'], ['b']));
    expect([...opened.values()]).toEqual(['still', 'still']);

    const later = noteArrivals(opened, lists(['a', 'c'], ['d', 'b']));
    expect(Object.fromEntries(later)).toEqual({
      a: 'still',
      c: 'waiting',
      d: 'printed',
      b: 'still',
    });
    // Read again with nothing new, they keep their class: taking it off would stop the slide.
    expect(noteArrivals(later, lists(['a', 'c'], ['d', 'b']))).toEqual(later);
    // Printed now, and "Print again": neither slides a second time.
    const moved = noteArrivals(later, lists(['d'], ['c', 'a', 'b']));
    expect(new Set(moved.values())).toEqual(new Set(['still']));
    expect(noteArrivals(moved, lists([], ['d', 'c'])).get('d')).toBe('still');
  });
});

describe('what a browser can print on', () => {
  const browser = (platform: string | null, serial: boolean) => {
    Object.defineProperty(navigator, 'userAgentData', {
      configurable: true,
      value: platform === null ? undefined : { platform },
    });
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: serial ? { getPorts: async () => [], requestPort: vi.fn() } : undefined,
    });
  };
  afterEach(() => browser(null, false));

  it('offers only what prints without asking', () => {
    browser('Windows', true);
    expect(possiblePrinters()).toEqual(['system', 'serial']);
    browser('Windows', false);
    expect(possiblePrinters()).toEqual(['system']);
    browser('Android', true);
    expect(possiblePrinters()).toEqual(['serial']);
    browser(null, false);
    expect(possiblePrinters()).toEqual([]);
  });

  it('has no Bluetooth printer where the browser has none, and says so', async () => {
    browser('Windows', false);
    await expect(isPrinterReady('serial')).resolves.toBe(false);
    const printed = await printTicket(
      'serial',
      {
        station: 'TANDOOR',
        banners: [],
        from: null,
        heading: 'TABLE 5',
        about: null,
        details: [],
        dishes: [],
        note: null,
      },
      '80mm',
    );
    expect(printed).toEqual({ result: 'not_sent', asked: false });
    await expect(releasePrinter()).resolves.toBeUndefined();
  });

  it('gives the line for the Windows shortcut, and the one to choose another printer', () => {
    expect(shortcutLine('https://menumesh.in')).toBe(
      'cmd /c start "" chrome --kiosk-printing --user-data-dir="%LOCALAPPDATA%\\MenuMesh Printer" --app=https://menumesh.in/staff/printer',
    );
    expect(shortcutLine('https://menumesh.in', false)).toBe(
      'cmd /c start "" chrome --user-data-dir="%LOCALAPPDATA%\\MenuMesh Printer" --app=https://menumesh.in/staff/printer',
    );
    // What the box in Windows takes.
    expect(shortcutLine('https://staging.menumesh.in').length).toBeLessThan(250);
  });

  it('knows the shortcut’s window by its missing address bar', () => {
    const media = vi.fn((query: string) => ({ matches: query === '(display-mode: standalone)' }));
    vi.stubGlobal('matchMedia', media);
    expect(inAppWindow()).toBe(true);
    media.mockReturnValue({ matches: false });
    expect(inAppWindow()).toBe(false);
    vi.unstubAllGlobals();
  });
});

describe('the printer page’s words', () => {
  const { en, hi } = PRINTER_STRINGS;
  const leaves = (value: unknown, path = ''): [string, string][] =>
    typeof value === 'string'
      ? [[path, value]]
      : value && typeof value === 'object'
        ? Object.entries(value).flatMap(([key, child]) => leaves(child, `${path}.${key}`))
        : [];

  it('are in Devanagari in Hindi, with nuktas as separate marks', () => {
    expect(leaves(hi).map(([path]) => path)).toEqual(leaves(en).map(([path]) => path));
    for (const [path, text] of leaves(hi)) expect(text, path).toMatch(/[\u0900-\u097F]/);
    const source = readFileSync('src/features/kitchen-tickets/strings.ts', 'utf8');
    expect(source).not.toMatch(/[\u0958-\u095F]/);
  });

  it('call the shortcut what its window’s steps call it, in both languages', () => {
    for (const { setup } of [en, hi]) {
      expect(setup.shortcut.name).toContain('Kitchen printer');
      expect(setup.twoPrinters.close).toContain('Kitchen printer');
    }
    expect(en.lists.cleared(1)).toBe('1 ticket cleared');
    expect(hi.lists.cleared(2)).toBe('2 टिकट हटाए गए');
    expect(hi.setup.step(2, 4)).toBe('स्टेप 2 / 4');
  });
});
