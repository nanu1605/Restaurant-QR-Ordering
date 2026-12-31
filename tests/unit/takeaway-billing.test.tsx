// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { generateBill } from '@/features/billing/actions';
import { parsePrintableBill } from '@/features/billing/bill';
import { BillBuilder } from '@/features/billing/components/bill-builder';
import { BillDocument } from '@/features/billing/components/bill-document';
import { BillHandOver } from '@/features/billing/components/bill-hand-over';
import { VoidBillDialog } from '@/features/billing/components/void-bill-dialog';
import { handOverTakeaway } from '@/features/orders/actions';

// Billing a takeaway order (docs/DECISIONS.md P11-22): a packing charge that starts at the usual
// one, neither a waiter nor a service charge, a token instead of a table on the bill, and Handed
// over on its page.

const db = vi.hoisted(() => ({ rpc: vi.fn() }));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock('@/lib/supabase/browser', () => ({ createClient: () => db }));
vi.mock('@/features/live/live-provider', () => ({
  useLive: () => ({ restaurantId: 'r1', memberId: 'm1', connection: 'live' }),
  useOffline: () => false,
}));
vi.mock('@/features/billing/actions', () => ({ generateBill: vi.fn(), voidBill: vi.fn() }));
vi.mock('@/features/orders/actions', () => ({ handOverTakeaway: vi.fn() }));
vi.mock('@/features/sessions/actions', () => ({}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const LINE = {
  name: 'Paneer Tikka',
  variant: null,
  qty: 1,
  unit_price_paise: 28000,
  line_total_paise: 28000,
  food_type: 'veg',
};

const totals = (packing: number) => ({
  subtotal_paise: 28000,
  discount_paise: 0,
  service_charge_paise: 0,
  packing_charge_paise: packing,
  taxable_paise: 28000 + packing,
  cgst_paise: 0,
  sgst_paise: 0,
  total_tax_paise: 0,
  round_off_paise: 0,
  grand_total_paise: 28000 + packing,
});

function open(content: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}>{content}</QueryClientProvider>);
}

beforeEach(() => {
  for (const mock of [db.rpc, router.push, router.refresh]) mock.mockReset();
});

describe('the bill builder', () => {
  type Args = { p_packing_charge_paise?: number };

  /** A ₹280 order as admin_preview_bill returns it; the usual packing charge is ₹10. */
  const preview = (takeaway: boolean, args: Args) => ({
    session: {
      id: 's1',
      table_label: takeaway ? 'Takeaway 23' : '5',
      opened_at: '2026-12-23T12:00:00+05:30',
      order_type: takeaway ? 'takeaway' : 'dine_in',
      token_number: takeaway ? 23 : null,
    },
    waiter: null,
    waiter_required: !takeaway,
    waiting_count: 0,
    unserved: [{ name: 'Paneer Tikka', variant: null, quantity: 1, status: 'placed' }],
    lines: [LINE],
    document_type: 'bill',
    discount_type: 'none',
    discount_value: 0,
    apply_service_charge: false,
    settings: {
      gst_mode: 'none',
      gst_rate_bps: 0,
      prices_include_tax: false,
      service_charge_enabled: true,
      service_charge_bps: 500,
      packing_charge_paise: 1000,
      discounts: true,
    },
    totals: totals(takeaway ? (args.p_packing_charge_paise ?? 1000) : 0),
  });

  const openBuilder = (takeaway: boolean) => {
    db.rpc.mockImplementation(async (name: string, args: Args) =>
      name === 'admin_preview_bill'
        ? { data: preview(takeaway, args), error: null }
        : { data: null, error: { code: '42501', message: name } },
    );
    open(<BillBuilder sessionId="s1" />);
    return screen.findByRole('region', {
      name: `Bill for ${takeaway ? 'Takeaway 23' : 'Table 5'}`,
    });
  };
  const generateButton = () => screen.getByRole('button', { name: 'Generate bill' });

  beforeEach(() => {
    vi.mocked(generateBill)
      .mockReset()
      .mockResolvedValue({ ok: true, data: { billId: 'b1', alreadyBilled: false } });
  });

  it('has the waiter and the service charge for a table, and no packing charge', async () => {
    await openBuilder(false);
    expect(screen.getByRole('region', { name: 'Waiter' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /^Add service charge/ })).toBeInTheDocument();
    expect(screen.queryByLabelText('Packing charge (₹)')).not.toBeInTheDocument();
    expect(generateButton()).toBeDisabled();
  });

  it('bills takeaway with the usual packing charge, without a waiter or service charge', async () => {
    const bill = await openBuilder(true);
    expect(screen.queryByRole('region', { name: 'Waiter' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Packing charge (₹)')).toHaveValue('10');
    expect(bill).toHaveTextContent('Packing charge₹10.00');
    expect(bill).toHaveTextContent('Grand total₹290.00');

    fireEvent.click(generateButton());
    // Its dishes are often still cooking when it is paid for: nothing to warn about.
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Generate the bill for Takeaway 23?',
    });
    expect(confirm).toHaveTextContent(
      'The total is ₹290.00. The kitchen keeps working on the order until it is handed over.',
    );
    fireEvent.click(within(confirm).getByRole('button', { name: 'Generate bill' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/admin/bills/b1'));
    expect(generateBill).toHaveBeenCalledWith(
      // Null: the usual one, which the database knows.
      expect.objectContaining({ packingChargePaise: null, expectedGrandTotalPaise: 29000 }),
    );
  });

  it('follows the packing charge as it is changed or cleared, and refuses what isn’t one', async () => {
    const bill = await openBuilder(true);
    const box = screen.getByLabelText('Packing charge (₹)');
    fireEvent.change(box, { target: { value: '25.5' } });
    await waitFor(() => expect(bill).toHaveTextContent('Grand total₹305.50'));

    fireEvent.change(box, { target: { value: 'ten' } });
    expect(within(bill).getByRole('alert')).toHaveTextContent(
      'Enter an amount in rupees up to 10,000, like 10 or 12.50.',
    );
    await waitFor(() => expect(bill).toHaveTextContent('Grand total₹280.00'));
    expect(generateButton()).toBeDisabled();

    fireEvent.change(box, { target: { value: '' } });
    expect(within(bill).queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(generateButton()).toBeEnabled());
    fireEvent.click(generateButton());
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Generate bill' }));
    await waitFor(() =>
      expect(generateBill).toHaveBeenCalledWith(
        expect.objectContaining({ packingChargePaise: 0, expectedGrandTotalPaise: 28000 }),
      ),
    );
  });
});

describe('the bill', () => {
  const draw = (changes: object) => {
    const { bill, print } = parsePrintableBill({
      bill: {
        id: 'b1',
        is_sample: false,
        invoice_number: 'INV/2026-27/00001',
        document_type: 'bill',
        status: 'active',
        payment_status: 'unpaid',
        table_label: '5',
        waiter_name: null,
        generated_at: '2026-12-23T12:00:00+05:30',
        generated_by_name: 'Priya',
        lines: [LINE],
        restaurant: { name: 'Spice Route' },
        gst_mode: 'none',
        gst_rate_bps: 0,
        prices_include_tax: false,
        discount_type: 'none',
        discount_value: 0,
        discount_reason: null,
        service_charge_bps: 0,
        print_count: 0,
        paid_at: null,
        void_reason: null,
        voided_at: null,
        voided_by_name: null,
        ...totals(0),
        ...changes,
      },
      print: {
        paper_width: '80mm',
        timezone: 'Asia/Kolkata',
        print_waiter_on_bill: true,
        show_branding: false,
        upi: null,
      },
    });
    open(<BillDocument bill={bill} print={print} />);
    return screen.getByRole('article');
  };

  it('names the table, or the token in its place', () => {
    const table = draw({});
    expect(table).toHaveTextContent('Table5');
    expect(table).not.toHaveTextContent('Token');
    expect(table).not.toHaveTextContent('Packing charge');
  });

  it('puts the token large above Takeaway, and the packing charge in the totals', () => {
    const takeaway = draw({
      table_label: 'Takeaway 23',
      order_type: 'takeaway',
      token_number: 23,
      ...totals(1000),
    });
    expect(within(takeaway).getByText('Token 23')).toHaveClass('text-[2em]');
    expect(takeaway).toHaveTextContent('Token 23Takeaway');
    expect(within(takeaway).queryByText('Table')).not.toBeInTheDocument();
    expect(takeaway).toHaveTextContent('Packing charge₹10.00');
    expect(takeaway).toHaveTextContent('Grand total₹290.00');
  });
});

describe('Handed over on the bill page', () => {
  /** The board, with a dish of Takeaway 23 still cooking. */
  const board = {
    now: '2026-12-23T12:00:00+05:30',
    timezone: 'Asia/Kolkata',
    role: 'manager',
    my_waiter_id: null,
    access_state: 'full',
    settings: {
      require_first_order_approval: true,
      max_tables_per_waiter: 1,
      staff_can_remove_served_items: false,
    },
    tables: [],
    takeaway: [
      {
        id: 's23',
        token_number: 23,
        label: 'Takeaway 23',
        opened_at: '2026-12-23T11:48:00+05:30',
        bill: { id: 'b1', payment_status: 'paid' },
        rounds: [
          {
            id: 'o1',
            round_number: 1,
            status: 'accepted',
            placed_via: 'staff',
            created_at: '2026-12-23T11:48:00+05:30',
            accepted_at: '2026-12-23T11:48:00+05:30',
            customer_note: null,
            reject_reason: null,
            removed_reason: null,
            removed_by_name: null,
            is_waiting: false,
            items: [
              {
                id: 'i1',
                name: 'Paneer Tikka',
                variant: null,
                food_type: 'veg',
                quantity: 1,
                note: null,
                status: 'preparing',
                removed_reason: null,
                removed_by_name: null,
              },
            ],
          },
        ],
      },
    ],
    waiters: [],
  };

  beforeEach(() => {
    vi.mocked(handOverTakeaway).mockReset().mockResolvedValue({ ok: true, data: undefined });
  });

  it('asks the live board how far the kitchen is, then shows the page as it is now', async () => {
    db.rpc.mockResolvedValue({ data: board, error: null });
    open(
      <>
        <div id="bill-status" tabIndex={-1} />
        <BillHandOver sessionId="s23" tokenNumber={23} paid={false} />
      </>,
    );
    const button = screen.getByRole('button', { name: 'Handed over' });
    expect(button).toBeDisabled();
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    const asks = await screen.findByRole('alertdialog', { name: 'Hand over Takeaway 23?' });
    // Paid on another screen since the page was drawn.
    expect(asks).not.toHaveTextContent('It isn’t paid yet.');
    expect(asks).toHaveTextContent('1 dish isn’t marked ready.');
    fireEvent.click(within(asks).getByRole('button', { name: 'Hand over' }));
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    expect(handOverTakeaway).toHaveBeenCalledWith('s23');
    await waitFor(() => expect(document.getElementById('bill-status')).toHaveFocus());
  });

  it('is one tap for a paid order that left the board with its business day', async () => {
    db.rpc.mockResolvedValue({ data: { ...board, takeaway: [] }, error: null });
    open(<BillHandOver sessionId="s23" tokenNumber={23} paid />);
    const button = screen.getByRole('button', { name: 'Handed over' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});

describe('voiding a bill', () => {
  const openVoid = async (orderType: 'dine_in' | 'takeaway') => {
    open(
      <VoidBillDialog
        billId="b1"
        invoiceNumber="INV/1"
        tableLabel={orderType === 'takeaway' ? 'Takeaway 23' : '5'}
        orderType={orderType}
        reopenUntil="2026-12-23T12:30:00+05:30"
        timezone="Asia/Kolkata"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Void bill' }));
    return screen.findByRole('dialog', { name: 'Void INV/1?' });
  };

  it('talks about the order, not a table, for takeaway', async () => {
    const dialog = await openVoid('takeaway');
    expect(dialog).not.toHaveTextContent(/table/i);
    expect(dialog).toHaveTextContent('Takeaway 23 opens again with its dishes.');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^Reopen order to add items/ }));
    expect(
      await within(dialog).findByRole('button', { name: 'Void and reopen order' }),
    ).toBeEnabled();
  });

  it('keeps its words for a table', async () => {
    const dialog = await openVoid('dine_in');
    expect(within(dialog).getByRole('radio', { name: 'Wrong table' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^Reopen table to add items/ }));
    expect(
      await within(dialog).findByRole('button', { name: 'Void and reopen table' }),
    ).toBeEnabled();
  });
});
