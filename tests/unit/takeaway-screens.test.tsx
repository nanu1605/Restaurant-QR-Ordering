// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Dashboard } from '@/features/dashboard/components/dashboard';
import { handOverTakeaway, placeTakeawayOrder, setItemsStatus } from '@/features/orders/actions';
import {
  type Board,
  type BoardItem,
  type BoardRound,
  fetchBoard,
  type TakeawayOrder,
} from '@/features/orders/board';
import { KitchenBoard } from '@/features/orders/components/kitchen-board';
import { type BoardMode, LiveBoard } from '@/features/orders/components/live-board';
import { StaffLangProvider } from '@/features/orders/staff-lang';
import { closeSessionUnbilled } from '@/features/sessions/actions';
import { refusalMessage } from '@/lib/db-errors';

// Takeaway on the board and in the kitchen (docs/DECISIONS.md P11-22): the token after ordering,
// what a billed order still lets staff do, and what Handed over asks before it lets one go.

const live = vi.hoisted(() => ({ offline: false }));
vi.mock('@/features/live/live-provider', () => ({
  useLive: () => ({ restaurantId: 'r1', memberId: 'm1', connection: 'live' }),
  useOffline: () => live.offline,
}));
vi.mock('@/features/orders/actions', () => ({
  approveOrder: vi.fn(),
  handOverTakeaway: vi.fn(),
  markOrderServed: vi.fn(),
  placeStaffOrder: vi.fn(),
  placeTakeawayOrder: vi.fn(),
  rejectOrder: vi.fn(),
  removeItem: vi.fn(),
  removeOrder: vi.fn(),
  revertItemStatus: vi.fn(),
  setItemsStatus: vi.fn(),
}));
vi.mock('@/features/sessions/actions', () => ({ closeSessionUnbilled: vi.fn() }));
vi.mock('@/features/orders/board', async (original) => ({
  ...(await original<typeof import('@/features/orders/board')>()),
  fetchBoard: vi.fn(),
}));
vi.mock('@/features/orders/staff-menu', () => ({
  fetchStaffMenu: async () => [
    {
      id: 'c1',
      name: 'Starters',
      items: [
        {
          id: 'paneer',
          name: 'Paneer Tikka',
          description: null,
          foodType: 'veg',
          pricePaise: 28000,
          imageUrl: null,
          isAvailable: true,
          variants: [],
          addonGroups: [],
        },
      ],
    },
  ],
}));
vi.mock('@/features/reports/use-today-sales', () => ({ useTodaySales: () => ({}) }));
vi.mock('@/lib/supabase/browser', () => ({ createClient: vi.fn() }));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const NOW = '2026-12-23T12:12:30.000Z';

const dish = (id: string, status: BoardItem['status']): BoardItem => ({
  id,
  name: id,
  nameHi: null,
  variant: null,
  addons: [],
  foodType: 'veg',
  quantity: 1,
  note: null,
  status,
  removedReason: null,
  removedByName: null,
});

const round = (roundNumber: number, items: BoardItem[]): BoardRound => ({
  id: `round-${roundNumber}`,
  roundNumber,
  status: 'accepted',
  placedVia: 'staff',
  createdAt: '2026-12-23T12:00:00.000Z',
  acceptedAt: '2026-12-23T12:00:00.000Z',
  customerNote: null,
  rejectReason: null,
  removedReason: null,
  removedByName: null,
  isWaiting: false,
  items,
});

const order = (tokenNumber: number, changes: Partial<TakeawayOrder> = {}): TakeawayOrder => ({
  id: `session-${tokenNumber}`,
  tokenNumber,
  label: `Takeaway ${tokenNumber}`,
  openedAt: '2026-12-23T12:00:00.000Z',
  bill: null,
  rounds: [{ ...round(1, [dish('Dosa', 'ready')]), id: `round-of-${tokenNumber}` }],
  ...changes,
});

const PAID = { id: 'b1', paymentStatus: 'paid' as const };
const UNPAID = { id: 'b1', paymentStatus: 'unpaid' as const };

const board = (takeaway: TakeawayOrder[], changes: Partial<Board> = {}): Board => ({
  now: NOW,
  fetchedAt: Date.now(),
  timezone: 'Asia/Kolkata',
  role: 'manager',
  myWaiterId: null,
  canOrder: true,
  settings: {
    requireFirstOrderApproval: true,
    maxTablesPerWaiter: 1,
    staffCanRemoveServedItems: false,
  },
  tables: [{ id: 't5', label: '5', sortOrder: 5, session: null, requests: [] }],
  takeaway,
  waiters: [],
  kitchenTickets: null,
  ...changes,
});

/** What the server has now: each refetch brings it to the screen. */
let server: Board;
let queryClient: QueryClient;

async function open(screenOf: ReactNode) {
  render(<QueryClientProvider client={queryClient}>{screenOf}</QueryClientProvider>);
  await waitFor(() => expect(screen.queryByText(/^Loading/)).not.toBeInTheDocument());
}
const openBoard = (mode: BoardMode) => open(<LiveBoard mode={mode} />);

async function refetch(next: Board) {
  server = next;
  await queryClient.invalidateQueries({ queryKey: ['board'] });
}

/** A button's name with its screen-reader words, which jsdom joins on without their space. */
const spoken = (words: string, more: string) => new RegExp(`^${words} ?${more}$`);

const card = (token: number) => document.querySelector<HTMLElement>(`[data-takeaway="${token}"]`)!;

beforeEach(() => {
  live.offline = false;
  queryClient = new QueryClient();
  vi.mocked(fetchBoard).mockImplementation(async () => server);
  vi.mocked(handOverTakeaway).mockReset().mockResolvedValue({ ok: true, data: undefined });
  vi.mocked(closeSessionUnbilled).mockReset().mockResolvedValue({ ok: true, data: undefined });
  vi.mocked(placeTakeawayOrder)
    .mockReset()
    .mockResolvedValue({
      ok: true,
      data: { orderId: 'o1', sessionId: 'session-24', roundNumber: 1, tokenNumber: 24 },
    });
});

describe('the board’s takeaway section', () => {
  it('shows only while there are orders, above the tables, whatever the filter', async () => {
    server = board([]);
    await openBoard('staff');
    expect(screen.getByRole('button', { name: 'New takeaway' })).toBeEnabled();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();

    await refetch(board([order(23, { bill: UNPAID })]));
    expect(await screen.findByRole('heading', { name: 'Takeaway 1' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tables' })).toBeInTheDocument();
    expect(card(23)).toHaveAccessibleName(
      /^Takeaway 23 ?Ready ?Not paid ?Ordered 12 min ago ?1 Ready$/,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Unassigned/ }));
    expect(card(23)).toBeInTheDocument();
  });

  it('slides in the card of an order that comes after the board was shown', async () => {
    server = board([order(23)]);
    await openBoard('staff');
    await refetch(board([order(23), order(24)]));
    await waitFor(() => expect(card(24)).toBeInTheDocument());
    expect(card(24)).toHaveClass('card-slide-in');
    expect(card(23)).not.toHaveClass('card-slide-in');
  });

  it('takes no new order offline, or while the restaurant is read-only', async () => {
    live.offline = true;
    server = board([]);
    await openBoard('staff');
    expect(screen.getByRole('button', { name: 'New takeaway' })).toBeDisabled();
    live.offline = false;
    await refetch(board([], { canOrder: false }));
    expect(screen.getByRole('button', { name: 'New takeaway' })).toBeDisabled();
  });
});

describe('New takeaway', () => {
  const pick = async () => {
    const picker = await screen.findByRole('dialog', { name: 'New takeaway order' });
    fireEvent.click(
      await within(picker).findByRole('button', { name: spoken('Add', 'Paneer Tikka') }),
    );
    fireEvent.click(within(picker).getByRole('button', { name: 'Place order' }));
    return screen.findByRole('dialog', { name: 'Order placed' });
  };

  it('shows the token once placed, then takes the next order with a key of its own', async () => {
    server = board([]);
    await openBoard('admin');
    fireEvent.click(screen.getByRole('button', { name: 'New takeaway' }));
    const placed = await pick();

    const result = within(placed).getByRole('group', {
      name: 'Order placed Token 24 Tell the guest this number.',
    });
    await waitFor(() => expect(result).toHaveFocus());
    expect(within(placed).getByText('24')).toHaveClass('token-pop');
    expect(within(placed).getByRole('link', { name: 'Make bill' })).toHaveAttribute(
      'href',
      '/admin/billing/session-24',
    );
    const [first] = vi.mocked(placeTakeawayOrder).mock.lastCall!;
    expect(first).toMatchObject({
      sessionId: null,
      lines: [{ menuItemId: 'paneer', quantity: 1 }],
    });

    fireEvent.click(within(placed).getByRole('button', { name: 'New order' }));
    const picker = await screen.findByRole('dialog', { name: 'New takeaway order' });
    expect(within(picker).getByRole('heading', { name: 'New takeaway order' })).toHaveFocus();
    expect(within(picker).getByText('No dishes yet')).toBeInTheDocument();
    await pick();
    const [second] = vi.mocked(placeTakeawayOrder).mock.lastCall!;
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it('keeps the same key for a retry, so a lost answer never makes a second token', async () => {
    vi.mocked(placeTakeawayOrder).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    server = board([]);
    await openBoard('staff');
    fireEvent.click(screen.getByRole('button', { name: 'New takeaway' }));
    const picker = await screen.findByRole('dialog', { name: 'New takeaway order' });
    fireEvent.click(
      await within(picker).findByRole('button', { name: spoken('Add', 'Paneer Tikka') }),
    );
    fireEvent.click(within(picker).getByRole('button', { name: 'Place order' }));
    expect(await within(picker).findByRole('alert')).toHaveTextContent(
      'this order may already be in. Press Place order again',
    );
    // The order may be in as it was: no dish or note changes until there is an answer.
    for (const more of within(picker).getAllByRole('button', { name: 'One more Paneer Tikka' })) {
      expect(more).toBeDisabled();
    }
    expect(
      within(picker).getByRole('textbox', { name: 'Note for the whole round' }),
    ).toBeDisabled();
    fireEvent.click(within(picker).getByRole('button', { name: 'Place order' }));

    const placed = await screen.findByRole('dialog', { name: 'Order placed' });
    const [[lost], [sent]] = vi.mocked(placeTakeawayOrder).mock.calls as [[never], [never]];
    expect(sent).toEqual(lost);
    // Making bills is the admin panel's.
    expect(within(placed).queryByRole('link')).not.toBeInTheDocument();
    fireEvent.click(within(placed).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(placed).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'New takeaway' })).toHaveFocus();
  });

  it('lets the dishes change again once a retry is refused', async () => {
    vi.mocked(placeTakeawayOrder)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        ok: false,
        error: 'Ordering is paused.',
        code: 'ORDERING_UNAVAILABLE',
      });
    server = board([]);
    await openBoard('staff');
    fireEvent.click(screen.getByRole('button', { name: 'New takeaway' }));
    const picker = await screen.findByRole('dialog', { name: 'New takeaway order' });
    fireEvent.click(
      await within(picker).findByRole('button', { name: spoken('Add', 'Paneer Tikka') }),
    );
    const place = within(picker).getByRole('button', { name: 'Place order' });
    const [more] = within(picker).getAllByRole('button', { name: 'One more Paneer Tikka' });
    fireEvent.click(place);
    await waitFor(() => expect(more).toBeDisabled());
    fireEvent.click(place);
    await waitFor(() => expect(more).toBeEnabled());
    expect(within(picker).getByRole('alert')).not.toHaveTextContent('may already be in');
  });
});

describe('a takeaway order’s drawer', () => {
  const openDrawer = async (mode: BoardMode, token = 23) => {
    await openBoard(mode);
    fireEvent.click(card(token));
    return screen.findByRole('dialog', { name: new RegExp(`^Takeaway ${token}`) });
  };
  const buttons = (drawer: HTMLElement) =>
    within(drawer)
      .getAllByRole('button')
      .map((button) => button.textContent!.trim());
  const cooking = [dish('Dosa', 'preparing'), dish('Idli', 'ready')];

  it('changes like a table’s until it is billed, except that nothing is served', async () => {
    server = board([order(23, { rounds: [round(1, cooking)] })]);
    const drawer = await openDrawer('admin');
    expect(buttons(drawer)).toEqual([
      'Mark ready Dosa',
      'Revert Dosa to New',
      'Remove Dosa',
      'Revert Idli to Preparing',
      'Remove Idli',
      'Delete order round 1',
      'Add dishes',
      'Cancel order',
      'Close',
    ]);
    expect(drawer).toHaveTextContent('Make the bill first, then hand it over.');
    expect(within(drawer).getByRole('link', { name: 'Make bill' })).toHaveAttribute(
      'href',
      '/admin/billing/session-23',
    );
  });

  it('only finishes the dishes once it is billed', async () => {
    server = board([order(23, { bill: UNPAID, rounds: [round(1, cooking)] })]);
    const drawer = await openDrawer('admin');
    expect(buttons(drawer)).toEqual([
      'Mark ready Dosa',
      'Revert Dosa to New',
      'Revert Idli to Preparing',
      'Handed over',
      'Close',
    ]);
    expect(within(drawer).getByRole('link', { name: 'Open bill' })).toHaveAttribute(
      'href',
      '/admin/bills/b1',
    );
  });

  it('keeps the focus on a dish once it is ready, when its button is gone', async () => {
    vi.mocked(setItemsStatus).mockResolvedValue({ ok: true, data: undefined });
    server = board([order(23, { bill: PAID, rounds: [round(1, cooking)] })]);
    const drawer = await openDrawer('staff');
    const ready = [dish('Dosa', 'ready'), dish('Idli', 'ready')];
    server = board([order(23, { bill: PAID, rounds: [round(1, ready)] })]);
    const button = within(drawer).getByRole('button', { name: spoken('Mark ready', 'Dosa') });
    const dishRow = button.closest('li');
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).not.toBeInTheDocument());
    expect(setItemsStatus).toHaveBeenCalledWith(['Dosa'], 'ready');
    expect(dishRow).toHaveFocus();
  });

  it('sends a waiter to a manager for the bill, and lets only managers cancel dishes', async () => {
    server = board([order(23)], { role: 'waiter' });
    const drawer = await openDrawer('staff');
    expect(drawer).toHaveTextContent('Ask a manager to make the bill first.');
    expect(buttons(drawer)).toEqual(['Remove Dosa', 'Add dishes', 'Close']);
    expect(within(drawer).queryByRole('link')).not.toBeInTheDocument();
  });

  it('cancels the order with a reason, and hands the focus on', async () => {
    server = board([order(23)]);
    const drawer = await openDrawer('admin');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Cancel order' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel Takeaway 23' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason' }), {
      target: { value: 'Guest left' },
    });
    server = board([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel order' }));

    await waitFor(() => expect(drawer).not.toBeInTheDocument());
    expect(closeSessionUnbilled).toHaveBeenCalledWith('session-23', 'Guest left');
    expect(toast.success).toHaveBeenCalledWith('Takeaway 23 cancelled');
    // Its card is gone.
    await waitFor(() => expect(screen.getByRole('button', { name: 'New takeaway' })).toHaveFocus());
  });

  it('closes when the order is handed over elsewhere, and stays closed if it comes back', async () => {
    server = board([order(23, { bill: PAID })]);
    const drawer = await openDrawer('staff');
    await refetch(board([]));
    await waitFor(() => expect(drawer).not.toBeInTheDocument());
    await refetch(board([order(23)]));
    await waitFor(() => expect(card(23)).toBeInTheDocument());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Handed over', () => {
  const handOver = async (changes: Partial<TakeawayOrder>) => {
    server = board([order(23, changes)]);
    await openBoard('staff');
    fireEvent.click(card(23));
    fireEvent.click(await screen.findByRole('button', { name: 'Handed over' }));
  };

  it('is one tap when the bill is paid and every dish is ready', async () => {
    await handOver({ bill: PAID });
    server = board([]);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Takeaway 23 handed over'));
    expect(handOverTakeaway).toHaveBeenCalledWith('session-23');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'New takeaway' })).toHaveFocus());
  });

  it('asks first, saying what is missing', async () => {
    await handOver({
      bill: UNPAID,
      rounds: [round(1, [dish('Dosa', 'ready'), { ...dish('Idli', 'placed'), quantity: 2 }])],
    });
    const asks = await screen.findByRole('alertdialog', { name: 'Hand over Takeaway 23?' });
    expect(asks).toHaveTextContent('It isn’t paid yet.');
    expect(asks).toHaveTextContent('2 dishes aren’t marked ready.');
    fireEvent.click(within(asks).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(asks).not.toBeInTheDocument());
    expect(handOverTakeaway).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Handed over' }));
    const again = await screen.findByRole('alertdialog');
    fireEvent.click(within(again).getByRole('button', { name: 'Hand over' }));
    await waitFor(() => expect(handOverTakeaway).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('says only what applies, and why the server refused', async () => {
    vi.mocked(handOverTakeaway).mockResolvedValue({
      ok: false,
      error: refusalMessage('SESSION_NOT_OPEN'),
      code: 'SESSION_NOT_OPEN',
    });
    await handOver({ bill: PAID, rounds: [round(1, [dish('Dosa', 'preparing')])] });
    const asks = await screen.findByRole('alertdialog');
    expect(asks).not.toHaveTextContent('paid');
    expect(asks).toHaveTextContent('1 dish isn’t marked ready.');
    fireEvent.click(within(asks).getByRole('button', { name: 'Hand over' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'This order was billed or closed in the meantime. The board is up to date now.',
      ),
    );
    expect(asks).toBeInTheDocument();
  });

  it('waits for the network', async () => {
    live.offline = true;
    server = board([order(23, { bill: PAID })]);
    await openBoard('staff');
    fireEvent.click(card(23));
    expect(await screen.findByRole('button', { name: 'Handed over' })).toBeDisabled();
  });
});

describe('takeaway in the kitchen', () => {
  it('waits for the bill, then hands the whole order over from its Ready ticket', async () => {
    const rounds = [round(1, [dish('Dosa', 'ready')]), round(2, [dish('Idli', 'preparing')])];
    server = board([order(23, { rounds })]);
    await open(<KitchenBoard />);
    const ready = screen.getByRole('article', { name: 'Takeaway 23' });
    expect(ready).toHaveTextContent('Waiting for the bill');
    expect(within(ready).queryByRole('button')).not.toBeInTheDocument();
    // The round shows from the second on; its dishes move as a table's do.
    const second = screen.getByRole('article', { name: 'Takeaway 23, round 2' });
    expect(
      within(second).getByRole('button', {
        name: spoken('Mark all ready', 'for Takeaway 23, round 2'),
      }),
    ).toBeEnabled();

    await refetch(board([order(23, { rounds, bill: PAID })]));
    fireEvent.click(
      await within(ready).findByRole('button', { name: spoken('Handed over', 'for Takeaway 23') }),
    );
    const asks = await screen.findByRole('alertdialog');
    expect(asks).toHaveTextContent('1 dish isn’t marked ready.');
    server = board([]);
    fireEvent.click(within(asks).getByRole('button', { name: 'Hand over' }));
    await waitFor(() => expect(ready).not.toBeInTheDocument());
    // The ticket is gone: the focus goes on to its column.
    await waitFor(() => expect(document.getElementById('kitchen-ready')).toHaveFocus());
  });

  it('is named in Hindi by its token', async () => {
    server = board([order(23, { bill: PAID })]);
    await open(
      <StaffLangProvider lang="hi">
        <KitchenBoard />
      </StaffLangProvider>,
    );
    expect(await screen.findByRole('article', { name: 'पार्सल 23' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: spoken('दे दिया', '— पार्सल 23') })).toBeEnabled();
  });
});

describe('takeaway on the dashboard', () => {
  it('has tiles above the tables, and its dishes count as in progress', async () => {
    const rounds = [
      round(1, [{ ...dish('Dosa', 'preparing'), quantity: 2 }, dish('Idli', 'ready')]),
    ];
    server = board([order(23, { bill: UNPAID, rounds })]);
    await open(<Dashboard />);
    expect(await screen.findByText('Not paid · 12 min')).toBeInTheDocument();
    expect(card(23)).toHaveAttribute('href', '/admin/live');
    expect(card(23)).toHaveTextContent(
      'Takeaway 23In progressNot paid · 12 min2 dishes on the way',
    );
    const headings = screen.getAllByRole('heading').map((heading) => heading.textContent);
    expect(headings.slice(-2)).toEqual(['Takeaway', 'Tables']);
    expect(screen.getByLabelText('Today')).toHaveTextContent('Open tables0Dishes in progress3');

    await refetch(board([]));
    await waitFor(() => expect(card(23)).not.toBeInTheDocument());
    expect(screen.queryByRole('heading', { name: 'Takeaway' })).not.toBeInTheDocument();
  });
});
