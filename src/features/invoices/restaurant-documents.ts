import { z } from 'zod';

import { dbErrorMessage } from '@/lib/db-errors';

import {
  CREDIT_NOTE_HOLD_LABELS,
  CREDIT_NOTE_HOLDS,
  CREDIT_NOTE_REASONS,
  type CreditableInvoice,
  type CreditNoteHold,
} from './credit-notes';
import { drawnCopyIsFinal, SIGNING_MODES, type SigningMode } from './pdf/snapshot';

/**
 * One restaurant's tax invoices and credit notes as its screens list them (docs/DECISIONS.md
 * SA-103, SA-109): the owner's Subscription page and the team's Billing tab. Read through row level
 * security (its owners and money.view, public.tax_invoices and the tables beside it), never the
 * PDFs themselves: those are downloaded one at a time through public.tax_document_pdf. Each payment
 * gets the invoices issued for it, oldest first (a corrected one is replaced by the next), what its
 * credit notes credit, and, for the team, each document's email.
 */

export const TAX_DOCUMENT_EMAIL_STATUSES = [
  'pending',
  'sent',
  'refused',
  'failed',
  'no_recipient',
] as const;
export type TaxDocumentEmailStatus = (typeof TAX_DOCUMENT_EMAIL_STATUSES)[number];

/** An email's state, as the team reads it (public.tax_document_emails.status). */
export const TAX_DOCUMENT_EMAIL_LABELS: Record<TaxDocumentEmailStatus, string> = {
  pending: 'Waiting',
  sent: 'Sent',
  refused: 'Refused',
  failed: 'Failed',
  no_recipient: 'No recipient',
};

/**
 * "Send again" brings forward an email whose next try is further off than this; one due sooner may
 * be on its way (public.platform_send_tax_document_again refuses it, EMAIL_PENDING).
 */
export const SEND_AGAIN_AFTER_MS = 5 * 60 * 1000;

// ─── What the database gives ─────────────────────────────────────────────────

/** The columns each read takes (one literal each, so the selects are typed). */
export const LISTED_PAYMENT_COLUMNS =
  'id, source, amount_paise, before_tax_invoices, paid_at, created_at';
export const LISTED_INVOICE_COLUMNS =
  'id, number, financial_year, issue_date, issued_at, payment_id, replaces_invoice_id, supply_type, total_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, signing_mode';
export const LISTED_CREDIT_NOTE_COLUMNS =
  'id, number, issue_date, issued_at, invoice_id, invoice_number, payment_id, reason, refund_id, total_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, signing_mode';
export const LISTED_EMAIL_COLUMNS =
  'invoice_id, credit_note_id, status, next_attempt_at, last_error, sent_at';
export const LISTED_REFUND_COLUMNS = 'payment_id, amount_paise';
export const LISTED_PENDING_COLUMNS = 'kind, payment_id, error, hold';

const day = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
const paymentRow = z.object({
  id: z.string(),
  source: z.enum(['razorpay', 'payment_link', 'manual']),
  amount_paise: z.number().int(),
  before_tax_invoices: z.boolean(),
  paid_at: z.string().nullable(),
  created_at: z.string(),
});
const invoiceRow = z.object({
  id: z.string(),
  number: z.string(),
  financial_year: z.string(),
  issue_date: day,
  issued_at: z.string(),
  payment_id: z.string(),
  replaces_invoice_id: z.string().nullable(),
  supply_type: z.enum(['intra', 'inter']),
  total_paise: z.number().int(),
  taxable_paise: z.number().int(),
  cgst_paise: z.number().int(),
  sgst_paise: z.number().int(),
  igst_paise: z.number().int(),
  signing_mode: z.enum(SIGNING_MODES),
});
const creditNoteRow = z.object({
  id: z.string(),
  number: z.string(),
  issue_date: day,
  issued_at: z.string(),
  invoice_id: z.string(),
  invoice_number: z.string(),
  payment_id: z.string(),
  reason: z.enum(CREDIT_NOTE_REASONS),
  refund_id: z.string().nullable(),
  total_paise: z.number().int(),
  taxable_paise: z.number().int(),
  cgst_paise: z.number().int(),
  sgst_paise: z.number().int(),
  igst_paise: z.number().int(),
  signing_mode: z.enum(SIGNING_MODES),
});
const emailRow = z.object({
  invoice_id: z.string().nullable(),
  credit_note_id: z.string().nullable(),
  status: z.enum(TAX_DOCUMENT_EMAIL_STATUSES),
  next_attempt_at: z.string().nullable(),
  last_error: z.string().nullable(),
  sent_at: z.string().nullable(),
});
const refundRow = z.object({ payment_id: z.string().nullable(), amount_paise: z.number().int() });
const pendingRow = z.object({
  kind: z.enum(['invoice', 'credit_note']),
  payment_id: z.string().nullable(),
  error: z.string(),
  hold: z.enum(CREDIT_NOTE_HOLDS).nullable(),
});

const rowsSchema = z.object({
  payments: z.array(paymentRow),
  invoices: z.array(invoiceRow),
  creditNotes: z.array(creditNoteRow),
  emails: z.array(emailRow),
  refunds: z.array(refundRow),
  pending: z.array(pendingRow),
});
/** Each read's rows, as the selects above return them (checked here). */
export type TaxDocumentRows = Record<keyof z.input<typeof rowsSchema>, readonly unknown[]>;

// ─── What the screens show ───────────────────────────────────────────────────

export type ListedEmail = {
  status: TaxDocumentEmailStatus;
  sentAt: string | null;
  nextAttemptAt: string | null;
  /** What went wrong last (no addresses: the table refuses an @). */
  lastError: string | null;
  /** "Send again" can go now: not on its way within 5 minutes. */
  canSendAgain: boolean;
};

type ListedDocument = {
  id: string;
  number: string;
  /** YYYY-MM-DD, India. */
  issueDate: string;
  totalPaise: number;
  signingMode: SigningMode;
  /**
   * The copy the restaurant receives is stored: signed for a document signed on the PC or by a
   * service, as drawn for one signed with the signature image as it is drawn or not signed. Its
   * email row is added in the same step (public.store_signed_tax_document,
   * store_unsigned_tax_document), and only then, so the row says so without reading the PDFs.
   */
  ready: boolean;
  email: ListedEmail | null;
};

export type ListedInvoice = ListedDocument &
  CreditableInvoice & {
    kind: 'invoice';
    paymentId: string;
    /** The invoice this one corrects and replaces, and the one that replaced this. */
    replacesNumber: string | null;
    replacedByNumber: string | null;
    /** How many credit notes it has, and whether they credit part of it or all of it. */
    creditNotes: number;
    credited: 'none' | 'part' | 'full';
  };

export type ListedCreditNote = ListedDocument & {
  kind: 'credit_note';
  invoiceId: string;
  invoiceNumber: string;
  paymentId: string;
  reason: (typeof CREDIT_NOTE_REASONS)[number];
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
};

export type PaymentDocuments = {
  paymentId: string;
  source: 'razorpay' | 'payment_link' | 'manual';
  amountPaise: number;
  /** When the money came (paid_at, else when it was recorded). */
  paidAt: string;
  /** Oldest first: the invoice issued for the payment, then each that corrected the one before. */
  invoices: ListedInvoice[];
  /** The one no other replaces: what a refund or a credit note now acts on. */
  current: ListedInvoice | null;
  /**
   * Why there is no invoice: the money came before GST invoices began (its invoice was made by
   * hand), or issuing it failed and is tried again (a pending row).
   */
  missing: 'before_tax_invoices' | 'pending' | null;
  /** The pending invoice's error, as the database keeps it (a code, never names). */
  pendingError: string | null;
  /** What has been refunded of it so far. */
  refundedPaise: number;
  /** Refunds of it whose credit note waits to be issued, and those held back on purpose. */
  creditNotesWaiting: number;
  creditNotesHeld: CreditNoteHold[];
};

export type RestaurantTaxDocuments = {
  /** By payment id. */
  payments: Record<string, PaymentDocuments>;
  /** Newest first. */
  creditNotes: ListedCreditNote[];
};

/** An outbox row as the screens show it; `now` decides whether "Send again" can bring it forward. */
export function emailState(
  row: Pick<z.output<typeof emailRow>, 'status' | 'next_attempt_at' | 'last_error' | 'sent_at'>,
  now: Date,
): ListedEmail {
  const dueSoon =
    row.status === 'pending' &&
    (row.next_attempt_at === null ||
      new Date(row.next_attempt_at).getTime() <= now.getTime() + SEND_AGAIN_AFTER_MS);
  return {
    status: row.status,
    sentAt: row.sent_at,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    canSendAgain: !dueSoon,
  };
}

function listedEmail(row: z.output<typeof emailRow> | undefined, now: Date): ListedEmail | null {
  return row ? emailState(row, now) : null;
}

/** The rows as the screens list them; `now` decides which emails "Send again" can bring forward. */
export function restaurantTaxDocuments(
  data: TaxDocumentRows,
  now: Date = new Date(),
): RestaurantTaxDocuments {
  const rows = rowsSchema.parse(data);
  const emailsByInvoice = new Map(
    rows.emails.filter((e) => e.invoice_id).map((e) => [e.invoice_id!, e]),
  );
  const emailsByCreditNote = new Map(
    rows.emails.filter((e) => e.credit_note_id).map((e) => [e.credit_note_id!, e]),
  );
  const creditNotesByInvoice = new Map<string, z.output<typeof creditNoteRow>[]>();
  for (const note of rows.creditNotes) {
    creditNotesByInvoice.set(note.invoice_id, [
      ...(creditNotesByInvoice.get(note.invoice_id) ?? []),
      note,
    ]);
  }
  const numbers = new Map(rows.invoices.map((invoice) => [invoice.id, invoice.number]));
  const replacedBy = new Map(
    rows.invoices
      .filter((invoice) => invoice.replaces_invoice_id)
      .map((invoice) => [invoice.replaces_invoice_id!, invoice.number]),
  );

  const invoices = [...rows.invoices]
    .sort((a, b) => a.issued_at.localeCompare(b.issued_at) || a.number.localeCompare(b.number))
    .map((invoice): ListedInvoice => {
      const notes = creditNotesByInvoice.get(invoice.id) ?? [];
      const sum = (
        part: 'total_paise' | 'taxable_paise' | 'cgst_paise' | 'sgst_paise' | 'igst_paise',
      ) => notes.reduce((total, note) => total + note[part], 0);
      const creditedPaise = sum('total_paise');
      return {
        kind: 'invoice',
        id: invoice.id,
        number: invoice.number,
        issueDate: invoice.issue_date,
        totalPaise: invoice.total_paise,
        signingMode: invoice.signing_mode,
        ready: emailsByInvoice.has(invoice.id),
        email: listedEmail(emailsByInvoice.get(invoice.id), now),
        financialYear: invoice.financial_year,
        paymentId: invoice.payment_id,
        supplyType: invoice.supply_type,
        replacesNumber: invoice.replaces_invoice_id
          ? (numbers.get(invoice.replaces_invoice_id) ?? null)
          : null,
        replacedByNumber: replacedBy.get(invoice.id) ?? null,
        parts: {
          taxablePaise: invoice.taxable_paise,
          cgstPaise: invoice.cgst_paise,
          sgstPaise: invoice.sgst_paise,
          igstPaise: invoice.igst_paise,
        },
        creditedPaise,
        creditedParts: {
          taxablePaise: sum('taxable_paise'),
          cgstPaise: sum('cgst_paise'),
          sgstPaise: sum('sgst_paise'),
          igstPaise: sum('igst_paise'),
        },
        creditNotes: notes.length,
        credited:
          creditedPaise <= 0 ? 'none' : creditedPaise >= invoice.total_paise ? 'full' : 'part',
      };
    });

  const payments: Record<string, PaymentDocuments> = {};
  for (const payment of rows.payments) {
    const own = invoices.filter((invoice) => invoice.paymentId === payment.id);
    const pending = rows.pending.filter((row) => row.payment_id === payment.id);
    const pendingInvoice = pending.find((row) => row.kind === 'invoice');
    const creditNoteRows = pending.filter((row) => row.kind === 'credit_note');
    payments[payment.id] = {
      paymentId: payment.id,
      source: payment.source,
      amountPaise: payment.amount_paise,
      paidAt: payment.paid_at ?? payment.created_at,
      invoices: own,
      current: own.find((invoice) => invoice.replacedByNumber === null) ?? null,
      missing:
        own.length > 0
          ? null
          : payment.before_tax_invoices
            ? 'before_tax_invoices'
            : pendingInvoice
              ? 'pending'
              : null,
      pendingError: own.length > 0 ? null : (pendingInvoice?.error ?? null),
      refundedPaise: rows.refunds
        .filter((refund) => refund.payment_id === payment.id)
        .reduce((sum, refund) => sum + refund.amount_paise, 0),
      creditNotesWaiting: creditNoteRows.filter((row) => row.hold === null).length,
      creditNotesHeld: creditNoteRows.flatMap((row) => (row.hold ? [row.hold] : [])),
    };
  }

  const creditNotes = [...rows.creditNotes]
    .sort((a, b) => b.issued_at.localeCompare(a.issued_at) || b.number.localeCompare(a.number))
    .map((note): ListedCreditNote => ({
      kind: 'credit_note',
      id: note.id,
      number: note.number,
      issueDate: note.issue_date,
      totalPaise: note.total_paise,
      signingMode: note.signing_mode,
      ready: emailsByCreditNote.has(note.id),
      email: listedEmail(emailsByCreditNote.get(note.id), now),
      invoiceId: note.invoice_id,
      invoiceNumber: note.invoice_number,
      paymentId: note.payment_id,
      reason: note.reason,
      taxablePaise: note.taxable_paise,
      cgstPaise: note.cgst_paise,
      sgstPaise: note.sgst_paise,
      igstPaise: note.igst_paise,
    }));

  return { payments, creditNotes };
}

// ─── Downloads ───────────────────────────────────────────────────────────────

/**
 * The copy of a document its restaurant receives: the one as drawn ('unsigned') when that is final
 * (signed with the signature image as it is drawn, or not signed), else the signed one.
 */
export function deliverableVariant(signingMode: SigningMode): 'signed' | 'unsigned' {
  return drawnCopyIsFinal(signingMode) ? 'unsigned' : 'signed';
}

/** The owner's download of the copy the restaurant receives (404 while it is being signed). */
export function ownerDocumentHref(id: string): string {
  return `/admin/subscription/documents/${id}`;
}

/** The team's download (money.view) of one copy of a document. */
export function teamDocumentHref(id: string, variant: 'signed' | 'unsigned'): string {
  return `/super/money/documents/${id}?variant=${variant}`;
}

/**
 * How a document stands for its restaurant while its PDF isn't ready: being drawn (in a minute or
 * so, signed with the signature image or not signed), or being signed on the PC or by a service.
 */
export function waitingLabel(signingMode: SigningMode): string {
  return drawnCopyIsFinal(signingMode) ? 'Being prepared' : 'Being signed';
}

// ─── A document waiting to be issued ─────────────────────────────────────────

const PENDING_WORDS: Record<string, string> = {
  INVOICE_PENDING: 'Its invoice isn’t issued yet: the credit note follows it.',
  REFUND_NOT_MATCHED: 'Its payment isn’t recorded yet.',
  NO_TAX_INVOICE: CREDIT_NOTE_HOLD_LABELS.no_tax_invoice,
  INVOICE_FULLY_CREDITED: CREDIT_NOTE_HOLD_LABELS.fully_credited,
  CREDIT_NOTE_TIME_LIMIT: CREDIT_NOTE_HOLD_LABELS.time_limit,
};

/**
 * Why a document waits to be issued, in words. Its pending row keeps the error as a code
 * (private.tax_document_error: 'SERIES_FULL (MM/2026-27)', or 'SQLSTATE 23514 (a constraint)');
 * a code the app words gets those words, anything else is named for the developer.
 */
export function pendingIssueText(error: string): string {
  const match = /^([A-Z][A-Z_]+)(?: \((.*)\))?$/.exec(error.trim());
  if (match) {
    const [, code = '', detail = ''] = match;
    const words =
      PENDING_WORDS[code] ?? dbErrorMessage({ code: 'P0001', message: code, details: detail });
    if (words) return words;
  }
  return `Issuing it failed (${error}). It is tried again by itself; if it keeps failing, ask the developer.`;
}
