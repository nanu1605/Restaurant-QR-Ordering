import type { ReactNode } from 'react';

import { Money } from '@/components/shared/money';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

import { CREDIT_REASON_TEXT } from '../pdf/layout';
import {
  TAX_DOCUMENT_EMAIL_LABELS,
  waitingLabel,
  type ListedCreditNote,
  type ListedEmail,
  type ListedInvoice,
  type PaymentDocuments,
} from '../restaurant-documents';

/**
 * A restaurant's tax invoices and credit notes in its payment lists (docs/DECISIONS.md SA-103,
 * SA-107): each number downloads the copy the restaurant receives, with a plain download link (the
 * routes draw or read a PDF: nothing a router may prefetch), or says it is being signed; markers say
 * what is credited and which invoice replaced a corrected one. The owner's Subscription page and the
 * team's Billing tab share them; the team adds its tools and each document's email.
 */

const LINK_CLASS =
  'font-medium text-brand tabular-nums underline underline-offset-4 hover:no-underline';

const KIND_WORDS = { invoice: 'tax invoice', credit_note: 'credit note' } as const;

/** A document's number: its download, or the number and why it can't be downloaded yet. */
export function DocumentNumber({
  document,
  href,
}: {
  document: ListedInvoice | ListedCreditNote;
  href: string;
}) {
  if (document.ready) {
    return (
      <a
        href={href}
        download
        className={LINK_CLASS}
        aria-label={`Download ${KIND_WORDS[document.kind]} ${document.number} (PDF)`}
      >
        {document.number}
      </a>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className="tabular-nums">{document.number}</span>
      <Badge variant="outline">{waitingLabel(document.signingMode)}</Badge>
    </span>
  );
}

/** "Credited" or "Partly credited", and the invoice that replaced a corrected one. */
export function InvoiceMarkers({ invoice }: { invoice: ListedInvoice }) {
  return (
    <>
      {invoice.credited !== 'none' && (
        <Badge variant="secondary">
          {invoice.credited === 'full' ? 'Credited' : 'Partly credited'}
        </Badge>
      )}
      {invoice.replacedByNumber && (
        <span className="text-ink-muted">Replaced by {invoice.replacedByNumber}</span>
      )}
    </>
  );
}

/**
 * One payment's Invoice cell: its invoices, oldest first, or a dash when it has none (money from
 * before GST invoices began, invoiced by hand), or the words for an invoice still to be issued.
 */
export function PaymentInvoices({
  documents,
  href,
  pending,
  before,
  extra,
}: {
  documents: PaymentDocuments | undefined;
  href: (invoice: ListedInvoice) => string;
  /** What an invoice still to be issued shows. */
  pending: ReactNode;
  /** What money from before GST invoices began shows (a dash by default). */
  before?: ReactNode;
  /** More under each invoice (the team's email line and tools). */
  extra?: (invoice: ListedInvoice) => ReactNode;
}) {
  if (!documents || documents.invoices.length === 0) {
    if (documents?.missing === 'pending') return <>{pending}</>;
    if (documents?.missing === 'before_tax_invoices' && before) return <>{before}</>;
    return (
      <span>
        <span aria-hidden>—</span>
        <span className="sr-only">No tax invoice</span>
      </span>
    );
  }
  return (
    <ul className="flex flex-col gap-1.5">
      {documents.invoices.map((invoice) => (
        <li key={invoice.id} className="flex flex-col gap-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <DocumentNumber document={invoice} href={href(invoice)} />
            <InvoiceMarkers invoice={invoice} />
          </span>
          {extra?.(invoice)}
        </li>
      ))}
    </ul>
  );
}

/**
 * A document's email for the team: sent, waiting, refused, failed or no recipient. It is queued
 * with the copy the restaurant receives, so until that is ready there is none.
 */
export function EmailState({
  email,
  formatTime,
}: {
  email: ListedEmail | null;
  formatTime: (iso: string) => string;
}) {
  if (!email) {
    return (
      <span className="text-xs text-ink-muted">
        Email: goes once the restaurant’s copy is ready
      </span>
    );
  }
  const failing = email.status !== 'sent' && email.status !== 'pending';
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-xs text-ink-muted">
      Email:
      <Badge variant={failing ? 'destructive' : email.status === 'sent' ? 'outline' : 'secondary'}>
        {TAX_DOCUMENT_EMAIL_LABELS[email.status]}
      </Badge>
      {email.status === 'sent' && email.sentAt && <span>{formatTime(email.sentAt)}</span>}
      {email.status === 'pending' && email.nextAttemptAt && (
        <span>next try {formatTime(email.nextAttemptAt)}</span>
      )}
      {failing && email.lastError && (
        <span className="[overflow-wrap:anywhere] whitespace-normal">{email.lastError}</span>
      )}
    </span>
  );
}

/**
 * The restaurant's credit notes, newest first: the number (its download), the day, the invoice it
 * credits, why, and how much. Shown only once there is one.
 */
export function CreditNotesTable({
  creditNotes,
  href,
  formatDay,
  extra,
}: {
  creditNotes: ListedCreditNote[];
  href: (note: ListedCreditNote) => string;
  formatDay: (day: string) => string;
  /** The team's email and tools column. */
  extra?: { head: string; cell: (note: ListedCreditNote) => ReactNode };
}) {
  return (
    <Table label="Credit notes">
      <TableHeader>
        <TableRow>
          <TableHead>Number</TableHead>
          <TableHead>Date</TableHead>
          <TableHead>Against invoice</TableHead>
          <TableHead>Reason</TableHead>
          <TableHead className="text-right">Amount</TableHead>
          {extra && <TableHead>{extra.head}</TableHead>}
        </TableRow>
      </TableHeader>
      <TableBody>
        {creditNotes.map((note) => (
          <TableRow key={note.id}>
            <TableCell>
              <DocumentNumber document={note} href={href(note)} />
            </TableCell>
            <TableCell>{formatDay(note.issueDate)}</TableCell>
            <TableCell className="tabular-nums">{note.invoiceNumber}</TableCell>
            <TableCell>{CREDIT_REASON_TEXT[note.reason]}</TableCell>
            <TableCell className="text-right">
              <Money paise={note.totalPaise} />
            </TableCell>
            {extra && <TableCell>{extra.cell(note)}</TableCell>}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
