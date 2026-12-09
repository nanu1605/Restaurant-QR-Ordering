// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CreditNotesTable, PaymentInvoices } from '@/features/invoices/components/invoice-list';
import {
  ownerDocumentHref,
  restaurantTaxDocuments,
  type TaxDocumentRows,
} from '@/features/invoices/restaurant-documents';
import { FEATURE_KEYS, type FeatureKey } from '@/features/plans/plan-features';
import { startSubscription } from '@/features/subscriptions/actions';
import { AutopayPanel } from '@/features/subscriptions/components/autopay-panel';
import type { CheckoutPlan } from '@/features/subscriptions/autopay';

// What an owner sees of MenuMesh's GST invoices on the Subscription page (docs/DECISIONS.md
// SA-103, SA-105, SA-107): each payment's invoice to download, or why there is none yet, credit
// notes once there is one, and checkout waiting for the billing details.

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/features/subscriptions/actions', () => ({
  cancelAutopay: vi.fn(),
  confirmCheckout: vi.fn(),
  previewOffer: vi.fn(),
  startSubscription: vi.fn(),
}));

const payment = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  source: 'razorpay',
  amount_paise: 106082,
  before_tax_invoices: false,
  paid_at: '2026-12-04T18:30:00+00:00',
  created_at: '2026-12-04T18:30:05+00:00',
  ...over,
});
const invoice = (
  id: string,
  paymentId: string,
  number: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  number,
  financial_year: '2026-27',
  issue_date: '2026-12-05',
  issued_at: '2026-12-05T04:00:00+00:00',
  payment_id: paymentId,
  replaces_invoice_id: null,
  supply_type: 'intra',
  total_paise: 106082,
  taxable_paise: 89900,
  cgst_paise: 8091,
  sgst_paise: 8091,
  igst_paise: 0,
  signing_mode: 'pc_batch',
  ...over,
});
const sent = (invoiceId: string | null, creditNoteId: string | null = null) => ({
  invoice_id: invoiceId,
  credit_note_id: creditNoteId,
  status: 'sent',
  next_attempt_at: null,
  last_error: null,
  sent_at: '2026-12-05T06:00:00+00:00',
});

function listed(over: Partial<TaxDocumentRows>) {
  return restaurantTaxDocuments({
    payments: [],
    invoices: [],
    creditNotes: [],
    emails: [],
    refunds: [],
    pending: [],
    ...over,
  });
}

const ownerHref = (doc: { id: string }) => ownerDocumentHref(doc.id);
const cell = (documents: ReturnType<typeof listed>['payments'][string] | undefined) =>
  render(<PaymentInvoices documents={documents} href={ownerHref} pending="Being prepared" />);

describe('the Invoice column', () => {
  it('downloads the copy the restaurant receives with a plain download link', () => {
    const docs = listed({
      payments: [payment('p1')],
      invoices: [invoice('i1', 'p1', 'MM/2026-27/00042')],
      emails: [sent('i1')],
    });
    cell(docs.payments.p1);
    const link = screen.getByRole('link', { name: 'Download tax invoice MM/2026-27/00042 (PDF)' });
    expect(link).toHaveAttribute('href', '/admin/subscription/documents/i1');
    expect(link).toHaveAttribute('download');
    expect(link).toHaveTextContent('MM/2026-27/00042');
  });

  it('says "Being signed" while its signed copy isn’t ready, with nothing to download', () => {
    const docs = listed({
      payments: [payment('p1')],
      invoices: [invoice('i1', 'p1', 'MM/2026-27/00042')],
    });
    cell(docs.payments.p1);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('MM/2026-27/00042')).toBeInTheDocument();
    expect(screen.getByText('Being signed')).toBeInTheDocument();
  });

  it('never says "Being signed" for one signed with the signature image: its PDF is final once drawn', () => {
    const drawing = listed({
      payments: [payment('p1')],
      invoices: [invoice('i1', 'p1', 'MM/2026-27/00042', { signing_mode: 'image' })],
    });
    const { unmount } = cell(drawing.payments.p1);
    expect(screen.queryByText('Being signed')).toBeNull();
    expect(screen.getByText('Being prepared')).toBeInTheDocument();
    unmount();
    const drawn = listed({
      payments: [payment('p1')],
      invoices: [invoice('i1', 'p1', 'MM/2026-27/00042', { signing_mode: 'image' })],
      emails: [sent('i1')],
    });
    cell(drawn.payments.p1);
    expect(
      screen.getByRole('link', { name: 'Download tax invoice MM/2026-27/00042 (PDF)' }),
    ).toHaveAttribute('href', '/admin/subscription/documents/i1');
  });

  it('marks what is credited, and names the invoice that replaced a corrected one', () => {
    const first = invoice('i1', 'p1', 'MM/2026-27/00042');
    const second = invoice('i2', 'p1', 'MM/2026-27/00051', {
      issued_at: '2026-12-07T04:00:00+00:00',
      replaces_invoice_id: 'i1',
    });
    const third = invoice('i3', 'p2', 'MM/2026-27/00060');
    const note = (id: string, of: ReturnType<typeof invoice>, total: number, reason: string) => ({
      id,
      number: `CN/2026-27/0000${id.slice(-1)}`,
      issue_date: '2026-12-07',
      issued_at: '2026-12-07T04:00:00+00:00',
      invoice_id: of.id,
      invoice_number: of.number,
      payment_id: of.payment_id,
      reason,
      refund_id: null,
      total_paise: total,
      taxable_paise: 0,
      cgst_paise: 0,
      sgst_paise: 0,
      igst_paise: 0,
      signing_mode: 'pc_batch',
    });
    const docs = listed({
      payments: [payment('p1'), payment('p2')],
      invoices: [first, second, third],
      creditNotes: [note('c1', first, 106082, 'reissue'), note('c2', third, 30000, 'refund')],
      emails: [sent('i1'), sent('i2'), sent('i3')],
    });
    const { unmount } = cell(docs.payments.p1);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('MM/2026-27/00042');
    expect(items[0]).toHaveTextContent('Credited');
    expect(items[0]).toHaveTextContent('Replaced by MM/2026-27/00051');
    expect(items[1]).toHaveTextContent('MM/2026-27/00051');
    expect(items[1]).not.toHaveTextContent('Credited');
    unmount();
    cell(docs.payments.p2);
    expect(screen.getByText('Partly credited')).toBeInTheDocument();
  });

  it('has a dash for money from before GST invoices, and words for one still to be issued', () => {
    const docs = listed({
      payments: [payment('p1', { before_tax_invoices: true, source: 'manual' }), payment('p2')],
      pending: [
        { kind: 'invoice', payment_id: 'p2', error: 'SERIES_FULL (MM/2026-27)', hold: null },
      ],
    });
    const { unmount } = cell(docs.payments.p1);
    expect(screen.getByText('—')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('No tax invoice')).toHaveClass('sr-only');
    unmount();
    cell(docs.payments.p2);
    expect(screen.getByText('Being prepared')).toBeInTheDocument();
    // The owner never sees the database's error.
    expect(screen.queryByText(/SERIES_FULL/)).toBeNull();
  });
});

describe('the Credit notes table', () => {
  it('lists each with its download, day, invoice, reason in the PDF’s words, and amount', () => {
    const inv = invoice('i1', 'p1', 'MM/2026-27/00042');
    const docs = listed({
      payments: [payment('p1')],
      invoices: [inv],
      creditNotes: [
        {
          id: 'c1',
          number: 'CN/2026-27/00003',
          issue_date: '2026-12-06',
          issued_at: '2026-12-06T04:00:00+00:00',
          invoice_id: 'i1',
          invoice_number: inv.number,
          payment_id: 'p1',
          reason: 'refund',
          refund_id: 'r1',
          total_paise: 30000,
          taxable_paise: 25424,
          cgst_paise: 2288,
          sgst_paise: 2288,
          igst_paise: 0,
          signing_mode: 'pc_batch',
        },
      ],
      emails: [sent('i1'), sent(null, 'c1')],
    });
    render(
      <CreditNotesTable
        creditNotes={docs.creditNotes}
        href={ownerHref}
        formatDay={(day) => `day ${day}`}
      />,
    );
    const table = screen.getByRole('table', { name: 'Credit notes' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((th) => th.textContent),
    ).toEqual(['Number', 'Date', 'Against invoice', 'Reason', 'Amount']);
    const link = within(table).getByRole('link', {
      name: 'Download credit note CN/2026-27/00003 (PDF)',
    });
    expect(link).toHaveAttribute('href', '/admin/subscription/documents/c1');
    expect(link).toHaveAttribute('download');
    const row = within(table).getAllByRole('row')[1]!;
    expect(row).toHaveTextContent('day 2026-12-06');
    expect(row).toHaveTextContent('MM/2026-27/00042');
    expect(row).toHaveTextContent('Refund of the payment');
    expect(row).toHaveTextContent('₹300.00');
  });
});

describe('checkout without billing details', () => {
  const plans: CheckoutPlan[] = [
    {
      code: 'growth',
      name: 'Growth',
      monthlyPaise: 89900,
      yearlyPaise: 899000,
      cycles: ['monthly'],
      maxTables: null,
      maxStaff: null,
      features: Object.fromEntries(FEATURE_KEYS.map((key) => [key, false])) as Record<
        FeatureKey,
        boolean
      >,
    },
  ];

  beforeEach(() => vi.mocked(startSubscription).mockReset());

  it('says to add them first, with a link to them, and can’t start', () => {
    render(
      <AutopayPanel
        plans={plans}
        canSubscribe
        cancel={null}
        firstPayment="The first payment is on 18 Dec 2026, when your free trial ends."
        billingDetailsHref="#section-billing-details"
      />,
    );
    const link = screen.getByRole('link', { name: 'Add billing details first' });
    expect(link).toHaveAttribute('href', '#section-billing-details');
    expect(link.parentElement).toHaveTextContent('your GST invoice is made out to them');
    const subscribe = screen.getByRole('button', { name: 'Subscribe to Growth' });
    expect(subscribe).toBeDisabled();
    expect(subscribe).toHaveAccessibleDescription(/Add billing details first/);
    fireEvent.click(subscribe);
    expect(startSubscription).not.toHaveBeenCalled();
  });

  it('starts as before once they are saved', () => {
    render(
      <AutopayPanel
        plans={plans}
        canSubscribe
        cancel={null}
        firstPayment=""
        billingDetailsHref={null}
      />,
    );
    expect(screen.queryByRole('link', { name: 'Add billing details first' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Subscribe to Growth' })).toBeEnabled();
  });
});
