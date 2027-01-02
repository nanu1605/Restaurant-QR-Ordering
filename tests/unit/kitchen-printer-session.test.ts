import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrinterConfig } from '@/features/kitchen-tickets/printer-config';
import {
  isPrinterReady,
  printTicket,
  releasePrinter,
  whenPrinterIsLost,
} from '@/features/kitchen-tickets/printers';
import { finishTicket, takeTicket } from '@/features/kitchen-tickets/queue';
import {
  NO_SESSION,
  type PrinterSession,
  printerSession,
} from '@/features/kitchen-tickets/session';
import type { KitchenTicket } from '@/features/kitchen-tickets/ticket';

// Printing in one tab (docs/DECISIONS.md P11-24): it goes on while the page is open, and leaving the
// page and coming straight back never leaves two at it.

vi.mock('@/lib/supabase/browser', () => ({ createClient: () => ({}) }));
vi.mock('@/features/kitchen-tickets/queue', () => ({ takeTicket: vi.fn(), finishTicket: vi.fn() }));
vi.mock('@/features/kitchen-tickets/printers', () => ({
  isPrinterReady: vi.fn(),
  printTicket: vi.fn(),
  releasePrinter: vi.fn(),
  whenPrinterIsLost: vi.fn(),
}));

const CONFIG: PrinterConfig = {
  deviceId: 'device-0001',
  method: 'serial',
  paper: '58mm',
  stationIds: ['s1'],
  running: true,
};

const ticket = (id: string, table: string): KitchenTicket => ({
  id,
  number: 47,
  kind: 'order',
  status: 'printing',
  stationId: 's1',
  station: 'Tandoor',
  table,
  tokenNumber: null,
  roundNumber: 1,
  movedFrom: null,
  forNumbers: [],
  note: null,
  lines: [],
  again: false,
  claimable: false,
  createdAt: new Date().toISOString(),
  printedAt: null,
});

/** The tickets that wait, and everything that happened, in order. */
let waiting: KitchenTicket[];
let calls: string[];
const open: (() => void)[] = [];

/** A page that shows the session, until it is left. */
function look(session: PrinterSession, onChange = () => {}) {
  const leave = session.subscribe(onChange);
  open.push(leave);
  return leave;
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(async () => {
  for (const leave of open.splice(0)) leave();
  await settled();
  waiting = [];
  calls = [];
  vi.mocked(takeTicket).mockImplementation(async () => {
    calls.push('take');
    return { enabled: true, ticket: waiting.shift() ?? null };
  });
  vi.mocked(finishTicket).mockImplementation(async (_client, _device, id, result) => {
    calls.push(`finish ${id} ${result}`);
  });
  vi.mocked(isPrinterReady).mockResolvedValue(true);
  vi.mocked(printTicket).mockImplementation(async (_method, { heading }) => {
    calls.push(`print ${heading}`);
    return { result: 'printed', asked: false };
  });
  vi.mocked(releasePrinter).mockImplementation(async () => {
    calls.push('release');
  });
});

describe('a printing session', () => {
  it('starts when the page shows it, and stops when it is left', async () => {
    waiting = [ticket('t1', '5')];
    const session = printerSession(CONFIG, 'Asia/Kolkata');
    expect(session.get().state.status).toBe('checking');
    await settled();
    expect(calls).toEqual([]);

    const seen: string[] = [];
    const leave = look(session, () => seen.push(session.get().state.status));
    await vi.waitFor(() => expect(session.get().state.status).toBe('ready'));
    expect(calls).toEqual(['take', 'print TABLE 5', 'finish t1 printed', 'take']);
    expect(seen).toContain('printing');
    // With this device's printer, paper, stations and name.
    expect(vi.mocked(printTicket).mock.lastCall).toEqual([
      'serial',
      expect.objectContaining({ station: 'TANDOOR' }),
      '58mm',
    ]);
    expect(vi.mocked(takeTicket).mock.lastCall!.slice(1, 3)).toEqual([
      'device-0001',
      { stationIds: ['s1'] },
    ]);

    waiting = [ticket('t2', '6')];
    session.wake();
    await vi.waitFor(() => expect(calls).toContain('finish t2 printed'));
    leave();
    await vi.waitFor(() => expect(calls.at(-1)).toBe('release'));

    const before = calls.length;
    waiting = [ticket('t3', '7')];
    session.wake();
    session.tryNow();
    await settled();
    expect(calls).toHaveLength(before);
  });

  it('coming straight back waits for the ticket in hand, so two never print at once', async () => {
    const paper = Promise.withResolvers<{ result: 'printed'; asked: boolean }>();
    vi.mocked(printTicket).mockImplementationOnce(async (_method, { heading }) => {
      calls.push(`print ${heading}`);
      return paper.promise;
    });
    waiting = [ticket('t1', '5')];
    const leave = look(printerSession(CONFIG, 'Asia/Kolkata'));
    await vi.waitFor(() => expect(calls).toEqual(['take', 'print TABLE 5']));

    leave();
    const again = printerSession(CONFIG, 'Asia/Kolkata');
    look(again);
    await settled();
    expect(calls).toEqual(['take', 'print TABLE 5']);

    paper.resolve({ result: 'printed', asked: false });
    await vi.waitFor(() => expect(again.get().state.status).toBe('ready'));
    // Reported, the printer let go, and only then the next one's first look.
    expect(calls).toEqual(['take', 'print TABLE 5', 'finish t1 printed', 'release', 'take']);
  });

  it('is started and stopped in one breath, as React does in development, without a trace', async () => {
    const session = printerSession(CONFIG, 'Asia/Kolkata');
    look(session)();
    look(session)();
    look(session);
    await vi.waitFor(() => expect(session.get().state.status).toBe('ready'));
    expect(calls.filter((call) => call === 'take')).toHaveLength(1);
  });

  it('looks for the printer as soon as it goes away', async () => {
    const session = printerSession(CONFIG, 'Asia/Kolkata');
    look(session);
    await vi.waitFor(() => expect(session.get().state.status).toBe('ready'));
    vi.mocked(isPrinterReady).mockResolvedValue(false);
    vi.mocked(whenPrinterIsLost).mock.lastCall![0]();
    await vi.waitFor(() => expect(session.get().state.status).toBe('printer-problem'));
    vi.mocked(isPrinterReady).mockResolvedValue(true);
    session.tryNow();
    await vi.waitFor(() => expect(session.get().state.status).toBe('ready'));
  });

  it('notices that Chrome asked first, and prints a sample when told to', async () => {
    const session = printerSession(CONFIG, 'Asia/Kolkata');
    vi.mocked(printTicket).mockResolvedValueOnce({ result: 'printed', asked: true });
    await expect(session.test('Tandoor')).resolves.toBe('printed');
    expect(session.get().asked).toBe(true);
    await session.test('Tandoor');
    expect(session.get().asked).toBe(false);
    expect(vi.mocked(printTicket).mock.lastCall![1].banners).toEqual(['TEST']);
  });

  it('does nothing in place of one', async () => {
    look(NO_SESSION);
    NO_SESSION.wake();
    await expect(NO_SESSION.test('x')).resolves.toBe('not_sent');
    await settled();
    expect(calls).toEqual([]);
  });
});
