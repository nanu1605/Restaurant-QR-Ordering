// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrinterScreen } from '@/features/kitchen-tickets/components/printer-screen';
import {
  readPrinterConfig,
  savePrinterSetup,
  type PrinterSetup,
} from '@/features/kitchen-tickets/printer-config';
import { printTicket } from '@/features/kitchen-tickets/printers';
import {
  fetchKitchenTickets,
  finishTicket,
  setTickets,
  takeTicket,
} from '@/features/kitchen-tickets/queue';
import { SignedOutError } from '@/features/kitchen-tickets/runner';
import type { KitchenTicket, KitchenTicketState } from '@/features/kitchen-tickets/ticket';
import { checkVersion } from '@/features/new-version/actions';
import { VERSION_CHECK_MS } from '@/features/new-version/use-version-check';
import { StaffLangProvider } from '@/features/orders/staff-lang';

// The page on the device beside the printer (docs/DECISIONS.md P11-24): it is set up once, step by
// step, and then prints by itself for days, and says what to do when it can't.

const live = vi.hoisted(() => ({ offline: false, onTicket: null as null | (() => void) }));
vi.mock('@/features/live/live-provider', () => ({
  useLive: () => ({ restaurantId: 'r1', memberId: 'm1', connection: 'live' }),
  useOffline: () => live.offline,
}));
vi.mock('@/lib/supabase/browser', () => {
  const channel = {
    on: (_type: string, _filter: object, callback: () => void) => {
      live.onTicket = callback;
      return channel;
    },
    subscribe: () => channel,
  };
  const client = {
    realtime: { setAuth: async () => {} },
    channel: () => channel,
    removeChannel: () => {
      live.onTicket = null;
    },
  };
  return { createClient: () => client };
});
vi.mock('@/features/kitchen-tickets/queue', () => ({
  fetchKitchenTickets: vi.fn(),
  finishTicket: vi.fn(),
  setTickets: vi.fn(),
  takeTicket: vi.fn(),
}));
vi.mock('@/features/kitchen-tickets/printers', async (original) => ({
  ...(await original<typeof import('@/features/kitchen-tickets/printers')>()),
  isPrinterReady: vi.fn(async () => printer.on),
  printTicket: vi.fn(),
}));
vi.mock('@/features/new-version/actions', () => ({ checkVersion: vi.fn() }));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const printer = { on: true };
const NOW = '2027-01-02T15:30:00.000Z';
const ago = (minutes: number) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const [MAIN, TANDOOR] = [
  { id: 's1', name: 'Main kitchen' },
  { id: 's2', name: 'Tandoor' },
];

const ticket = (number: number, more: Partial<KitchenTicket> = {}): KitchenTicket => ({
  id: `t${number}`,
  number,
  kind: 'order',
  status: 'waiting',
  stationId: 's1',
  station: 'Main kitchen',
  table: '5',
  tokenNumber: null,
  roundNumber: 1,
  movedFrom: null,
  forNumbers: [],
  note: null,
  lines: [{ quantity: 2, name: 'Paneer Tikka', variant: 'Half', addons: [], note: null }],
  again: false,
  claimable: true,
  createdAt: ago(2),
  printedAt: null,
  ...more,
});

/** What the server has now; a printed ticket moves to the other list. */
let server: Omit<KitchenTicketState, 'now' | 'fetchedAt'>;
let queryClient: QueryClient;

const setUp = (more: Partial<PrinterSetup> = {}) =>
  savePrinterSetup({ method: 'system', paper: '80mm', stationIds: null, running: true, ...more });

function open({ lang = 'en' as 'en' | 'hi', canSetUp = false } = {}) {
  return render(
    <QueryClientProvider client={queryClient}>
      <StaffLangProvider lang={lang}>
        <PrinterScreen timezone="Asia/Kolkata" appUrl="https://menumesh.in" canSetUp={canSetUp} />
      </StaffLangProvider>
    </QueryClientProvider>,
  );
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const heading = (name: string | RegExp) => screen.findByRole('heading', { name });
/** The large words on the card. */
const status = async (title: string) => {
  const card = screen.getByRole('region', { name: /printer|प्रिंटर/i });
  await waitFor(() => expect(within(card).getByRole('status')).toHaveTextContent(title));
  return card;
};
const list = (name: RegExp) => screen.getByRole('region', { name });
/** A ticket's row, in whichever list it is. */
const row = (number: number) =>
  waitFor(() => {
    const found = document.querySelector<HTMLElement>(`[data-ticket="${number}"]`);
    expect(found).not.toBeNull();
    return found!;
  });
/** Spoken words after a button's own, which jsdom joins on without their space. */
const again = (number: number) => new RegExp(`^Print again ?KOT ${number}$`);

beforeEach(() => {
  live.offline = false;
  printer.on = true;
  server = {
    enabled: true,
    timezone: 'Asia/Kolkata',
    paperWidth: '58mm',
    stations: [MAIN],
    waiting: [],
    printed: [],
  };
  queryClient = new QueryClient();
  vi.mocked(fetchKitchenTickets)
    .mockReset()
    .mockImplementation(async () => ({ ...server, now: NOW, fetchedAt: Date.now() }));
  vi.mocked(takeTicket)
    .mockReset()
    .mockImplementation(async () => {
      const next = server.waiting.find((one) => one.claimable) ?? null;
      if (next) next.status = 'printing';
      return { enabled: server.enabled, ticket: next };
    });
  vi.mocked(finishTicket)
    .mockReset()
    .mockImplementation(async (_client, _device, id, result) => {
      const done = server.waiting.find((one) => one.id === id)!;
      if (result !== 'printed') return;
      server.waiting = server.waiting.filter((one) => one !== done);
      server.printed = [{ ...done, status: 'printed', printedAt: NOW }, ...server.printed];
      // The change comes back as an event, as every change does.
      setTimeout(() => act(() => live.onTicket?.()));
    });
  vi.mocked(setTickets).mockReset().mockResolvedValue(1);
  vi.mocked(printTicket).mockReset().mockResolvedValue({ result: 'printed', asked: false });
  vi.mocked(checkVersion).mockReset().mockResolvedValue(undefined);
  vi.mocked(toast).mockClear();
  Object.defineProperty(navigator, 'userAgentData', {
    configurable: true,
    value: { platform: 'Windows' },
  });
  Object.defineProperty(navigator, 'serial', { configurable: true, value: undefined });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
});
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('setting it up', () => {
  it('asks one thing at a time, tests the printer, and then starts', async () => {
    server.stations = [MAIN, TANDOOR];
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: { getPorts: async () => [], requestPort: vi.fn() },
    });
    open();
    await heading('Which stations print here?');
    expect(screen.getByText('Step 1 of 4')).toBeInTheDocument();
    expect(screen.getByText(/Use one device for each station\.$/)).toBeInTheDocument();
    for (const box of screen.getAllByRole('checkbox')) expect(box).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Main kitchen' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tandoor' }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.getByText('Tick at least one station.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tandoor' }));
    press('Next');

    expect(await heading('How is the printer connected?')).toHaveFocus();
    press(/^Printer installed on this computer/);
    await heading('Make a shortcut on this computer');
    expect(
      screen.getByText(
        'cmd /c start "" chrome --kiosk-printing --user-data-dir="%LOCALAPPDATA%\\MenuMesh Printer" --app=https://menumesh.in/staff/printer',
      ),
    ).toBeInTheDocument();
    press('Carry on in this window');

    await heading('Print a test ticket');
    expect(screen.queryByRole('button', { name: 'Start' })).not.toBeInTheDocument();
    // The restaurant's own paper first.
    expect(screen.getByRole('radio', { name: '58 mm (narrow)' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: '80 mm (wide)' }));
    press('Print a test ticket');
    expect(await screen.findByText('Did it print by itself?')).toHaveFocus();
    expect(vi.mocked(printTicket).mock.lastCall).toEqual([
      'system',
      expect.objectContaining({ station: 'TANDOOR', banners: ['TEST'] }),
      '80mm',
    ]);
    press('No');
    expect(screen.getByText('Then check this')).toHaveFocus();
    press('Show the shortcut steps');
    await heading('Make a shortcut on this computer');
    press('Carry on in this window');
    press('Print a test ticket');
    await screen.findByText('Did it print by itself?');
    press('Yes');
    press('Start');

    await status('Ready');
    expect(readPrinterConfig()).toMatchObject({
      method: 'system',
      paper: '80mm',
      stationIds: ['s2'],
      running: true,
    });
    expect(screen.getByText('Tandoor')).toBeInTheDocument();
  });

  it('asks less where there is less to choose: one station, in the shortcut’s own window', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    open();
    await heading('Print a test ticket');
    expect(screen.queryByText(/^Step/)).not.toBeInTheDocument();
    press('Print a test ticket');
    await screen.findByText('Did it print by itself?');
    press('Yes');
    press('Start');
    await status('Ready');
    // All stations, also those that come later.
    expect(readPrinterConfig()!.stationIds).toBeNull();
  });

  it('chooses a Bluetooth printer where that is all there is, and says what else would do', async () => {
    Object.defineProperty(navigator, 'userAgentData', {
      configurable: true,
      value: { platform: 'Android' },
    });
    const port = { close: async () => {}, forget: async () => {} };
    const requestPort = vi.fn().mockRejectedValueOnce(new DOMException('closed', 'NotFoundError'));
    requestPort.mockResolvedValue(port);
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: { getPorts: async () => [], requestPort },
    });
    open();
    await heading('Choose the Bluetooth printer');
    expect(screen.getByText(/open this page in Chrome on a Windows PC/)).toBeInTheDocument();
    press('Choose printer');
    expect(await screen.findByText(/^No printer was chosen/)).toBeInTheDocument();
    press('Choose printer');
    await heading('Print a test ticket');
    vi.mocked(printTicket).mockResolvedValueOnce({ result: 'not_sent', asked: false });
    press('Print a test ticket');
    expect(await screen.findByText('It didn’t print')).toBeInTheDocument();
    expect(screen.getByText(/is near this device/)).toBeInTheDocument();
    press('Choose another printer');
    expect(await screen.findByText('A printer is chosen.')).toBeInTheDocument();
  });

  it('says so where nothing can print', async () => {
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });
    open();
    expect(await screen.findByText('This browser can’t print tickets')).toBeInTheDocument();
  });

  it('stops while it is changed, and goes on as before when nothing is', async () => {
    const before = setUp();
    open();
    await status('Ready');
    press('Change');
    await heading('Make a shortcut on this computer');
    expect(screen.getByText('Nothing prints here while you change this.')).toBeInTheDocument();
    server.waiting = [ticket(48)];
    act(() => live.onTicket!());
    press('Carry on in this window');
    expect(screen.getByRole('button', { name: 'Start without a test' })).toBeInTheDocument();
    expect(printTicket).not.toHaveBeenCalled();
    press('Cancel');
    await waitFor(() => expect(printTicket).toHaveBeenCalledTimes(1));
    expect(readPrinterConfig()).toEqual(before);
  });
});

describe('printing by itself', () => {
  it('starts without a tap, prints what comes, and shows it', async () => {
    setUp();
    server.waiting = [ticket(47)];
    open();
    await status('Ready');
    expect(vi.mocked(printTicket).mock.lastCall![1]).toMatchObject({ heading: 'TABLE 5' });
    await waitFor(() => expect(list(/^Last printed/)).toHaveTextContent('Table 5 KOT 47'));
    expect(list(/^Last printed/)).toHaveTextContent('2 × Paneer Tikka (Half)');
    expect(list(/^Last printed/)).toHaveTextContent('9:00 pm');
    expect(list(/^Waiting/)).toHaveTextContent('No tickets waiting');

    // Any change to a ticket wakes it, and the lists follow. The new one slides out, once.
    server.waiting = [ticket(48, { table: 'Takeaway 23', tokenNumber: 23 })];
    act(() => live.onTicket!());
    await waitFor(() => expect(printTicket).toHaveBeenCalledTimes(2));
    expect(await row(48)).toHaveTextContent('Takeaway 23 KOT 48');
    expect(await row(48)).toHaveClass('ticket-slide-out');
    await waitFor(() =>
      expect(list(/^Last printed/)).toContainElement(screen.getByText('Takeaway 23')),
    );
  });

  it('names the ticket that is printing', async () => {
    setUp();
    const paper = Promise.withResolvers<{ result: 'printed'; asked: boolean }>();
    vi.mocked(printTicket).mockReturnValueOnce(paper.promise);
    server.waiting = [ticket(47, { kind: 'cancelled', again: true })];
    open();
    await status('Printing KOT 47');
    expect(list(/^Waiting/)).toHaveTextContent('printing');
    expect(list(/^Waiting/)).toHaveTextContent('Cancelled');
    expect(list(/^Waiting/)).toHaveTextContent('reprint');
    paper.resolve({ result: 'printed', asked: false });
    await status('Ready');
  });

  it('says what to do about the printer, and tries again when asked', async () => {
    setUp({ method: 'serial' });
    printer.on = false;
    open();
    const card = await status('Printer problem');
    expect(card).toHaveTextContent('Tickets are safe');
    expect(takeTicket).not.toHaveBeenCalled();
    printer.on = true;
    press('Try now');
    await status('Ready');
  });

  it('says it is offline, and goes on by itself when the network is back', async () => {
    setUp();
    open();
    await status('Ready');
    vi.mocked(fetchKitchenTickets).mockRejectedValue(new TypeError('Failed to fetch'));
    await act(() => queryClient.refetchQueries());
    await status('Offline');
    vi.mocked(fetchKitchenTickets).mockImplementation(async () => ({
      ...server,
      now: NOW,
      fetchedAt: Date.now(),
    }));
    await act(() => queryClient.refetchQueries());
    await status('Ready');
  }, 15_000);

  it('asks for the login again, back to this page', async () => {
    setUp();
    vi.mocked(fetchKitchenTickets).mockRejectedValue(new SignedOutError());
    vi.mocked(takeTicket).mockRejectedValue(new SignedOutError());
    open();
    await status('Logged out');
    expect(screen.getByRole('link', { name: 'Log in' })).toHaveAttribute(
      'href',
      '/login?next=/staff/printer',
    );
    expect(screen.queryByRole('button', { name: 'Test ticket' })).not.toBeInTheDocument();
  });

  it('shows how to make the shortcut once Chrome asked before it printed', async () => {
    setUp();
    vi.mocked(printTicket).mockResolvedValue({ result: 'printed', asked: true });
    server.waiting = [ticket(47)];
    open();
    await status('Chrome asks before it prints');
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    press('Show me how');
    // Also in a window that has no address bar.
    await heading('Make a shortcut on this computer');
  });

  it('says so when its stations are gone', async () => {
    setUp({ stationIds: ['removed'] });
    open();
    await status('Choose the stations again');
  });

  it('stops and starts with one button, which keeps the focus', async () => {
    setUp();
    open();
    await status('Ready');
    const button = screen.getByRole('button', { name: 'Stop' });
    button.focus();
    fireEvent.click(button);
    await status('Stopped');
    expect(screen.getByRole('button', { name: 'Start' })).toHaveFocus();
    server.waiting = [ticket(47)];
    act(() => live.onTicket!());
    await waitFor(() => expect(list(/^Waiting/)).toHaveTextContent('KOT 47'));
    expect(printTicket).not.toHaveBeenCalled();
    press('Start');
    await waitFor(() => expect(printTicket).toHaveBeenCalledTimes(1));
  });

  it('prints a sample on demand', async () => {
    setUp();
    open();
    await status('Ready');
    press('Test ticket');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Test ticket printed'));
    vi.mocked(printTicket).mockResolvedValueOnce({ result: 'not_sent', asked: false });
    press('Test ticket');
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
  });
});

describe('the lists', () => {
  it('prints a ticket again, or says why it doesn’t', async () => {
    setUp();
    server.printed = [ticket(47, { status: 'printed', printedAt: ago(5) })];
    open();
    await row(47);
    press(again(47));
    await waitFor(() =>
      expect(setTickets).toHaveBeenCalledWith(expect.anything(), ['t47'], 'print'),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: again(47) })).toBeEnabled());
    expect(toast).not.toHaveBeenCalled();
    vi.mocked(setTickets).mockResolvedValue(0);
    press(again(47));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        'Nothing on this ticket is wanted any more, so it doesn’t print again.',
      ),
    );
  });

  it('leaves older tickets to a person: print them all, or clear them, which can be undone', async () => {
    setUp();
    server.waiting = [
      ticket(40, { claimable: false, createdAt: ago(40) }),
      ticket(41, { claimable: false, createdAt: ago(30), table: '6' }),
    ];
    open();
    const older = await screen.findByRole('region', { name: /^Older tickets/ });
    expect(older).toHaveTextContent('Table 5 KOT 40');
    expect(older).toHaveTextContent('40 min');
    expect(printTicket).not.toHaveBeenCalled();

    vi.mocked(setTickets).mockImplementation(async (_client, ids, action) => {
      if (action === 'skip') server.waiting = [];
      return ids.length;
    });
    press('Clear');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('2 tickets cleared', expect.anything()));
    expect(older).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /^Waiting/ })).toHaveFocus();
    const [, options] = vi.mocked(toast).mock.lastCall!;
    const undo = options!.action as { label: string; onClick: () => void };
    expect(undo.label).toBe('Print after all');
    await act(async () => undo.onClick());
    expect(setTickets).toHaveBeenLastCalledWith(expect.anything(), ['t40', 't41'], 'print');
  });

  it('keeps going when a change finds no server', async () => {
    setUp();
    server.printed = [ticket(47, { status: 'printed', printedAt: ago(5) })];
    vi.mocked(setTickets).mockRejectedValue(new TypeError('Failed to fetch'));
    open();
    await row(47);
    press(again(47));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Couldn’t reach the server. Check the connection and try again.',
      ),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: again(47) })).toBeEnabled());
  });
});

describe('a page nobody taps', () => {
  it('asks for a newer build every 15 minutes, but not while it prints', async () => {
    setUp();
    const interval = vi.spyOn(globalThis, 'setInterval');
    open();
    await status('Ready');
    const tick = interval.mock.calls.find(([, ms]) => ms === VERSION_CHECK_MS)![0] as () => void;
    tick();
    expect(checkVersion).toHaveBeenCalledTimes(1);

    const paper = Promise.withResolvers<{ result: 'printed'; asked: boolean }>();
    vi.mocked(printTicket).mockReturnValueOnce(paper.promise);
    server.waiting = [ticket(47)];
    act(() => live.onTicket!());
    await status('Printing KOT 47');
    tick();
    expect(checkVersion).toHaveBeenCalledTimes(1);
    paper.resolve({ result: 'printed', asked: false });
    await status('Ready');
    // An older build's action fails; the new-version notice deals with that.
    vi.mocked(checkVersion).mockRejectedValue(new Error('UnrecognizedActionError'));
    tick();
    expect(checkVersion).toHaveBeenCalledTimes(2);
  });

  it('says tickets are off, and where an owner turns them on', async () => {
    server.enabled = false;
    setUp();
    const { unmount } = open();
    expect(await screen.findByText(/^An owner or manager turns them on/)).toBeInTheDocument();
    expect(screen.getByText('Kitchen tickets are off')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    unmount();
    open({ canSetUp: true });
    expect(await screen.findByRole('link', { name: 'Open settings' })).toHaveAttribute(
      'href',
      '/admin/settings?tab=kitchen',
    );
  });

  it('speaks Hindi to a Hindi login', async () => {
    setUp({ method: 'serial' });
    printer.on = false;
    server.waiting = [ticket(47, { claimable: false, createdAt: ago(20) })];
    open({ lang: 'hi' });
    await status('प्रिंटर में दिक्कत');
    expect(await screen.findByText('टेबल 5')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'अभी कोशिश करें' })).toBeInTheDocument();
  });
});
