// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BoardNotices } from '@/app/staff/_components/board-notices';
import { StaffNav } from '@/app/staff/_components/staff-nav';
import { TicketWarning } from '@/features/kitchen-tickets/components/ticket-warning';
import {
  fetchPaperWidth,
  finishTicket,
  setTickets,
  takeTicket,
} from '@/features/kitchen-tickets/queue';
import { systemPrint } from '@/features/kitchen-tickets/system-print';
import type { KitchenTicket } from '@/features/kitchen-tickets/ticket';
import { playChime } from '@/features/live/sound';
import { type Board, fetchBoard } from '@/features/orders/board';
import { StaffLangProvider } from '@/features/orders/staff-lang';

// Kitchen tickets that should be on paper by now (docs/DECISIONS.md P11-24), above the board: how many,
// the one waiting longest, and a way to deal with each.

const page = vi.hoisted(() => ({ path: '/staff', offline: false }));
vi.mock('next/navigation', () => ({ usePathname: () => page.path }));
vi.mock('@/features/live/live-provider', () => ({
  useLive: () => ({ restaurantId: 'r1', memberId: 'm1', connection: 'live' }),
  useOffline: () => page.offline,
}));
vi.mock('@/features/live/sound', () => ({ playChime: vi.fn() }));
vi.mock('@/lib/supabase/browser', () => ({ createClient: () => ({}) }));
vi.mock('@/features/orders/actions', () => ({ markOrderServed: vi.fn(), setItemsStatus: vi.fn() }));
vi.mock('@/features/orders/board', async (original) => ({
  ...(await original<typeof import('@/features/orders/board')>()),
  fetchBoard: vi.fn(),
}));
vi.mock('@/features/kitchen-tickets/queue', () => ({
  fetchPaperWidth: vi.fn(),
  finishTicket: vi.fn(),
  setTickets: vi.fn(),
  takeTicket: vi.fn(),
}));
vi.mock('@/features/kitchen-tickets/system-print', () => ({ systemPrint: vi.fn() }));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const NOW = '2027-01-02T15:30:00.000Z';
const ticket = (
  number: number,
  minutes: number,
  more: Partial<KitchenTicket> = {},
): KitchenTicket => ({
  id: `t${number}`,
  number,
  kind: 'order',
  status: 'waiting',
  stationId: 's2',
  station: 'Tandoor',
  table: '5',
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
  ],
  again: false,
  claimable: true,
  // Half a minute more: the screen's clock only ticks twice a minute.
  createdAt: new Date(Date.parse(NOW) - (minutes + 0.5) * 60_000).toISOString(),
  printedAt: null,
  ...more,
});

let tickets: KitchenTicket[] | null;
let queryClient: QueryClient;
const board = (): Board => ({
  now: NOW,
  fetchedAt: Date.now(),
  timezone: 'Asia/Kolkata',
  role: 'waiter',
  myWaiterId: null,
  canOrder: true,
  settings: {
    requireFirstOrderApproval: true,
    maxTablesPerWaiter: 1,
    staffCanRemoveServedItems: false,
  },
  tables: [],
  takeaway: [],
  waiters: [],
  kitchenTickets: tickets,
});

function open(screenOf = <TicketWarning />, lang: 'en' | 'hi' = 'en') {
  return render(
    <QueryClientProvider client={queryClient}>
      <StaffLangProvider lang={lang}>{screenOf}</StaffLangProvider>
    </QueryClientProvider>,
  );
}
const refetch = () => act(() => queryClient.invalidateQueries({ queryKey: ['board'] }));
const warning = () => screen.findByRole('region', { name: 'Tickets not printed' });
/** With its spoken end, which jsdom joins on without the space. */
const button = (name: string, number: number) =>
  screen.findByRole('button', { name: new RegExp(`^${name} ?KOT ${number}$`) });

beforeEach(() => {
  page.path = '/staff';
  page.offline = false;
  tickets = [ticket(47, 4), ticket(48, 2, { table: 'Takeaway 23', tokenNumber: 23 })];
  queryClient = new QueryClient();
  vi.mocked(fetchBoard)
    .mockReset()
    .mockImplementation(async () => board());
  vi.mocked(setTickets)
    .mockReset()
    .mockImplementation(async (_client, ids) => {
      tickets = tickets!.filter(({ id }) => !ids.includes(id));
      return ids.length;
    });
  vi.mocked(takeTicket)
    .mockReset()
    .mockImplementation(async () => ({ enabled: true, ticket: tickets![0]! }));
  vi.mocked(finishTicket)
    .mockReset()
    .mockImplementation(async (_client, _device, id) => {
      tickets = tickets!.filter((one) => one.id !== id);
    });
  vi.mocked(fetchPaperWidth).mockReset().mockResolvedValue('58mm');
  vi.mocked(systemPrint)
    .mockReset()
    .mockResolvedValue({ result: 'printed', tookMs: 900, asked: false });
  vi.mocked(playChime).mockClear();
  vi.mocked(toast).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe('the warning', () => {
  it('says how many didn’t print, and where the oldest goes', async () => {
    open();
    expect(await warning()).toHaveTextContent(
      '2 kitchen tickets haven’t printed Oldest: Table 5 · Tandoor · 4 min',
    );
    tickets = tickets!.slice(1);
    await refetch();
    expect(await warning()).toHaveTextContent(
      '1 kitchen ticket hasn’t printed Takeaway 23 · Tandoor · 2 min',
    );
    tickets = [];
    await refetch();
    await waitFor(() => expect(screen.queryByRole('region')).not.toBeInTheDocument());
  });

  it('is not there without kitchen tickets', async () => {
    tickets = null;
    open();
    await waitFor(() => expect(fetchBoard).toHaveBeenCalled());
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('lists each with all the kitchen needs to hear, and drops it once the kitchen knows', async () => {
    open();
    await warning();
    fireEvent.click(screen.getByRole('button', { name: 'See tickets' }));
    const first = await screen.findByRole('article', { name: 'Table 5, KOT 47' });
    expect(first).toHaveTextContent('2 × Paneer Tikka (Half) + Mint chutney');
    expect(first).toHaveTextContent('Note: less spicy');
    expect(first).toHaveTextContent('Note: serve together');

    fireEvent.click(await button('Kitchen knows', 47));
    await waitFor(() => expect(first).not.toBeInTheDocument());
    expect(setTickets).toHaveBeenCalledWith(expect.anything(), ['t47'], 'skip');
    expect(screen.getByRole('heading', { name: 'Tickets not printed' })).toHaveFocus();
    fireEvent.click(await button('Kitchen knows', 48));
    // The last one closes the list, and a new one doesn't open it again.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    tickets = [ticket(49, 1)];
    await refetch();
    await warning();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps one that is printing at that moment', async () => {
    vi.mocked(setTickets).mockResolvedValue(0);
    open();
    await warning();
    fireEvent.click(screen.getByRole('button', { name: 'See tickets' }));
    fireEvent.click(await button('Kitchen knows', 47));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith('This ticket is printing now, or is done already.'),
    );
    expect(await button('Kitchen knows', 47)).toBeInTheDocument();
  });

  it('prints one here, on the restaurant’s paper, under a name of its own', async () => {
    open();
    await warning();
    fireEvent.click(screen.getByRole('button', { name: 'See tickets' }));
    fireEvent.click(await button('Print here', 47));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    const [, device, which] = vi.mocked(takeTicket).mock.lastCall!;
    expect(device).toMatch(/^[0-9a-f]{32}$/);
    expect(which).toEqual({ ticketId: 't47' });
    expect(systemPrint).toHaveBeenCalledWith(
      expect.objectContaining({ heading: 'TABLE 5' }),
      '58mm',
    );
    expect(vi.mocked(finishTicket).mock.lastCall!.slice(1, 4)).toEqual([device, 't47', 'printed']);
    await waitFor(() =>
      expect(screen.queryByRole('article', { name: 'Table 5, KOT 47' })).not.toBeInTheDocument(),
    );

    // Cancel in the print window looks the same to the page, so the person can say so.
    const [words, options] = vi.mocked(toast.success).mock.lastCall!;
    expect(words).toBe('KOT 47 printed here');
    const undo = options!.action as { label: string; onClick: () => void };
    expect(undo.label).toBe('It didn’t print');
    await act(async () => undo.onClick());
    await waitFor(() =>
      expect(setTickets).toHaveBeenLastCalledWith(expect.anything(), ['t47'], 'print'),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenLastCalledWith('KOT 47 waits for the kitchen printer again'),
    );
  });

  it('says so when someone else has it, or this browser can’t print', async () => {
    open();
    await warning();
    fireEvent.click(screen.getByRole('button', { name: 'See tickets' }));
    vi.mocked(takeTicket).mockResolvedValueOnce({ enabled: true, ticket: null });
    fireEvent.click(await button('Print here', 47));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(systemPrint).not.toHaveBeenCalled();

    vi.mocked(systemPrint).mockResolvedValueOnce({ result: 'not_sent', tookMs: 0, asked: false });
    await waitFor(async () => expect(await button('Print here', 47)).toBeEnabled());
    fireEvent.click(await button('Print here', 47));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(vi.mocked(finishTicket).mock.lastCall![3]).toBe('not_sent');
  });

  it('only shows them in a support session, and waits for the network', async () => {
    const { unmount } = open(<TicketWarning canAct={false} />);
    await warning();
    fireEvent.click(screen.getByRole('button', { name: 'See tickets' }));
    const first = await screen.findByRole('article', { name: 'Table 5, KOT 47' });
    expect(within(first).queryByRole('button')).not.toBeInTheDocument();
    unmount();
    page.offline = true;
    open();
    await warning();
    fireEvent.click(screen.getByRole('button', { name: 'See tickets' }));
    expect(await button('Print here', 47)).toBeDisabled();
  });

  it('speaks Hindi', async () => {
    open(<TicketWarning />, 'hi');
    expect(
      await screen.findByRole('region', { name: 'जो टिकट प्रिंट नहीं हुए' }),
    ).toHaveTextContent('2 किचन टिकट प्रिंट नहीं हुए सबसे पुराना: टेबल 5 · Tandoor · 4 मिनट');
  });
});

describe('the worker panel around it', () => {
  it('chimes once for a ticket that didn’t print, with no toast', async () => {
    tickets = [];
    open(<BoardNotices />);
    await waitFor(() => expect(fetchBoard).toHaveBeenCalled());
    await refetch();
    tickets = [ticket(47, 2)];
    await refetch();
    await warning();
    expect(playChime).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
    await refetch();
    expect(playChime).toHaveBeenCalledTimes(1);
  });

  it('leaves the board alone on the printer page', async () => {
    page.path = '/staff/printer';
    queryClient.setQueryData(['board', 'm1'], board());
    open(
      <>
        <StaffNav kitchenView />
        <BoardNotices />
      </>,
    );
    await refetch();
    expect(fetchBoard).not.toHaveBeenCalled();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    // The link stays, although nothing here reads the board.
    expect(screen.getByRole('link', { name: 'Printer' })).toHaveAttribute('aria-current', 'page');
  });

  it('shows the Printer link only while there are kitchen tickets', async () => {
    tickets = null;
    queryClient.setQueryData(['board', 'm1'], board());
    open(
      <>
        <StaffNav kitchenView />
        <BoardNotices />
      </>,
    );
    expect(screen.queryByRole('link', { name: 'Printer' })).not.toBeInTheDocument();
    tickets = [];
    await refetch();
    expect(await screen.findByRole('link', { name: 'Printer' })).toBeInTheDocument();
  });
});
