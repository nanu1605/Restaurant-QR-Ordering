import { z } from 'zod';

import { firstParam, type SearchParams } from '@/lib/date-range';

import { drawnCopyIsFinal } from './pdf/snapshot';
import {
  financialYearOfDay,
  monthPeriod,
  parseRegisterDocuments,
  REGISTER_FLAGS,
  type RegisterDocument,
} from './register';
import {
  emailState,
  TAX_DOCUMENT_EMAIL_STATUSES,
  teamDocumentHref,
  type ListedEmail,
} from './restaurant-documents';

/**
 * The GST register page in the Money group (docs/DECISIONS.md SA-112): the tax invoices and
 * credit notes issued, a month at a time by India date as the CA's export counts them, or in every
 * month, filtered by kind, a search and the emails that failed, newest first
 * (public.platform_list_tax_documents). Each document is as the registers list it; the page adds
 * its restaurant and its email. These are the page's filters, its links and what the database
 * gives back.
 */

export const REGISTER_KINDS = ['invoice', 'credit_note'] as const;
export type RegisterKind = (typeof REGISTER_KINDS)[number];
export const REGISTER_KIND_LABELS: Record<RegisterKind, string> = {
  invoice: 'Tax invoices',
  credit_note: 'Credit notes',
};

/** Every month at once (the search's usual reach), not one month. */
export const ALL_MONTHS = 'all';

export type RegisterFilters = {
  /** 'YYYY-MM', an India month; or 'all'. */
  month: string;
  kind?: RegisterKind;
  q?: string;
  /** Only the documents whose email was refused, failed or found no one to send to. */
  email?: 'failing';
  page: number;
};

function page(params: SearchParams): number {
  const value = Number(firstParam(params, 'page'));
  return Number.isInteger(value) && value >= 1 && value <= 10000 ? value : 1;
}

/** The longest search the database takes, in characters. */
export const SEARCH_MAX = 80;

/**
 * A search as the database can take it: control characters (a NUL, a tab) become spaces and half
 * a surrogate pair goes, as JSON can't carry either; then at most SEARCH_MAX characters, counted
 * by code point so an emoji is never cut in half; trimmed. Nothing left: no search.
 */
export function searchText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const characters = Array.from(value.replace(/\p{Cc}/gu, ' ').trim()).filter(
    (character) => !/^[\uD800-\uDFFF]$/.test(character),
  );
  return characters.slice(0, SEARCH_MAX).join('').trim() || undefined;
}

/**
 * The filters a page URL asks for; this India month by default (`today` is India's date). Unknown
 * values are dropped rather than sent to the database, which would refuse them.
 */
export function readRegisterFilters(params: SearchParams, today: string): RegisterFilters {
  const month = firstParam(params, 'month');
  const kind = firstParam(params, 'kind');
  return {
    month: month === ALL_MONTHS || monthPeriod(month ?? null) ? month! : today.slice(0, 7),
    kind: REGISTER_KINDS.includes(kind as RegisterKind) ? (kind as RegisterKind) : undefined,
    q: searchText(firstParam(params, 'q')),
    email: firstParam(params, 'email') === 'failing' ? 'failing' : undefined,
    page: page(params),
  };
}

/**
 * What an empty register says: a month (its title, e.g. "December 2026") or every month (null),
 * with filters on or not.
 */
export function registerEmptyText(month: string | null, filtered: boolean): string {
  if (month) {
    return filtered
      ? `Nothing in ${month} matches these filters. Clear them, or choose every month.`
      : `None were issued in ${month}. Choose another month, or every month.`;
  }
  return filtered
    ? 'Nothing matches these filters. Clear them.'
    : 'No tax invoice or credit note has been issued yet.';
}

/** The filters as public.platform_list_tax_documents takes them. */
export function registerQuery(filters: RegisterFilters) {
  return {
    ...(filters.month !== ALL_MONTHS && { month: filters.month }),
    ...(filters.kind && { kind: filters.kind }),
    ...(filters.q && { q: filters.q }),
    ...(filters.email && { email: filters.email }),
    page: filters.page,
  };
}

/** The filters as a page URL's params (page 1 left out). */
export function registerParams(filters: RegisterFilters): Record<string, string | undefined> {
  return {
    month: filters.month,
    kind: filters.kind,
    q: filters.q,
    email: filters.email,
    page: filters.page > 1 ? String(filters.page) : undefined,
  };
}

/** The register's path. */
export const REGISTER_PATH = '/super/money/register';

/** The heading of the register's totals: where the focus goes when a row's button leaves. */
export const REGISTER_TOTALS_ID = 'register-totals';

const MAX_MONTHS = 120;

/**
 * The months to choose from, newest first: from the month GST invoices began (`firstDay`, India)
 * to this month (`today`), and the month asked for if it is another (an old link).
 */
export function registerMonths(
  firstDay: string,
  today: string,
  chosen?: string,
): { value: string; label: string }[] {
  const first = firstDay.slice(0, 7);
  const months: string[] = [];
  let [year, month] = today.slice(0, 7).split('-').map(Number) as [number, number];
  while (months.length < MAX_MONTHS) {
    const value = `${year}-${String(month).padStart(2, '0')}`;
    months.push(value);
    if (value <= first) break;
    month -= 1;
    if (month === 0) {
      month = 12;
      year -= 1;
    }
  }
  if (chosen && chosen !== ALL_MONTHS && monthPeriod(chosen) && !months.includes(chosen)) {
    months.push(chosen);
    months.sort((a, b) => b.localeCompare(a));
  }
  return months.flatMap((value) => {
    const period = monthPeriod(value);
    return period ? [{ value, label: period.title }] : [];
  });
}

// ─── The CA's files ──────────────────────────────────────────────────────────

/** A month's ZIP of CSVs for the CA (GSTR-1). */
export function registerExportHref(month: string): string {
  return `${REGISTER_PATH}/export?month=${month}`;
}

/** A financial year's archive with every PDF, or one month of it. */
export function registerArchiveHref(financialYear: string, month?: string): string {
  return `${REGISTER_PATH}/archive?fy=${financialYear}${month ? `&month=${month}` : ''}`;
}

/** The financial year of a month asked for, or of today for every month. */
export function registerFinancialYear(filters: Pick<RegisterFilters, 'month'>, today: string) {
  return financialYearOfDay(filters.month === ALL_MONTHS ? today : `${filters.month}-01`);
}

// ─── Flags ───────────────────────────────────────────────────────────────────

export type RegisterFlag = keyof typeof REGISTER_FLAGS;

/** A flag as the page shows it; the legend under the table explains each (REGISTER_FLAGS). */
export const REGISTER_FLAG_LABELS: Record<RegisterFlag, string> = {
  needs_review: 'Needs review',
  paid_other_month: 'Paid in another month',
  issued_late: 'Issued late',
  odd_amount: 'Odd amount',
  halves_differ: 'CGST and SGST differ',
  refunded_other_month: 'Refunded in another month',
};

const REVIEW_REASON_LABELS: Record<string, string> = {
  no_billing_details: 'no billing details',
  text_replaced: 'letters replaced',
};

/** A flag of registerFlags ('needs_review:no_billing_details+text_replaced') in words. */
export function flagLabel(flag: string): string {
  const [code = '', reasons] = flag.split(':');
  const label = Object.hasOwn(REGISTER_FLAG_LABELS, code)
    ? REGISTER_FLAG_LABELS[code as RegisterFlag]
    : code;
  if (!reasons) return label;
  const words = reasons.split('+').map((reason) => REVIEW_REASON_LABELS[reason] ?? reason);
  return `${label} (${words.join(', ')})`;
}

// ─── What the database gives ─────────────────────────────────────────────────

export type RegisterTotals = {
  count: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
};

export type RegisterRow = {
  document: RegisterDocument;
  restaurantName: string;
  restaurantSlug: string;
  /** Null until the copy the restaurant receives is ready (its email is queued with it). */
  email: ListedEmail | null;
};

export type RegisterList = {
  page: number;
  pageSize: number;
  total: number;
  totals: Record<RegisterKind, RegisterTotals>;
  rows: RegisterRow[];
};

const paise = z.number().int().min(0);
const totalsSchema = z
  .object({
    count: z.number().int().min(0),
    taxable_paise: paise,
    cgst_paise: paise,
    sgst_paise: paise,
    igst_paise: paise,
    total_paise: paise,
  })
  .transform((t) => ({
    count: t.count,
    taxablePaise: t.taxable_paise,
    cgstPaise: t.cgst_paise,
    sgstPaise: t.sgst_paise,
    igstPaise: t.igst_paise,
    totalPaise: t.total_paise,
  }));
const listSchema = z.object({
  page: z.number().int().min(1),
  page_size: z.number().int().min(1),
  total: z.number().int().min(0),
  totals: z.object({ invoice: totalsSchema, credit_note: totalsSchema }),
  rows: z.array(
    z.object({
      document: z.unknown(),
      restaurant_name: z.string(),
      restaurant_slug: z.string(),
      email: z
        .object({
          status: z.enum(TAX_DOCUMENT_EMAIL_STATUSES),
          next_attempt_at: z.string().nullable(),
          last_error: z.string().nullable(),
          sent_at: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
});

/** public.platform_list_tax_documents' answer; `now` decides which emails can go again. */
export function parseRegisterList(data: unknown, now: Date = new Date()): RegisterList {
  const list = listSchema.parse(data);
  const documents = parseRegisterDocuments(list.rows.map((row) => row.document));
  return {
    page: list.page,
    pageSize: list.page_size,
    total: list.total,
    totals: list.totals,
    rows: list.rows.map((row, index) => ({
      document: documents[index]!,
      restaurantName: row.restaurant_name,
      restaurantSlug: row.restaurant_slug,
      email: row.email ? emailState(row.email, now) : null,
    })),
  };
}

// ─── A document's download ───────────────────────────────────────────────────

const KIND_WORDS: Record<RegisterKind, string> = {
  invoice: 'tax invoice',
  credit_note: 'credit note',
};

/**
 * The copy of a document its number downloads for the team: the signed one once there is one,
 * else the one as drawn (drawn on first use if it isn't yet), called the unsigned PDF in the link
 * while the document waits to be signed. The drawn copy of one signed with the signature image, or
 * not signed, is the restaurant's own.
 */
export function registerCopy(doc: RegisterDocument): { href: string; label: string } {
  const signed = doc.signedSize !== null;
  const unsigned = !signed && !drawnCopyIsFinal(doc.signingMode);
  return {
    href: teamDocumentHref(doc.id, signed ? 'signed' : 'unsigned'),
    label: `Download ${KIND_WORDS[doc.kind]} ${doc.number} (${unsigned ? 'unsigned PDF' : 'PDF'})`,
  };
}

/** Whether the team can send a document's email again from the register: it failed. */
export function emailFailed(email: ListedEmail | null): boolean {
  return email !== null && email.status !== 'sent' && email.status !== 'pending';
}
