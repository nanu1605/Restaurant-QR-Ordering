// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { BILLING_DETAILS_FIRST } from '@/features/invoices/billing-details';
import {
  EMAILS_FAILING_PATH,
  invoiceReviewHref,
  parseTaxDocumentHealth,
  reviewReasonText,
  SIGNING_PATH,
  summaryLine,
  taxDocumentHealthRows,
  taxDocumentSeriesRows,
} from '@/features/invoices/attention';
import {
  PENDING_LISTS,
  PENDING_PATH,
  readPendingFilters,
} from '@/features/invoices/pending-documents';
import { readRegisterFilters, REGISTER_PATH } from '@/features/invoices/register-list';
import { NeedsAttention } from '@/features/platform/components/needs-attention';
import { digestEmail, parseDigest, type Digest } from '@/features/platform/digest';
import {
  ATTENTION_GROUPS,
  attentionGroupLabel,
  parseAttention,
  SUMMARY_GROUPS,
  type AttentionSummary,
} from '@/features/platform/home';
import { formatDateTime, RAZORPAY_FINDING_KINDS } from '@/features/platform/platform';
import { FINDINGS_PATH, readFindingFilters } from '@/features/platform/razorpay-findings';
import { GstInvoicesSection } from '@/features/system/components/system-sections';

// GST invoice work on Home, System health and the daily digest (docs/DECISIONS.md SA-101, SA-105,
// SA-108 to SA-111): what private.tax_document_health() counts, in words, each kind with the page
// that lists it; whether signing is late; the digest's lines, counts only.

vi.mock('@/features/platform/actions', () => ({
  addNote: vi.fn(),
  cancelRestaurantAutopay: vi.fn(),
  changePlan: vi.fn(),
  editNote: vi.fn(),
  extendTrial: vi.fn(),
  pinNote: vi.fn(),
  recordManualPayment: vi.fn(),
  resetOwnerPassword: vi.fn(),
  sendPaymentLink: vi.fn(),
  snoozeAttention: vi.fn(),
  suspendRestaurant: vi.fn(),
  syncRazorpay: vi.fn(),
  unsuspendRestaurant: vi.fn(),
}));
vi.mock('@/features/support/access-actions', () => ({ startSupportSession: vi.fn() }));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const NOW = new Date('2026-12-20T06:30:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const RESTAURANT = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';
const INVOICE = '0b6c1f2e-8a54-4a43-9a33-3c5e2a6f7d10';

const summary = (what: string, count: number, more: Partial<AttentionSummary> = {}) => ({
  what,
  count,
  oldest_at: null,
  ...more,
});

describe('a summary in words', () => {
  it('says how many wait to be signed, since when, and that signing is late after 2 days', () => {
    const onTime = summaryLine(summary('to_sign', 4, { oldest_at: ago(2 * DAY) }), NOW);
    expect(onTime).toEqual({
      title: 'Invoices and credit notes to sign',
      details: ['4 waiting', `the oldest issued ${formatDateTime(ago(2 * DAY))}`],
      page: { href: SIGNING_PATH, name: 'To sign' },
      overdue: false,
      digest: 'Invoices and credit notes to sign: 4',
    });
    const late = summaryLine(summary('to_sign', 4, { oldest_at: ago(2 * DAY + 60_000) }), NOW);
    expect(late.overdue).toBe(true);
    expect(late.details.at(-1)).toBe('Sign each within 2 days of its issue.');
    expect(late.digest).toBe('Invoices and credit notes to sign: 4, the oldest overdue');
    // Since when may be missing: it still reads.
    expect(summaryLine(summary('to_sign', 1, { oldest_at: undefined }), NOW).details).toEqual([
      '1 waiting',
    ]);
  });

  it('words every kind, with the page that lists it', () => {
    const lines = Object.fromEntries(
      [
        summary('emails_failing', 2, { oldest_at: ago(DAY) }),
        summary('pdfs_waiting', 1, { oldest_at: ago(DAY) }),
        summary('remote_to_sign', 3),
        summary('invoices', 2, { oldest_at: ago(DAY), unissued: 1 }),
        summary('credit_notes', 1),
        summary('held', 2),
        summary('refunds', 1),
        summary('unrecorded_payment', 1),
        summary('unrecorded_refund', 2),
        summary('unmatched_refund', 1),
        summary('paid_count_gap', 1),
      ].map((item) => [item.what, summaryLine(item, NOW)]),
    );
    expect(lines.emails_failing).toMatchObject({
      title: 'Invoice and credit note emails not delivered',
      details: [
        '2 emails refused, failed or with no one to send to',
        `since ${formatDateTime(ago(DAY))}`,
        'Send each again, or deliver its PDF another way.',
      ],
      page: { href: `${REGISTER_PATH}?month=all&email=failing`, name: 'the GST register' },
    });
    expect(lines.pdfs_waiting!.details).toContain(
      'The tax documents job can’t draw them: ask the developer.',
    );
    expect(lines.remote_to_sign!.details).toEqual([
      '3 documents',
      'No signing service is set up, so nothing signs them: ask the developer.',
    ]);
    // Once a service is set up, the same count means it hasn't signed them yet.
    expect(summaryLine(summary('remote_to_sign', 3), NOW, true).details).toEqual([
      '3 documents',
      'The signing service hasn’t signed them yet: if they stay, ask the developer.',
    ]);
    expect(lines.invoices!.details).toEqual([
      '2 payments',
      `the oldest waiting since ${formatDateTime(ago(DAY))}`,
      '1 with no try queued: ask the developer.',
    ]);
    expect(summaryLine(summary('invoices', 2), NOW).details.at(-1)).toBe(
      'Each is tried again by itself.',
    );
    expect(lines.held).toMatchObject({
      title: 'Credit notes held for the CA',
      digest: 'Credit notes held for the CA: 2 in the last 7 days',
    });
    expect(
      Object.values(lines).map((line) => [
        line.title,
        line.page?.href,
        line.page?.name,
        line.digest,
      ]),
    ).toEqual([
      [
        'Invoice and credit note emails not delivered',
        EMAILS_FAILING_PATH,
        'the GST register',
        'Invoice and credit note emails not delivered: 2',
      ],
      [
        'Invoice and credit note PDFs not drawn',
        SIGNING_PATH,
        'To sign',
        'Invoice and credit note PDFs not drawn: 1',
      ],
      [
        'Waiting for a signing service',
        SIGNING_PATH,
        'To sign',
        'Waiting for a signing service: 3',
      ],
      [
        'Tax invoices not issued',
        '/super/money/pending?list=invoices',
        'Pending and held',
        'Tax invoices not issued: 2',
      ],
      [
        'Credit notes waiting',
        '/super/money/pending?list=credit_notes',
        'Pending and held',
        'Credit notes waiting: 1',
      ],
      [
        'Credit notes held for the CA',
        '/super/money/pending?list=held',
        'Pending and held',
        'Credit notes held for the CA: 2 in the last 7 days',
      ],
      [
        'Refunds with no credit note',
        '/super/money/pending?list=refunds',
        'Pending and held',
        'Refunds with no credit note: 1',
      ],
      [
        'Razorpay payments not recorded',
        '/super/money/razorpay?kind=unrecorded_payment',
        'Razorpay check',
        'Razorpay payments not recorded: 1',
      ],
      [
        'Razorpay refunds not recorded',
        '/super/money/razorpay?kind=unrecorded_refund',
        'Razorpay check',
        'Razorpay refunds not recorded: 2',
      ],
      [
        'Razorpay refunds matching no payment',
        '/super/money/razorpay?kind=unmatched_refund',
        'Razorpay check',
        'Razorpay refunds matching no payment: 1',
      ],
      [
        'Autopays with charges not recorded',
        '/super/money/razorpay?kind=paid_count_gap',
        'Razorpay check',
        'Autopays with charges not recorded: 1',
      ],
    ]);
  });

  it('names a series running out by its numbers, with no page to open', () => {
    expect(
      summaryLine(summary('series', 90_000, { kind: 'invoice', financial_year: '2026-27' }), NOW),
    ).toEqual({
      title: 'MM/2026-27 numbers running out',
      details: ['90,000 of 99,999 used', 'Ask the developer before the series is full.'],
      page: null,
      overdue: false,
      digest: 'MM/2026-27 numbers running out: 90,000 of 99,999 used',
    });
    expect(
      summaryLine(
        summary('series', 91_234, { kind: 'credit_note', financial_year: '2026-27' }),
        NOW,
      ).title,
    ).toBe('CN/2026-27 numbers running out');
  });

  it('reads a kind it doesn’t know as its name and count', () => {
    expect(summaryLine(summary('something_new', 3), NOW)).toEqual({
      title: 'something_new',
      details: ['3'],
      page: null,
      overdue: false,
      digest: 'something_new: 3',
    });
  });

  it('opens the very list each page reads from its link', () => {
    const params = (href: string) =>
      Object.fromEntries(new URL(href, 'http://x.test').searchParams);
    for (const list of PENDING_LISTS) {
      const line = summaryLine(summary(list, 1), NOW);
      expect(line.page?.href.startsWith(`${PENDING_PATH}?`)).toBe(true);
      expect(readPendingFilters(params(line.page!.href)).list).toBe(list);
    }
    for (const kind of RAZORPAY_FINDING_KINDS) {
      const line = summaryLine(summary(kind, 1), NOW);
      expect(line.page?.href.startsWith(`${FINDINGS_PATH}?`)).toBe(true);
      expect(readFindingFilters(params(line.page!.href)).kind).toBe(kind);
    }
    expect(readRegisterFilters(params(EMAILS_FAILING_PATH), '2026-12-20')).toMatchObject({
      month: 'all',
      email: 'failing',
    });
  });

  it('says why an invoice is to review, and where it is corrected', () => {
    expect(reviewReasonText(['no_billing_details'])).toBe('Needs review (no billing details)');
    expect(reviewReasonText(['no_billing_details', 'text_replaced'])).toBe(
      'Needs review (no billing details, letters replaced)',
    );
    expect(invoiceReviewHref(RESTAURANT)).toBe(
      `/super/restaurants/${RESTAURANT}/billing#section-billing-details`,
    );
  });
});

const ATTENTION = {
  total: 5,
  inactive_days: 7,
  groups: [
    {
      group: 'razorpay',
      count: 1,
      items: [{ key: 'razorpay:unrecorded_payment', data: summary('unrecorded_payment', 2) }],
    },
    {
      group: 'tax_documents',
      count: 2,
      items: [
        {
          key: 'tax_documents:to_sign',
          data: summary('to_sign', 4, { oldest_at: ago(3 * DAY) }),
        },
        {
          key: 'tax_documents:series_invoice',
          // A key the database didn't give: since when.
          data: { what: 'series', count: 90_000, kind: 'invoice', financial_year: '2026-27' },
        },
      ],
    },
    {
      group: 'tax_documents_pending',
      count: 1,
      items: [{ key: 'tax_documents_pending:held', data: summary('held', 1) }],
    },
    {
      group: 'invoice_review',
      count: 1,
      items: [
        {
          key: `invoice_review:${INVOICE}`,
          data: {
            invoice_id: INVOICE,
            number: 'MM/2026-27/00012',
            restaurant_id: RESTAURANT,
            name: 'Sample Kitchen',
            issued_at: ago(DAY),
            review_reasons: ['no_billing_details'],
          },
        },
      ],
    },
  ],
};

describe('Needs attention', () => {
  it('reads the new groups, a key missing or not', () => {
    const attention = parseAttention(ATTENTION);
    expect(attention.groups.map((group) => group.group)).toEqual([
      'razorpay',
      'tax_documents',
      'tax_documents_pending',
      'invoice_review',
    ]);
    // After the money groups, before the leads.
    expect(ATTENTION_GROUPS.slice(2, 8)).toEqual([
      'needs_payment',
      'razorpay',
      'tax_documents',
      'tax_documents_pending',
      'invoice_review',
      'new_leads',
    ]);
    expect(SUMMARY_GROUPS.map((group) => attentionGroupLabel(group, 7))).toEqual([
      'Razorpay money not recorded',
      'GST invoices and credit notes',
      'Invoices and credit notes not issued',
    ]);
  });

  it('shows each summary with what to do and the page to open, and each invoice to review', () => {
    render(
      <NeedsAttention attention={parseAttention(ATTENTION)} linkDefaults={() => null} now={NOW} />,
    );
    const documents = screen.getByRole('region', { name: 'GST invoices and credit notes (2)' });
    const toSign = within(documents)
      .getAllByRole('listitem')
      .find((item) => item.textContent?.includes('Invoices and credit notes to sign'))!;
    // Late, in words, not by colour alone.
    expect(within(toSign).getByText('Overdue')).toBeInTheDocument();
    expect(toSign).toHaveTextContent('4 waiting');
    expect(
      within(toSign).getByRole('link', { name: 'Open To sign: invoices and credit notes to sign' }),
    ).toHaveAttribute('href', SIGNING_PATH);
    expect(
      within(toSign).getByRole('button', { name: 'Snooze Invoices and credit notes to sign' }),
    ).toBeInTheDocument();

    // A series running out has nothing to open, only words and a snooze.
    const series = within(documents)
      .getAllByRole('listitem')
      .find((item) => item.textContent?.includes('MM/2026-27 numbers running out'))!;
    expect(within(series).queryByRole('link')).toBeNull();
    expect(series).toHaveTextContent('90,000 of 99,999 used');

    const razorpay = screen.getByRole('region', { name: 'Razorpay money not recorded (1)' });
    expect(
      within(razorpay).getByRole('link', {
        name: 'Open Razorpay check: razorpay payments not recorded',
      }),
    ).toHaveAttribute('href', '/super/money/razorpay?kind=unrecorded_payment');
    const held = screen.getByRole('region', { name: 'Invoices and credit notes not issued (1)' });
    expect(held).toHaveTextContent('1 refund held in the last 7 days');
    expect(within(held).getByRole('link', { name: /^Open Pending and held/ })).toHaveAttribute(
      'href',
      '/super/money/pending?list=held',
    );

    const review = screen.getByRole('region', {
      name: 'Invoices made out without billing details (1)',
    });
    expect(within(review).getByRole('link', { name: 'Sample Kitchen' })).toHaveAttribute(
      'href',
      `/super/restaurants/${RESTAURANT}`,
    );
    expect(review).toHaveTextContent('Tax invoice MM/2026-27/00012, issued');
    expect(review).toHaveTextContent('Needs review (no billing details)');
    expect(review).toHaveTextContent('Add or check its billing details, then Correct and reissue');
    expect(
      within(review).getByRole('link', { name: 'Open billing: Sample Kitchen' }),
    ).toHaveAttribute('href', invoiceReviewHref(RESTAURANT));
    expect(
      within(review).getByRole('button', { name: 'Snooze Sample Kitchen, MM/2026-27/00012' }),
    ).toBeInTheDocument();
  });

  it('shows signing on time without the badge', () => {
    render(
      <NeedsAttention
        attention={parseAttention({
          total: 1,
          inactive_days: 7,
          groups: [
            {
              group: 'tax_documents',
              count: 1,
              items: [
                {
                  key: 'tax_documents:to_sign',
                  data: summary('to_sign', 1, { oldest_at: ago(DAY) }),
                },
              ],
            },
          ],
        })}
        linkDefaults={() => null}
        now={NOW}
      />,
    );
    expect(screen.getByText('Invoices and credit notes to sign')).toBeInTheDocument();
    expect(screen.queryByText('Overdue')).toBeNull();
  });
});

describe('Needs attention’s GST groups, more than fit', () => {
  it('say how many the rows leave out, oldest first for the invoices to review', () => {
    const review = (n: number) => ({
      key: `invoice_review:${n}`,
      data: {
        invoice_id: `00000000-0000-4000-8000-00000000000${n}`,
        number: `MM/2026-27/0001${n}`,
        restaurant_id: RESTAURANT,
        name: `Sample Kitchen ${n}`,
        issued_at: ago(DAY * (10 - n)),
        review_reasons: ['no_billing_details'],
      },
    });
    render(
      <NeedsAttention
        attention={parseAttention({
          total: 9,
          inactive_days: 7,
          groups: [
            { group: 'invoice_review', count: 8, items: [1, 2, 3, 4, 5].map(review) },
            {
              group: 'razorpay',
              count: 1,
              items: [{ key: 'razorpay:unmatched_refund:2', data: summary('unmatched_refund', 2) }],
            },
          ],
        })}
        linkDefaults={() => null}
        now={NOW}
      />,
    );
    const group = screen.getByRole('region', {
      name: 'Invoices made out without billing details (8)',
    });
    expect(within(group).getAllByRole('listitem')).toHaveLength(5);
    expect(group).toHaveTextContent('Showing the oldest 5 of 8.');
    // All of a group shown: nothing more to say.
    const razorpay = screen.getByRole('region', { name: 'Razorpay money not recorded (1)' });
    expect(razorpay).not.toHaveTextContent('Showing');
    // Its ₹ is drawn in the system font (W-14), as the Razorpay check page draws it.
    const rupee = within(razorpay).getByText('₹');
    expect(rupee).toHaveClass('[font-family:system-ui,sans-serif]');
    expect(razorpay).toHaveTextContent('2 refunds over ₹10, a day old or more');
  });
});

// A restaurant whose payment failed: Home's row records a payment for it.
const DUES_ROW = {
  restaurant_id: RESTAURANT,
  name: 'Sample Kitchen',
  slug: 'sample-kitchen',
  city: 'Indore',
  phone: null,
  plan_code: 'growth',
  plan_name: 'Growth',
  billing_cycle: 'monthly',
  status: 'past_due',
  source: 'manual',
  state: 'payment_failed',
  trial_ends_at: null,
  current_period_end: ago(DAY),
  grace_until: new Date(NOW.getTime() + 3 * DAY).toISOString(),
  restriction_at: null,
  access_reason: null,
  razorpay_status: null,
  autopay: false,
  renewal_kind: 'needs_payment',
  due_paise: 106082,
  last_reminder_kind: null,
  last_reminder_at: null,
};

describe('Home’s payment forms', () => {
  const attention = parseAttention({
    total: 1,
    inactive_days: 7,
    groups: [
      {
        group: 'payment_failed',
        count: 1,
        items: [{ key: `payment_failed:${RESTAURANT}`, data: DUES_ROW }],
      },
    ],
  });

  it('ask for the restaurant’s billing details up front when it has none, as Dues does', async () => {
    const invoicing = vi.fn(() => ({ billingDetails: false, taxInvoicesFrom: '2026-12-17' }));
    render(
      <NeedsAttention
        attention={attention}
        linkDefaults={() => null}
        invoicing={invoicing}
        now={NOW}
      />,
    );
    expect(invoicing).toHaveBeenCalledWith(RESTAURANT);
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    const dialog = await screen.findByRole('dialog', {
      name: 'Record payment for Sample Kitchen',
    });
    expect(dialog).toHaveTextContent(BILLING_DETAILS_FIRST.team);
    expect(within(dialog).getByRole('link', { name: 'Add billing details' })).toHaveAttribute(
      'href',
      `/super/restaurants/${RESTAURANT}/billing#section-billing-details`,
    );
  });

  it('go straight to the form when it has them, or when nobody said', async () => {
    render(<NeedsAttention attention={attention} linkDefaults={() => null} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    const dialog = await screen.findByRole('dialog', {
      name: 'Record payment for Sample Kitchen',
    });
    expect(within(dialog).getByLabelText('Amount received, with GST (₹)')).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent(BILLING_DETAILS_FIRST.team);
  });
});

const DIGEST: Digest = {
  day: '2026-12-19',
  states: { mrr_paise: 4218000, paid: 38, trial: 9, payment_failed: 3 },
  collected: { base_paise: 6124000, gst_paise: 1102320, count: 7 },
  signups: 1,
  onboarded: 2,
  leads: 3,
  usage: { gmv_paise: 31000000, orders: 1204 },
  attention: {
    total: 7,
    inactive_days: 14,
    groups: [
      { group: 'payment_failed', count: 1 },
      {
        group: 'razorpay',
        count: 1,
        items: [summary('unrecorded_payment', 2)],
      },
      {
        group: 'tax_documents',
        count: 2,
        items: [
          summary('to_sign', 4, { oldest_at: ago(3 * DAY) }),
          summary('emails_failing', 1, { oldest_at: ago(DAY) }),
        ],
      },
      // A summary group the database sent without its summaries: its count, as any group.
      { group: 'tax_documents_pending', count: 1 },
      { group: 'invoice_review', count: 2 },
    ],
  },
  recipients: ['support@menumesh.in'],
};

describe('the daily digest', () => {
  it('gives each summary a line, counts only, in its group’s place', () => {
    const email = digestEmail(DIGEST, 'https://menumesh.in', NOW);
    const lines = email.text.split('\n').filter((line) => line.startsWith('- '));
    expect(lines).toEqual([
      '- Payment failed: 1',
      '- Razorpay payments not recorded: 2',
      '- Invoices and credit notes to sign: 4, the oldest overdue',
      '- Invoice and credit note emails not delivered: 1',
      '- Invoices and credit notes not issued: 1',
      '- Invoices made out without billing details: 2',
    ]);
    expect(email.html).toContain(
      '<li>Invoices and credit notes to sign: 4, the oldest overdue</li>',
    );
    expect(email.subject).toBe('MenuMesh on 19 Dec 2026: 7 things need attention');
  });

  it('reads what platform_digest gives, summaries and all', () => {
    const parsed = parseDigest({
      ...DIGEST,
      attention: {
        ...DIGEST.attention,
        groups: [
          {
            group: 'tax_documents_pending',
            count: 1,
            items: [{ what: 'invoices', count: 1, oldest_at: ago(DAY), unissued: 0 }],
          },
        ],
      },
    });
    expect(digestEmail(parsed, 'https://menumesh.in', NOW).text).toContain(
      '- Tax invoices not issued: 1',
    );
  });
});

describe('System health’s GST invoices', () => {
  it('reads a health with keys missing as nothing waiting', () => {
    const rows = taxDocumentHealthRows(parseTaxDocumentHealth({}), NOW);
    expect(rows.map((row) => [row.key, row.status, row.tone])).toEqual([
      ['to_sign', 'None', 'ok'],
      ['remote_to_sign', 'None', 'ok'],
      ['pdfs_waiting', 'None', 'ok'],
      ['emails_failing', 'None', 'ok'],
      ['invoices', 'None', 'ok'],
      ['credit_notes', 'None', 'ok'],
      ['held', 'None', 'ok'],
      ['refunds', 'None', 'ok'],
      ['needs_review', 'None', 'ok'],
      ['unrecorded_payment', 'None', 'ok'],
      ['unrecorded_refund', 'None', 'ok'],
      ['unmatched_refund', 'None', 'ok'],
      ['paid_count_gap', 'None', 'ok'],
    ]);
    expect(taxDocumentSeriesRows(parseTaxDocumentHealth({}))).toEqual([]);
  });

  it('maps every count, with its oldest, whether signing is late, and notes', () => {
    const health = parseTaxDocumentHealth({
      to_sign: 4,
      oldest_to_sign_at: ago(3 * DAY),
      signing_overdue: true,
      pdfs_waiting: 2,
      oldest_pdf_waiting_at: ago(10 * 60 * 1000),
      emails_failing: 1,
      oldest_email_failing_at: ago(DAY),
      pending: 1,
      unissued: 1,
      oldest_pending_at: ago(2 * DAY),
      refunds_held: 2,
      refunds_withheld: 1,
      refunds_held_recent: 1,
      needs_review: 1,
      oldest_needs_review_at: ago(DAY),
      razorpay_unrecorded: 3,
      series: [
        { kind: 'invoice', financial_year: '2026-27', last_seq: 90_123, near_full: true },
        { kind: 'credit_note', financial_year: '2026-27', last_seq: 12, near_full: false },
      ],
    });
    const rows = Object.fromEntries(
      taxDocumentHealthRows(health, NOW).map((row) => [row.key, row]),
    );
    expect(rows.to_sign).toMatchObject({
      title: 'Invoices and credit notes to sign',
      count: 4,
      oldestAt: ago(3 * DAY),
      status: '4, overdue',
      tone: 'bad',
      page: { href: SIGNING_PATH, name: 'To sign' },
    });
    // Not drawn for 10 minutes isn't news on Home yet; Health counts it all the same.
    expect(rows.pdfs_waiting).toMatchObject({ status: '2', tone: 'warn' });
    expect(rows.invoices).toMatchObject({
      count: 2,
      oldestAt: ago(2 * DAY),
      note: '1 with no try queued',
    });
    expect(rows.held).toMatchObject({
      title: 'Credit notes held for the CA',
      count: 3,
      note: '1 past the 30 November limit; 1 in the last 7 days',
    });
    expect(rows.needs_review).toMatchObject({
      title: 'Invoices made out without billing details',
      count: 1,
      page: { href: '/super#attention-invoice_review', name: 'Home' },
    });
    expect(rows.unrecorded_payment).toMatchObject({ status: '3', tone: 'warn' });
    expect(rows.credit_notes).toMatchObject({ status: 'None', oldestAt: null, note: null });
    expect(taxDocumentSeriesRows(health)).toEqual([
      { name: 'MM/2026-27', used: 90_123, nearFull: true },
      { name: 'CN/2026-27', used: 12, nearFull: false },
    ]);
  });

  it('shows each check with its page, in words, and the number series', () => {
    render(
      <GstInvoicesSection
        health={parseTaxDocumentHealth({
          to_sign: 4,
          oldest_to_sign_at: ago(3 * DAY),
          series: [{ kind: 'invoice', financial_year: '2026-27', last_seq: 64, near_full: false }],
        })}
        now={NOW}
      />,
    );
    const section = screen.getByRole('region', { name: 'GST invoices' });
    const table = within(section).getByRole('table', { name: 'GST invoice checks' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['Check', 'Now', 'Oldest', 'Note']);
    const toSign = within(table).getByRole('row', { name: /Invoices and credit notes to sign/ });
    expect(
      within(toSign).getByRole('link', { name: 'Invoices and credit notes to sign' }),
    ).toHaveAttribute('href', SIGNING_PATH);
    expect(toSign).toHaveTextContent('4, overdue');
    expect(toSign).toHaveTextContent(formatDateTime(ago(3 * DAY)));
    const emails = within(table).getByRole('row', { name: /emails not delivered/ });
    expect(emails).toHaveTextContent('None');
    expect(within(section).getByText('MM/2026-27 numbers used')).toBeInTheDocument();
    expect(within(section).getByText('64')).toBeInTheDocument();
  });
});
