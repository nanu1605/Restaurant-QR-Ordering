// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  billingDetailsHref,
  billingDetailsSummary,
  receivedOnAnotherDay,
  TeamCreditNotes,
  TeamInvoiceCell,
} from '@/features/invoices/components/team-invoices';
import {
  restaurantTaxDocuments,
  type TaxDocumentRows,
} from '@/features/invoices/restaurant-documents';

// A restaurant's invoicing on its Billing tab, for the team members who see money
// (docs/DECISIONS.md SA-105, SA-107, SA-109, SA-110).

vi.mock('@/features/invoices/actions', () => ({
  creditTaxInvoiceInError: vi.fn(),
  platformSaveBillingDetails: vi.fn(),
  recordRefund: vi.fn(),
  reissueTaxInvoice: vi.fn(),
  saveBillingDetails: vi.fn(),
  sendTaxDocumentAgain: vi.fn(),
}));

const NOW = new Date('2026-12-05T06:00:00Z');

function listed(over: Partial<TaxDocumentRows>) {
  return restaurantTaxDocuments(
    {
      payments: [],
      invoices: [],
      creditNotes: [],
      emails: [],
      refunds: [],
      pending: [],
      ...over,
    },
    NOW,
  );
}

const payment = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  source: 'manual',
  amount_paise: 58882,
  before_tax_invoices: false,
  paid_at: '2026-12-04T18:30:00+00:00',
  created_at: '2026-12-05T04:00:00+00:00',
  ...over,
});
const invoice = (id: string, paymentId: string, number: string) => ({
  id,
  number,
  financial_year: '2026-27',
  issue_date: '2026-12-05',
  issued_at: '2026-12-05T04:00:01+00:00',
  payment_id: paymentId,
  replaces_invoice_id: null,
  supply_type: 'intra',
  total_paise: 58882,
  taxable_paise: 49900,
  cgst_paise: 4491,
  sgst_paise: 4491,
  igst_paise: 0,
  signing_mode: 'pc_batch',
});
const email = (over: Record<string, unknown>) => ({
  invoice_id: null,
  credit_note_id: null,
  status: 'sent',
  next_attempt_at: null,
  last_error: null,
  sent_at: '2026-12-05T05:30:00+00:00',
  ...over,
});

function cell(documents: ReturnType<typeof listed>['payments'][string] | undefined) {
  return render(
    <TeamInvoiceCell
      documents={documents}
      canRecord
      billingDetails="Sample Kitchen Private Limited, unregistered, Madhya Pradesh (23)"
      restaurantId="r1"
      today="2026-12-05"
    />,
  );
}

describe('the team’s Invoice cell', () => {
  it('links the copy the restaurant receives, says how its email went, and offers its tools', () => {
    const docs = listed({
      payments: [payment('p1')],
      invoices: [invoice('i1', 'p1', 'MM/2026-27/00042')],
      emails: [email({ invoice_id: 'i1' })],
    });
    cell(docs.payments.p1);
    expect(
      screen.getByRole('link', { name: 'Download tax invoice MM/2026-27/00042 (PDF)' }),
    ).toHaveAttribute('href', '/super/money/documents/i1?variant=signed');
    expect(screen.getByText('Email:').parentElement).toHaveTextContent(/Email:Sent5 Dec 2026/);
    expect(screen.getByRole('button', { name: 'Manage MM/2026-27/00042' })).toBeInTheDocument();
  });

  it('words an email that failed, with its last error, and one still to go', () => {
    const docs = listed({
      payments: [payment('p1'), payment('p2')],
      invoices: [invoice('i1', 'p1', 'MM/2026-27/00042'), invoice('i2', 'p2', 'MM/2026-27/00043')],
      emails: [
        email({ invoice_id: 'i1', status: 'refused', sent_at: null, last_error: 'Invalid `to`' }),
        email({
          invoice_id: 'i2',
          status: 'pending',
          sent_at: null,
          next_attempt_at: '2026-12-05T07:00:00+00:00',
        }),
      ],
    });
    const { unmount } = cell(docs.payments.p1);
    expect(screen.getByText('Refused')).toBeInTheDocument();
    expect(screen.getByText('Invalid `to`')).toBeInTheDocument();
    unmount();
    cell(docs.payments.p2);
    expect(screen.getByText('Waiting')).toBeInTheDocument();
    expect(screen.getByText(/^next try 5 Dec 2026/)).toBeInTheDocument();
  });

  it('says why a payment has none, and what its refunds’ credit notes are waiting for', () => {
    const docs = listed({
      payments: [
        payment('p1', { before_tax_invoices: true }),
        payment('p2', { source: 'razorpay' }),
      ],
      pending: [
        { kind: 'credit_note', payment_id: 'p1', error: 'NO_TAX_INVOICE', hold: 'no_tax_invoice' },
        { kind: 'invoice', payment_id: 'p2', error: 'SERIES_FULL (MM/2026-27)', hold: null },
      ],
    });
    const { unmount } = cell(docs.payments.p1);
    expect(
      screen.getByText('None: paid before GST invoices began (invoiced by hand)'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'A refund has no credit note: Paid before GST invoices began, so there is no MM invoice to credit. Ask the CA.',
      ),
    ).toBeInTheDocument();
    // Its refund by hand can still be recorded.
    expect(screen.getByRole('button', { name: 'Manage this payment' })).toBeInTheDocument();
    unmount();
    cell(docs.payments.p2);
    expect(screen.getByText('Not issued yet: tried again by itself')).toBeInTheDocument();
    expect(
      screen.getByText(
        'The MM/2026-27 series has used all 99,999 numbers. Contact the developer to add a series.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/SERIES_FULL/)).toBeNull();
    // A Razorpay payment without an invoice has nothing to record here.
    expect(screen.queryByRole('button', { name: /^Manage/ })).toBeNull();
  });
});

describe('the team’s credit notes', () => {
  it('add each one’s email and tools, and are left out while there are none', () => {
    const inv = invoice('i1', 'p1', 'MM/2026-27/00042');
    const docs = listed({
      payments: [payment('p1')],
      invoices: [inv],
      creditNotes: [
        {
          id: 'c1',
          number: 'CN/2026-27/00009',
          issue_date: '2026-12-06',
          issued_at: '2026-12-06T04:00:00+00:00',
          invoice_id: 'i1',
          invoice_number: inv.number,
          payment_id: 'p1',
          reason: 'invoice_error',
          refund_id: null,
          total_paise: 58882,
          taxable_paise: 49900,
          cgst_paise: 4491,
          sgst_paise: 4491,
          igst_paise: 0,
          signing_mode: 'pc_batch',
        },
      ],
    });
    render(<TeamCreditNotes creditNotes={docs.creditNotes} canRecord />);
    const table = screen.getByRole('table', { name: 'Credit notes' });
    expect(within(table).getAllByRole('columnheader').at(-1)).toHaveTextContent('Email');
    const row = within(table).getAllByRole('row')[1]!;
    expect(row).toHaveTextContent('CN/2026-27/00009');
    expect(row).toHaveTextContent('Being signed');
    expect(row).toHaveTextContent('Invoice issued in error');
    expect(row).toHaveTextContent('Email: goes once the restaurant’s copy is ready');
    expect(
      within(row).getByRole('button', { name: 'Manage CN/2026-27/00009' }),
    ).toBeInTheDocument();

    const { container } = render(<TeamCreditNotes creditNotes={[]} canRecord />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('billing details on the team’s page', () => {
  it('name who a reissue is made out to, and where to add them', () => {
    expect(billingDetailsSummary(null)).toBeNull();
    expect(
      billingDetailsSummary({
        restaurantId: 'r1',
        legalName: 'Sample Foods LLP',
        tradeName: null,
        gstin: '27AAPFU0939F1ZV',
        addressLine1: '4 Linking Road',
        addressLine2: null,
        city: 'Mumbai',
        stateCode: '27',
        pincode: '400050',
        isSez: false,
        updatedAt: '2026-12-04T06:30:00+00:00',
      }),
    ).toBe('Sample Foods LLP, GSTIN 27AAPFU0939F1ZV, Maharashtra (27)');
    expect(billingDetailsHref('r1')).toBe('/super/restaurants/r1/billing#section-billing-details');
  });
});

describe('the day money came in, on the team’s Payments', () => {
  it('is named when it isn’t the India day the payment was recorded', () => {
    // Received on 20 Nov, recorded on 4 Dec: the day typed shows.
    expect(receivedOnAnotherDay('2026-11-19T18:30:00+00:00', '2026-12-04T06:00:00+00:00')).toBe(
      '2026-11-20',
    );
    // The same India day (paid online at 23:00 India, recorded a minute on): nothing more to say.
    expect(
      receivedOnAnotherDay('2026-12-04T17:30:00+00:00', '2026-12-04T17:31:00+00:00'),
    ).toBeNull();
    // Across India's midnight it is another day, though UTC's date is the same.
    expect(receivedOnAnotherDay('2026-12-04T18:00:00+00:00', '2026-12-04T19:00:00+00:00')).toBe(
      '2026-12-04',
    );
  });
});
