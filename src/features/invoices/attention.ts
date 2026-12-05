import { z } from 'zod';

import type { AttentionSummary } from '@/features/platform/home';
import { formatDateTime, type RazorpayFindingKind } from '@/features/platform/platform';
import { FINDINGS_PATH } from '@/features/platform/razorpay-findings';

import { SERIES_MAX, TAX_DOCUMENT_PREFIXES, type TaxDocumentKind } from './numbers';
import { PENDING_PATH, type PendingList } from './pending-documents';
import { ALL_MONTHS, flagLabel, REGISTER_PATH } from './register-list';
import { SIGNING_OVERDUE_DAYS, signingWait } from './signing';
import { REMOTE_SIGNER_CONFIGURED } from './supplier';

/**
 * GST invoice work on Home, System health and the daily digest (docs/DECISIONS.md SA-101, SA-105,
 * SA-108 to SA-111), in words: what private.tax_document_health() counts, each kind with the page
 * that lists it. Needs attention's summaries come from the database (which leaves out what is
 * zero or not news yet); System health maps the whole health itself, zeros included. Only the
 * members who see money (money.view) get either.
 */

export const SIGNING_PATH = '/super/money/signing';
/** The GST register's documents whose email was refused, failed or found no one to send to. */
export const EMAILS_FAILING_PATH = `${REGISTER_PATH}?month=${ALL_MONTHS}&email=failing`;

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/** The pages, by the name a link to them says. */
const PAGES = {
  signing: { href: SIGNING_PATH, name: 'To sign' },
  emails: { href: EMAILS_FAILING_PATH, name: 'the GST register' },
  pending: (list: PendingList) => ({
    href: `${PENDING_PATH}?list=${list}`,
    name: 'Pending and held',
  }),
  razorpay: (kind: RazorpayFindingKind) => ({
    href: `${FINDINGS_PATH}?kind=${kind}`,
    name: 'Razorpay check',
  }),
};

export type SummaryLine = {
  /** What it is, in a few words that read alone (also the digest's line). */
  title: string;
  /** How many, since when, and what to do. */
  details: string[];
  /** The page that lists them, or null when there is none. */
  page: { href: string; name: string } | null;
  /** Signing is late: the oldest waits more than SIGNING_OVERDUE_DAYS. */
  overdue: boolean;
  /** The digest's line, counts only. */
  digest: string;
};

/** A series' name as its numbers start: MM/2026-27. */
function seriesName(kind: string | null | undefined, year: string | null | undefined): string {
  const prefix = Object.hasOwn(TAX_DOCUMENT_PREFIXES, kind ?? '')
    ? TAX_DOCUMENT_PREFIXES[kind as TaxDocumentKind]
    : (kind ?? '');
  return year ? `${prefix}/${year}` : prefix;
}

/**
 * What one summary of Needs attention says (`now` decides whether signing is late). A kind this
 * app doesn't know yet reads as its name and count. `remoteSigner`: whether a signing service is
 * set up (supplier.ts REMOTE_SIGNER_CONFIGURED; none is in this release).
 */
export function summaryLine(
  item: AttentionSummary,
  now: Date,
  remoteSigner: boolean = REMOTE_SIGNER_CONFIGURED,
): SummaryLine {
  const n = item.count;
  const oldest = item.oldest_at ?? null;
  const line = (
    title: string,
    details: (string | false | null)[],
    page: SummaryLine['page'],
    digest = n.toLocaleString('en-IN'),
    overdue = false,
  ): SummaryLine => ({
    title,
    details: details.filter((detail): detail is string => Boolean(detail)),
    page,
    overdue,
    digest: `${title}: ${digest}`,
  });

  switch (item.what) {
    case 'to_sign': {
      const late = oldest ? signingWait(oldest, now).overdue : false;
      return line(
        'Invoices and credit notes to sign',
        [
          `${n.toLocaleString('en-IN')} waiting`,
          oldest && `the oldest issued ${formatDateTime(oldest)}`,
          late && `Sign each within ${SIGNING_OVERDUE_DAYS} days of its issue.`,
        ],
        PAGES.signing,
        late ? `${n.toLocaleString('en-IN')}, the oldest overdue` : undefined,
        late,
      );
    }
    case 'emails_failing':
      return line(
        'Invoice and credit note emails not delivered',
        [
          `${plural(n, 'email', 'emails')} refused, failed or with no one to send to`,
          oldest && `since ${formatDateTime(oldest)}`,
          'Send each again, or deliver its PDF another way.',
        ],
        PAGES.emails,
      );
    case 'pdfs_waiting':
      return line(
        'Invoice and credit note PDFs not drawn',
        [
          plural(n, 'document', 'documents'),
          oldest && `the oldest issued ${formatDateTime(oldest)}`,
          'The tax documents job can’t draw them: ask the developer.',
        ],
        PAGES.signing,
      );
    case 'remote_to_sign':
      return line(
        'Waiting for a signing service',
        [
          plural(n, 'document', 'documents'),
          remoteSigner
            ? 'The signing service hasn’t signed them yet: if they stay, ask the developer.'
            : 'No signing service is set up, so nothing signs them: ask the developer.',
        ],
        PAGES.signing,
      );
    case 'series': {
      const series = seriesName(item.kind, item.financial_year);
      const used = `${n.toLocaleString('en-IN')} of ${SERIES_MAX.toLocaleString('en-IN')} used`;
      return line(
        `${series} numbers running out`,
        [used, 'Ask the developer before the series is full.'],
        null,
        used,
      );
    }
    case 'invoices': {
      const unissued = item.unissued ?? 0;
      return line(
        'Tax invoices not issued',
        [
          plural(n, 'payment', 'payments'),
          oldest && `the oldest waiting since ${formatDateTime(oldest)}`,
          unissued > 0
            ? `${unissued.toLocaleString('en-IN')} with no try queued: ask the developer.`
            : 'Each is tried again by itself.',
        ],
        PAGES.pending('invoices'),
      );
    }
    case 'credit_notes':
      return line(
        'Credit notes waiting',
        [plural(n, 'refund', 'refunds'), 'Each is tried again by itself.'],
        PAGES.pending('credit_notes'),
      );
    case 'held':
      return line(
        'Credit notes held for the CA',
        [
          `${plural(n, 'refund', 'refunds')} held in the last 7 days`,
          'No credit note is issued for these: tell the CA.',
        ],
        PAGES.pending('held'),
        `${n.toLocaleString('en-IN')} in the last 7 days`,
      );
    case 'refunds':
      return line(
        'Refunds with no credit note',
        [plural(n, 'refund', 'refunds'), 'Nothing will try them again: ask the developer.'],
        PAGES.pending('refunds'),
      );
    case 'unrecorded_payment':
      return line(
        'Razorpay payments not recorded',
        [plural(n, 'payment', 'payments'), 'Record each from Razorpay, with its tax invoice.'],
        PAGES.razorpay('unrecorded_payment'),
      );
    case 'unrecorded_refund':
      return line(
        'Razorpay refunds not recorded',
        [plural(n, 'refund', 'refunds'), 'Record each from Razorpay, with its credit note.'],
        PAGES.razorpay('unrecorded_refund'),
      );
    case 'unmatched_refund':
      return line(
        'Razorpay refunds matching no payment',
        [
          `${plural(n, 'refund', 'refunds')} over ₹10, a day old or more`,
          'Record its payment from Razorpay, or dismiss one that isn’t MenuMesh’s.',
        ],
        PAGES.razorpay('unmatched_refund'),
      );
    case 'paid_count_gap':
      return line(
        'Autopays with charges not recorded',
        [
          plural(n, 'autopay', 'autopays'),
          'Razorpay counts more charges than are recorded: find each in the Razorpay Dashboard.',
        ],
        PAGES.razorpay('paid_count_gap'),
      );
    default:
      return line(item.what, [n.toLocaleString('en-IN')], null);
  }
}

/** An invoice to review's reasons in words: 'Needs review (no billing details)'. */
export function reviewReasonText(reasons: readonly string[]): string {
  return flagLabel(reasons.length > 0 ? `needs_review:${reasons.join('+')}` : 'needs_review');
}

/** Where an invoice to review is corrected: its restaurant's billing details, then its payment. */
export function invoiceReviewHref(restaurantId: string): string {
  return `/super/restaurants/${restaurantId}/billing#section-billing-details`;
}

// ─── System health ───────────────────────────────────────────────────────────

const count = z.number().int().min(0).default(0);
const time = z.string().nullable().default(null);

/** private.tax_document_health() as public.platform_tax_document_health() gives it. */
const healthSchema = z.object({
  to_sign: count,
  oldest_to_sign_at: time,
  remote_to_sign: count,
  pdfs_waiting: count,
  oldest_pdf_waiting_at: time,
  emails_failing: count,
  oldest_email_failing_at: time,
  pending: count,
  oldest_pending_at: time,
  unissued: count,
  credit_notes_pending: count,
  refunds_held: count,
  refunds_withheld: count,
  refunds_held_recent: count,
  refunds_unissued: count,
  needs_review: count,
  oldest_needs_review_at: time,
  razorpay_unrecorded: count,
  razorpay_unrecorded_refunds: count,
  unmatched_refunds: count,
  razorpay_paid_count_gaps: count,
  series: z
    .array(
      z.object({
        kind: z.string(),
        financial_year: z.string(),
        last_seq: z.number().int(),
        near_full: z.boolean(),
      }),
    )
    .default([]),
});
export type TaxDocumentHealth = z.output<typeof healthSchema>;

/** The health as the database gives it; a key it doesn't give counts nothing. */
export function parseTaxDocumentHealth(json: unknown): TaxDocumentHealth {
  return healthSchema.parse(json);
}

export type HealthRow = {
  key: string;
  title: string;
  count: number;
  /** Since when the oldest waits, where that is known. */
  oldestAt: string | null;
  /** More in words, or null. */
  note: string | null;
  tone: 'ok' | 'warn' | 'bad';
  /** "None", the count, or the count and why it is late. */
  status: string;
  page: { href: string; name: string } | null;
};

/**
 * Every check System health shows, zeros too, in Needs attention's words and order: the
 * documents first, then what isn't issued, the invoices to review, and Razorpay's money.
 */
export function taxDocumentHealthRows(health: TaxDocumentHealth, now: Date): HealthRow[] {
  const row = (
    what: string,
    n: number,
    oldestAt: string | null,
    options: { note?: string | null; page?: HealthRow['page']; title?: string } = {},
  ): HealthRow => {
    const line = summaryLine({ what, count: n, oldest_at: oldestAt }, now);
    const late = n > 0 && line.overdue;
    return {
      key: what,
      title: options.title ?? line.title,
      count: n,
      oldestAt: n > 0 ? oldestAt : null,
      note: options.note ?? null,
      tone: n === 0 ? 'ok' : late ? 'bad' : 'warn',
      status:
        n === 0
          ? 'None'
          : late
            ? `${n.toLocaleString('en-IN')}, overdue`
            : n.toLocaleString('en-IN'),
      page: options.page === undefined ? line.page : options.page,
    };
  };
  const held = health.refunds_held + health.refunds_withheld;
  return [
    row('to_sign', health.to_sign, health.oldest_to_sign_at),
    row('remote_to_sign', health.remote_to_sign, null),
    row('pdfs_waiting', health.pdfs_waiting, health.oldest_pdf_waiting_at, {
      note: 'Shown on Home once the oldest has waited 15 minutes.',
    }),
    row('emails_failing', health.emails_failing, health.oldest_email_failing_at),
    row('invoices', health.pending + health.unissued, health.oldest_pending_at, {
      note:
        health.unissued > 0
          ? `${health.unissued.toLocaleString('en-IN')} with no try queued`
          : null,
    }),
    row('credit_notes', health.credit_notes_pending, null),
    row('held', held, null, {
      note:
        held > 0
          ? [
              health.refunds_withheld > 0 &&
                `${health.refunds_withheld.toLocaleString('en-IN')} past the 30 November limit`,
              `${health.refunds_held_recent.toLocaleString('en-IN')} in the last 7 days`,
            ]
              .filter(Boolean)
              .join('; ')
          : null,
    }),
    row('refunds', health.refunds_unissued, null),
    row('needs_review', health.needs_review, health.oldest_needs_review_at, {
      title: 'Invoices made out without billing details',
      note: 'Still correctable: listed on Home, each with its restaurant.',
      page: { href: '/super#attention-invoice_review', name: 'Home' },
    }),
    row('unrecorded_payment', health.razorpay_unrecorded, null),
    row('unrecorded_refund', health.razorpay_unrecorded_refunds, null),
    row('unmatched_refund', health.unmatched_refunds, null),
    row('paid_count_gap', health.razorpay_paid_count_gaps, null),
  ];
}

export type SeriesRow = { name: string; used: number; nearFull: boolean };

/** This financial year's number series, and how far each has gone of its 99,999. */
export function taxDocumentSeriesRows(health: TaxDocumentHealth): SeriesRow[] {
  return health.series.map((series) => ({
    name: seriesName(series.kind, series.financial_year),
    used: series.last_seq,
    nearFull: series.near_full,
  }));
}
