// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { recordPayment } from '@/features/billing/actions';
import type { BillShare, BillSplit, SplitDish, TotalOrders } from '@/features/billing/bill';
import {
  BillAuditTrail,
  BillPayments,
  BillStatusBadge,
} from '@/features/billing/components/bill-activity';
import { BillShares } from '@/features/billing/components/bill-shares';
import { BillWatch } from '@/features/billing/components/bill-watch';
import { PrintedShares } from '@/features/billing/components/printed-shares';
import { RecordPaymentDialog } from '@/features/billing/components/record-payment-dialog';
import { TotalOrdersResults } from '@/features/billing/components/total-orders-view';
import { UnpaidBills } from '@/features/billing/components/unpaid-bills';
import { VoidBillDialog } from '@/features/billing/components/void-bill-dialog';
import {
  closeSplit,
  moveSplitDishes,
  moveSplitShare,
  receiveShare,
  splitBill,
  undoSharePayment,
} from '@/features/billing/split-actions';

// One bill paid in shares, on the staff's screens (docs/DECISIONS.md P11-23): the Shares section, the
// lists that say what is still due, and the printed shares.

const live = vi.hoisted(() => ({ offline: false }));
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
const db = vi.hoisted(() => ({ updatedAt: '' }));
vi.mock('@/features/live/live-provider', () => ({
  useLive: () => ({ restaurantId: 'r1', memberId: 'm1', connection: 'live' }),
  useOffline: () => live.offline,
}));
vi.mock('@/lib/supabase/browser', () => ({
  createClient: () => {
    const query = {
      select: () => query,
      eq: () => query,
      maybeSingle: async () => ({ data: { updated_at: db.updatedAt }, error: null }),
    };
    return { from: () => query };
  },
}));
vi.mock('@/features/billing/split-actions', () => ({
  closeSplit: vi.fn(),
  moveSplitDishes: vi.fn(),
  moveSplitShare: vi.fn(),
  receiveShare: vi.fn(),
  splitBill: vi.fn(),
  undoSharePayment: vi.fn(),
}));
vi.mock('@/features/billing/actions', () => ({ recordPayment: vi.fn(), voidBill: vi.fn() }));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const OK = { ok: true as const, data: undefined };
const AT = '2027-01-01T20:42:00+05:30';
const TZ = 'Asia/Kolkata';
const BILL = '0b0f8f6e-6c1c-4a5e-9a39-5b6a2f6f1a11';

beforeEach(() => {
  live.offline = false;
  router.push.mockReset();
  router.refresh.mockReset();
  for (const action of [
    closeSplit,
    moveSplitDishes,
    moveSplitShare,
    receiveShare,
    splitBill,
    undoSharePayment,
  ]) {
    vi.mocked(action as () => Promise<typeof OK>)
      .mockReset()
      .mockResolvedValue(OK);
  }
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.success).mockReset();
});

// ─── The manager's Shares section ─────────────────────────────────────────────

const share = (number: number, rupees: number, more: Partial<BillShare> = {}): BillShare => ({
  number,
  amountPaise: rupees * 100,
  movedPaise: 0,
  claimedAt: null,
  claimedPaise: null,
  payment: null,
  ...more,
});
const dish = (id: string, name: string, shareNumber: number | null): SplitDish => ({
  id,
  name,
  variant: null,
  addons: [],
  quantity: 1,
  totalPaise: 24000,
  shareNumber,
});
const payment = (id = 'p1') => ({ id, mode: 'upi' as const, createdAt: AT });
const DISHES = [
  dish('d1', 'Paneer Tikka', 1),
  dish('d2', 'Dal Makhani', 2),
  dish('d3', 'Lassi', null),
];
const splitOf = (shares: BillShare[], more: Partial<BillSplit> = {}): BillSplit => ({
  mode: 'dishes',
  closedAt: null,
  shares,
  dishes: DISHES,
  ...more,
});
const FRESH = splitOf([share(1, 420), share(2, 380), share(3, 440)]);

type Shown = Partial<Parameters<typeof BillShares>[0]>;
const section = (props: Shown) => (
  <BillShares
    billId={BILL}
    invoiceNumber="INV/2026-27/00042"
    grandTotalPaise={124000}
    receivedPaise={0}
    paid={false}
    split={FRESH}
    qrs={{ 1: '<svg>1</svg>', 2: '<svg>2</svg>', 3: '<svg>3</svg>' }}
    payeeName="Spice Route"
    timezone={TZ}
    readOnly={false}
    {...props}
  />
);
const row = (number: number) => screen.getByRole('listitem', { name: `Share ${number}` });
/** A control by its name. The space before words for screen readers only is lost in jsdom. */
const named = (role: 'button' | 'link', name: string, scope: HTMLElement = document.body) =>
  within(scope).getByRole(role, {
    name: (found) => found.replace(/\s/g, '') === name.replace(/\s/g, ''),
  });
const button = (name: string, scope?: HTMLElement) => named('button', name, scope);
const press = (name: string, scope?: HTMLElement) => fireEvent.click(button(name, scope));
/** Once a change is through: a button that waits stays focusable, and says so in aria-disabled. */
const ready = (name: string) =>
  waitFor(() => expect(button(name)).not.toHaveAttribute('aria-disabled', 'true'));

describe('the Shares section', () => {
  it('offers to split a bill that isn’t, and keeps the focus there', async () => {
    const { rerender } = render(section({ split: null }));
    expect(screen.getByRole('region', { name: 'Split the bill' })).toBeInTheDocument();
    press('Equally');
    await waitFor(() =>
      expect(splitBill).toHaveBeenCalledWith({ billId: BILL, mode: 'equal', people: 2 }),
    );
    rerender(section({ split: splitOf([share(1, 620), share(2, 620)], { mode: 'equal' }) }));
    expect(screen.getByRole('heading', { name: 'Shares' })).toHaveFocus();
    expect(screen.getByText('2 people')).toBeInTheDocument();
  });

  it('shows one row a share: what it is for, how much, and how far it is', () => {
    render(
      section({
        receivedPaise: 42000,
        split: splitOf([
          share(1, 420, { payment: payment() }),
          share(2, 380, { claimedAt: AT, claimedPaise: 38000 }),
          share(3, 440, { movedPaise: 6000 }),
        ]),
      }),
    );
    const shares = screen.getByRole('region', { name: 'Shares' });
    expect(shares).toHaveTextContent('₹820 of ₹1,240 due');
    expect(row(1)).toHaveTextContent('Share 1 Paneer Tikka');
    expect(row(1)).toHaveTextContent('₹420Received · UPI');
    expect(row(2)).toHaveTextContent('₹380Says paid 8:42 pm');
    expect(row(3)).toHaveTextContent('Only what is shared');
    expect(row(3)).toHaveTextContent('₹440Not paid');
    expect(row(3)).toHaveTextContent('₹60 of it came from a share moved to the others.');
    expect(shares).toHaveTextContent('Shared by all: Lassi');
    // Received already: nothing moves any more but the rest.
    expect(within(shares).queryByRole('button', { name: 'By dishes' })).not.toBeInTheDocument();
    expect(within(shares).queryByRole('button', { name: 'Move dishes' })).not.toBeInTheDocument();
    expect(within(shares).queryByRole('button', { name: 'Don’t split' })).not.toBeInTheDocument();
    press('Undo the payment of Share 1', row(1));
  });

  it('receives a share by UPI unless told otherwise, and only the amount it showed', async () => {
    render(section({}));
    press('Received for Share 2');
    const box = screen.getByRole('dialog', { name: 'Share 2 received' });
    expect(box).toHaveTextContent('INV/2026-27/00042 · ₹380');
    expect(within(box).getByRole('button', { name: 'UPI' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(box).queryByLabelText('Amount (₹)')).not.toBeInTheDocument();
    expect(within(box).queryByText(/Split payment/)).not.toBeInTheDocument();

    // Cash, with the change to give back.
    press('Cash', box);
    fireEvent.change(within(box).getByLabelText('Cash received (₹)'), { target: { value: '500' } });
    expect(box).toHaveTextContent('Change to return: ₹120.00');
    fireEvent.change(within(box).getByLabelText('Reference (optional)'), {
      target: { value: 'note 7' },
    });
    press('Received', box);
    await waitFor(() =>
      expect(receiveShare).toHaveBeenCalledWith({
        billId: BILL,
        shareNumber: 2,
        mode: 'cash',
        amountPaise: 38000,
        reference: 'note 7',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(toast.success).toHaveBeenCalledWith('Share 2 received');
    await waitFor(() => expect(row(2)).toHaveFocus());
  });

  it('closes the box when the share changed meanwhile, and says so', async () => {
    vi.mocked(receiveShare).mockResolvedValue({
      ok: false,
      error: 'The shares changed just now.',
      code: 'SPLIT_CHANGED',
    });
    render(section({}));
    press('Received for Share 1');
    press('Received', screen.getByRole('dialog'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The shares changed just now.'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('keeps the box open for a mistake in it', async () => {
    vi.mocked(receiveShare).mockResolvedValue({ ok: false, error: 'Not now.', code: 'FORBIDDEN' });
    render(section({}));
    press('Received for Share 1');
    press('Received', screen.getByRole('dialog'));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(
      'Not now.',
    );
  });

  it('shows a share’s own code large, and follows it while the box is open', () => {
    const { rerender } = render(section({}));
    press('QR for Share 2');
    const box = screen.getByRole('dialog', { name: 'Share 2' });
    expect(within(box).getByRole('img', { name: 'UPI QR code for Share 2' })).toHaveTextContent(
      '2',
    );
    expect(box).toHaveTextContent('Scan to pay ₹380 to Spice Route');
    // A guest shares a dish: the code and the amount under it change together.
    rerender(
      section({
        split: splitOf([share(1, 360), share(2, 440), share(3, 440)]),
        qrs: { 2: '<svg>new</svg>' },
      }),
    );
    expect(within(box).getByRole('img')).toHaveTextContent('new');
    expect(box).toHaveTextContent('Scan to pay ₹440 to Spice Route');
    // From there to receiving it, for the amount now on screen.
    press('Received', box);
    expect(screen.getByRole('dialog', { name: 'Share 2 received' })).toHaveTextContent('₹440');
  });

  it('has no code to show without a UPI QR, and nothing to receive for ₹0', () => {
    render(section({ qrs: {}, split: splitOf([share(1, 1240), share(2, 0)]) }));
    expect(screen.queryByRole('button', { name: /^QR/ })).not.toBeInTheDocument();
    expect(row(2)).toHaveTextContent('₹0Nothing to pay');
    expect(within(row(2)).queryByRole('button')).not.toBeInTheDocument();
  });

  it('divides the bill equally, one person more or less', async () => {
    render(
      section({ split: splitOf([share(1, 620), share(2, 620)], { mode: 'equal', dishes: [] }) }),
    );
    expect(screen.getByRole('button', { name: 'Equally' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'One person less' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    press('One person more');
    await waitFor(() =>
      expect(splitBill).toHaveBeenCalledWith({ billId: BILL, mode: 'equal', people: 3 }),
    );
    await ready('By dishes');
    press('By dishes');
    await waitFor(() =>
      expect(splitBill).toHaveBeenLastCalledWith({ billId: BILL, mode: 'dishes', people: null }),
    );
  });

  it('divides the rest between those who still have to pay', async () => {
    render(
      section({
        receivedPaise: 42000,
        split: splitOf([share(1, 420, { payment: payment() }), share(2, 380), share(3, 440)]),
      }),
    );
    press('Divide the rest equally');
    await waitFor(() =>
      expect(splitBill).toHaveBeenCalledWith({ billId: BILL, mode: 'equal', people: 2 }),
    );
  });

  it('asks before it changes amounts a guest says are paid', async () => {
    render(
      section({
        split: splitOf([share(1, 420), share(2, 820, { claimedAt: AT, claimedPaise: 82000 })], {
          closedAt: AT,
        }),
      }),
    );
    press('Equally');
    const question = await screen.findByRole('alertdialog', { name: 'Change the split?' });
    expect(question).toHaveTextContent('Share 2 says ₹820 is paid. Check that money first');
    expect(splitBill).not.toHaveBeenCalled();
    press('Change it', question);
    await waitFor(() => expect(splitBill).toHaveBeenCalled());
  });

  it('moves a share to the others, and undoes a payment, after asking', async () => {
    const { rerender } = render(section({}));
    press('More for Share 3');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to the others' }));
    let question = await screen.findByRole('alertdialog', { name: 'Move Share 3 to the others?' });
    expect(question).toHaveTextContent('Its dishes are shared by all, and the share goes.');
    press('Move to the others', question);
    await waitFor(() =>
      expect(moveSplitShare).toHaveBeenCalledWith({ billId: BILL, shareNumber: 3 }),
    );

    rerender(
      section({
        receivedPaise: 42000,
        split: splitOf([share(1, 420, { payment: payment('p9') }), share(2, 820)]),
      }),
    );
    // Nobody else is left to take it.
    expect(screen.queryByRole('button', { name: 'More for Share 2' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    press('Undo the payment of Share 1');
    question = await screen.findByRole('alertdialog', { name: 'Undo the payment of Share 1?' });
    expect(question).toHaveTextContent('₹420 by UPI comes off the bill again.');
    press('Undo payment', question);
    await waitFor(() =>
      expect(undoSharePayment).toHaveBeenCalledWith({ billId: BILL, paymentId: 'p9' }),
    );
  });

  it('saves the dishes that changed hands, a new share among them', async () => {
    render(section({}));
    press('Move dishes');
    const box = screen.getByRole('dialog', { name: 'Move dishes' });
    const paneer = within(box).getByLabelText(/^Paneer Tikka/);
    expect(paneer).toHaveValue('1');
    expect(
      within(paneer)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Shared by all', 'Share 1', 'Share 2', 'Share 3', 'New share (Share 4)']);
    fireEvent.change(paneer, { target: { value: '4' } });
    fireEvent.change(within(box).getByLabelText(/^Dal Makhani/), { target: { value: 'all' } });
    // Back where it was, so it isn't sent.
    fireEvent.change(within(box).getByLabelText(/^Lassi/), { target: { value: '2' } });
    fireEvent.change(within(box).getByLabelText(/^Lassi/), { target: { value: 'all' } });
    expect(within(paneer).getByRole('option', { name: 'New share (Share 5)' })).toBeInTheDocument();
    press('Save', box);
    await waitFor(() =>
      expect(moveSplitDishes).toHaveBeenCalledWith({
        billId: BILL,
        dishes: [
          { id: 'd1', shareNumber: 4 },
          { id: 'd2', shareNumber: null },
        ],
      }),
    );
  });

  it('closes the split for guests before it opens the shares to print', async () => {
    const page = { location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(page as unknown as Window);
    render(section({}));
    press('Print shares');
    // Opened by the press, and empty until the split is closed.
    expect(open).toHaveBeenCalledWith('', '_blank');
    expect(page.location.href).toBe('');
    await waitFor(() => expect(page.location.href).toBe(`/admin/bills/${BILL}/print?shares=1`));
    expect(closeSplit).toHaveBeenCalledWith(BILL);

    vi.mocked(closeSplit).mockResolvedValue({ ok: false, error: 'This bill was voided.' });
    await ready('Print shares');
    press('Print shares');
    await waitFor(() => expect(page.close).toHaveBeenCalled());
    expect(toast.error).toHaveBeenCalledWith('This bill was voided.');
  });

  it('reads out what others changed', () => {
    const { rerender } = render(section({}));
    const status = within(screen.getByRole('region', { name: 'Shares' })).getByRole('status');
    expect(status).toHaveTextContent('');
    rerender(
      section({
        split: splitOf([
          share(1, 420, { claimedAt: AT, claimedPaise: 42000 }),
          share(2, 380),
          share(3, 440),
        ]),
      }),
    );
    expect(status).toHaveTextContent('Share 1 says it is paid.');
  });

  it('draws a tick only for a share received while someone watches', () => {
    const first = splitOf([share(1, 420, { payment: payment() }), share(2, 820)]);
    const { container, rerender } = render(section({ receivedPaise: 42000, split: first }));
    expect(container.querySelectorAll('.tick-draw')).toHaveLength(0);
    rerender(
      section({
        receivedPaise: 124000,
        paid: true,
        split: splitOf([
          share(1, 420, { payment: payment() }),
          share(2, 820, { payment: payment('p2') }),
        ]),
      }),
    );
    expect(container.querySelectorAll('.tick-draw')).toHaveLength(1);
    expect(screen.getByRole('region', { name: 'Shares' })).toHaveTextContent('₹1,240 received');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('is only to read in a support session, and waits while offline', () => {
    const { rerender } = render(section({ readOnly: true }));
    expect(row(1)).toHaveTextContent('Not paid');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    rerender(section({ readOnly: true, split: null }));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();

    live.offline = true;
    rerender(section({}));
    for (const name of ['Received for Share 1', 'Move dishes', 'Print shares', 'Equally']) {
      expect(button(name)).toBeDisabled();
    }
  });
});

describe('the bill page', () => {
  it('is drawn again when its bill changed elsewhere, and not for its own change', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = (updatedAt: string) => (
      <QueryClientProvider client={queryClient}>
        <BillWatch billId={BILL} updatedAt={updatedAt} />
      </QueryClientProvider>
    );
    db.updatedAt = 't1';
    const { rerender } = render(page('t1'));
    await act(async () => void (await queryClient.refetchQueries({ queryKey: ['billing'] })));
    expect(router.refresh).not.toHaveBeenCalled();
    // This screen received a share: the page came back newer than the last look.
    db.updatedAt = 't2';
    rerender(page('t2'));
    await act(async () => void (await queryClient.invalidateQueries({ queryKey: ['billing'] })));
    expect(router.refresh).not.toHaveBeenCalled();
    db.updatedAt = 't3';
    await act(async () => void (await queryClient.invalidateQueries({ queryKey: ['billing'] })));
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    // Another change came in while the page was drawn for that one: once more.
    db.updatedAt = 't4';
    rerender(page('t3'));
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(2));
    rerender(page('t4'));
    await act(async () => void (await queryClient.refetchQueries({ queryKey: ['billing'] })));
    expect(router.refresh).toHaveBeenCalledTimes(2);
  });

  it('says Part paid, in words', () => {
    const { rerender } = render(
      <BillStatusBadge status="active" paymentStatus="unpaid" receivedPaise={100} />,
    );
    expect(screen.getByText('Part paid')).toBeInTheDocument();
    rerender(<BillStatusBadge status="active" paymentStatus="unpaid" />);
    expect(screen.getByText('Unpaid')).toBeInTheDocument();
    rerender(<BillStatusBadge status="active" paymentStatus="paid" receivedPaise={100} />);
    expect(screen.getByText('Paid')).toBeInTheDocument();
    rerender(<BillStatusBadge status="void" paymentStatus="unpaid" receivedPaise={100} />);
    expect(screen.getByText('Void')).toBeInTheDocument();
  });

  it('takes the rest of a part-paid bill in one payment', async () => {
    vi.mocked(recordPayment).mockReset().mockResolvedValue(OK);
    render(
      <RecordPaymentDialog
        billId={BILL}
        invoiceNumber="INV/1"
        grandTotalPaise={124000}
        duePaise={82000}
        splitPayments
      />,
    );
    press('Record payment');
    const box = await screen.findByRole('dialog', { name: 'Record payment' });
    expect(box).toHaveTextContent('INV/1 · ₹820.00 due of ₹1,240.00');
    const amount = within(box).getByLabelText('Amount (₹)');
    expect(amount).toHaveValue('820.00');
    fireEvent.change(amount, { target: { value: '1240' } });
    press('Record payment', box);
    expect(within(box).getByRole('alert')).toHaveTextContent(
      'Payments must add up to what is due.',
    );
    expect(recordPayment).not.toHaveBeenCalled();
    fireEvent.change(amount, { target: { value: '820' } });
    press('Record payment', box);
    await waitFor(() =>
      expect(recordPayment).toHaveBeenCalledWith({
        billId: BILL,
        payments: [{ mode: 'cash', amountPaise: 82000, reference: '' }],
      }),
    );
  });

  it('names the share in the history', () => {
    const entry = (action: string, after: object | null, before: object | null = null) => ({
      id: `${action}${JSON.stringify(after)}`,
      action,
      actorLabel: 'Priya',
      reason: null,
      before: before as Record<string, unknown> | null,
      after: after as Record<string, unknown> | null,
      createdAt: AT,
    });
    const detail = {
      bill: { orderType: 'dine_in' },
      print: { timezone: TZ },
      audit: [
        entry('bill.split', { mode: 'dishes', people: null, rest_paise: null }),
        entry('bill.split', { mode: 'equal', people: 3, rest_paise: null }),
        entry('bill.split', { mode: 'equal', people: 2, rest_paise: 82000 }),
        entry('bill.split', { mode: 'none' }),
        entry('bill.dishes_moved', { dishes: [] }),
        entry('bill.share_moved', { to: [1, 2] }, { share_number: 3, amount_paise: 44000 }),
        entry('bill.share_claimed', { share_number: 2, amount_paise: 38000 }),
        entry('payment.recorded', { share_number: 2, payment_status: 'unpaid' }),
        entry('payment.undone', { share_number: 2 }, { share_number: 2 }),
        entry('payment.recorded', { payment_status: 'paid' }),
      ],
    } as unknown as Parameters<typeof BillAuditTrail>[0]['detail'];
    render(<BillAuditTrail detail={detail} />);
    expect(screen.getAllByRole('listitem').map((item) => item.firstChild!.textContent)).toEqual([
      'Split by dishes',
      'Split equally between 3',
      'The rest, ₹820, split equally between 2',
      'Split stopped',
      'Dishes moved between shares',
      'Share 3 moved to the others',
      'Share 2: guest says ₹380 is paid',
      'Payment recorded: Share 2',
      'Payment undone: Share 2',
      'Payment recorded',
    ]);
  });

  it('tells a payment undone before the void from money that came in', () => {
    const taken = (id: string, mode: string) => ({
      id,
      mode,
      amountPaise: 29400,
      reference: null,
      isVoid: true,
      shareNumber: 1,
      createdAt: AT,
      recordedByName: 'Priya',
    });
    const detail = (status: string) =>
      ({
        bill: { status },
        print: { timezone: TZ },
        payments: [taken('p1', 'upi'), taken('p2', 'cash')],
        audit: [{ id: 'a1', action: 'payment.undone', before: { payment_id: 'p1' } }],
      }) as unknown as Parameters<typeof BillPayments>[0]['detail'];
    const lines = () => screen.getAllByRole('listitem').map((item) => item.textContent);
    const { rerender } = render(<BillPayments detail={detail('void')} />);
    expect(lines()).toEqual([
      expect.stringMatching(/^UPI · Share 1.* · undone/),
      expect.stringMatching(/^Cash · Share 1.* · voided/),
    ]);
    // On a bill still waiting for money, only an undone payment is void.
    rerender(<BillPayments detail={detail('active')} />);
    expect(lines()[1]).toContain(' · undone');
  });

  it('says in the void box what was received, and what to do with it', async () => {
    const box = (receivedPaise?: number) => (
      <VoidBillDialog
        billId={BILL}
        invoiceNumber="INV/1"
        tableLabel="5"
        orderType="dine_in"
        reopenUntil={null}
        receivedPaise={receivedPaise}
        timezone={TZ}
      />
    );
    const { rerender } = render(box());
    press('Void bill');
    const dialog = await screen.findByRole('dialog', { name: 'Void INV/1?' });
    expect(dialog).not.toHaveTextContent('was received');
    rerender(box(42000));
    expect(dialog).toHaveTextContent(
      '₹420 was received on this bill. Give it back, or record it again on the new bill.',
    );
  });
});

describe('the printed shares', () => {
  it('have a code each, and say which are received', () => {
    render(
      <PrintedShares
        split={splitOf([share(1, 420, { payment: payment() }), share(2, 820)])}
        qrs={{ 2: '<svg>two</svg>' }}
        payeeName="Spice Route"
      />,
    );
    const [one, two] = screen.getAllByRole('listitem');
    expect(one).toHaveTextContent('Share 1₹420Paneer TikkaReceived');
    expect(one!.querySelector('svg')).toBeNull();
    expect(two).toHaveTextContent('Share 2₹820Dal MakhanitwoScan to pay ₹820 to Spice Route');
    expect(screen.getByText('Shared by all: Lassi')).toBeInTheDocument();
  });
});

describe('what is still due, in the lists', () => {
  const unpaid = (more: object) => ({
    id: 'b1',
    invoiceNumber: 'INV/1',
    tableLabel: '5',
    generatedAt: AT,
    grandTotalPaise: 124000,
    receivedPaise: 0,
    shares: 0,
    sharesReceived: 0,
    claimed: [],
    ...more,
  });

  it('lists the bills waiting for payment, and links to the rest of them', () => {
    const { rerender } = render(
      <UnpaidBills
        bills={[
          unpaid({ receivedPaise: 42000, shares: 3, sharesReceived: 1, claimed: [2, 3] }),
          unpaid({ id: 'b2', invoiceNumber: 'INV/2', tableLabel: 'Takeaway 23' }),
        ]}
        total={2}
      />,
    );
    const [first, second] = screen.getAllByRole('listitem');
    expect(first).toHaveTextContent('Table 5INV/1₹820.00 due of ₹1,240.00·1 of 3 shares received');
    expect(first).toHaveTextContent('Shares 2 and 3 say paid');
    expect(second).toHaveTextContent('Takeaway 23INV/2₹1,240.00 due');
    expect(second).not.toHaveTextContent('shares');
    expect(named('link', 'Open bill INV/1')).toHaveAttribute('href', '/admin/bills/b1');
    expect(screen.queryByRole('link', { name: /Total orders/ })).not.toBeInTheDocument();

    rerender(<UnpaidBills bills={[unpaid({ claimed: [1], shares: 1 })]} total={31} />);
    expect(screen.getByText('Share 1 says paid')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All 31 in Total orders' })).toHaveAttribute(
      'href',
      '/admin/total-orders?payment=unpaid&void=hide',
    );
    rerender(<UnpaidBills bills={[]} total={0} />);
    expect(screen.queryByText('Waiting for payment')).not.toBeInTheDocument();
  });

  it('says Part paid and what is due in Total orders', () => {
    const bill = (id: string, more: object) => ({
      id,
      invoiceNumber: id,
      status: 'active',
      paymentStatus: 'unpaid',
      tableLabel: '5',
      waiterName: null,
      openedAt: AT,
      generatedAt: AT,
      minutes: 30,
      items: 3,
      grandTotalPaise: 124000,
      receivedPaise: 0,
      modes: [],
      generatedByName: null,
      ...more,
    });
    const data = {
      today: '2027-01-01',
      from: '2027-01-01',
      to: '2027-01-01',
      page: 1,
      pageSize: 50,
      total: 3,
      view: 'bills',
      rows: [
        bill('INV/1', { receivedPaise: 42000, modes: ['upi'] }),
        bill('INV/2', {}),
        bill('INV/3', { paymentStatus: 'paid', receivedPaise: 124000, modes: ['cash'] }),
      ],
      summary: {},
      tables: [],
      waiters: [],
    } as unknown as TotalOrders;
    render(<TotalOrdersResults data={data} filters={{}} timezone={TZ} />);
    expect(screen.getByRole('row', { name: /INV\/1/ })).toHaveTextContent(
      'Part paidUPI₹820.00 due',
    );
    expect(screen.getByRole('row', { name: /INV\/2/ })).toHaveTextContent('Unpaid');
    expect(screen.getByRole('row', { name: /INV\/2/ })).not.toHaveTextContent('due');
    expect(screen.getByRole('row', { name: /INV\/3/ })).toHaveTextContent('PaidCash');
  });
});
