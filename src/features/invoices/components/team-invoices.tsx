import { Section } from '@/features/platform/components/restaurant-sections';
import { formatDate, formatDateTime, todayInIndia } from '@/features/platform/platform';

import type { BillingDetails, BillingDetailsInput } from '../billing-details';
import { CREDIT_NOTE_HOLD_LABELS } from '../credit-notes';
import { gstStateLabel } from '../gst-states';
import {
  deliverableVariant,
  pendingIssueText,
  teamDocumentHref,
  type ListedCreditNote,
  type ListedInvoice,
  type PaymentDocuments,
} from '../restaurant-documents';
import { BillingDetailsCard } from './billing-details-card';
import { CreditNotesTable, EmailState, PaymentInvoices } from './invoice-list';
import { CreditNoteTools, InvoiceTools, type ToolsPayment } from './invoice-tools';

/**
 * A restaurant's GST invoicing on its Billing tab, for the team members who see money (money.view;
 * docs/DECISIONS.md SA-105, SA-107, SA-109, SA-110): its billing details, each payment's invoices
 * with their emails and tools, and its credit notes. Changing anything needs money.record; members
 * without money.view see none of it (the page leaves it out).
 */

/** Where a restaurant's billing details are added and changed. */
export function billingDetailsHref(restaurantId: string): string {
  return `/super/restaurants/${restaurantId}/billing#section-billing-details`;
}

/**
 * The India day money came in ('YYYY-MM-DD') when it isn't the day it was recorded (a payment
 * recorded by hand later, with its Received on), else null: the team sees the day it typed.
 */
export function receivedOnAnotherDay(paidAt: string, recordedAt: string): string | null {
  const received = todayInIndia(new Date(paidAt));
  return received === todayInIndia(new Date(recordedAt)) ? null : received;
}

/** "Sample Kitchen Private Limited, GSTIN 27…, Maharashtra (27)": who a reissue is made out to. */
export function billingDetailsSummary(details: BillingDetails | null): string | null {
  if (!details) return null;
  return [
    details.legalName,
    details.gstin ? `GSTIN ${details.gstin}` : 'unregistered',
    gstStateLabel(details.stateCode),
  ].join(', ');
}

/** What a closed account's card says: the team still keeps them, for money that arrives. */
export const CLOSED_BILLING_DETAILS =
  'The account is closed. Its billing details can still be added or corrected, for a payment that arrives after closing or an invoice to correct.';

export function TeamBillingDetails({
  restaurantId,
  details,
  prefill,
  canRecord,
  closed,
}: {
  restaurantId: string;
  details: BillingDetails | null;
  prefill: BillingDetailsInput | null;
  canRecord: boolean;
  closed: boolean;
}) {
  // A closed account still takes payments (SA-94), each of which needs them first (SA-105).
  return (
    <Section title="Billing details">
      {closed && canRecord && <p className="text-sm text-ink">{CLOSED_BILLING_DETAILS}</p>}
      <BillingDetailsCard
        audience="team"
        restaurantId={restaurantId}
        details={details}
        prefill={prefill}
        locked={canRecord ? null : 'Changing them needs permission to record money.'}
      />
    </Section>
  );
}

function teamHref(document: ListedInvoice | ListedCreditNote): string {
  return teamDocumentHref(document.id, deliverableVariant(document.signingMode));
}

function toolsPayment(documents: PaymentDocuments): ToolsPayment {
  return {
    id: documents.paymentId,
    source: documents.source,
    amountPaise: documents.amountPaise,
    refundedPaise: documents.refundedPaise,
    beforeTaxInvoices: documents.missing === 'before_tax_invoices',
    paidOn: todayInIndia(new Date(documents.paidAt)),
  };
}

/** A payment's Invoice cell for the team: its invoices, their emails, its refunds' credit notes. */
export function TeamInvoiceCell({
  documents,
  canRecord,
  billingDetails,
  restaurantId,
  today,
}: {
  documents: PaymentDocuments | undefined;
  canRecord: boolean;
  billingDetails: string | null;
  restaurantId: string;
  today: string;
}) {
  if (!documents) return <span className="text-ink-muted">—</span>;
  const tools = (invoice: ListedInvoice | null) => (
    <InvoiceTools
      invoice={invoice}
      payment={toolsPayment(documents)}
      canRecord={canRecord}
      billingDetails={billingDetails}
      billingDetailsHref={billingDetailsHref(restaurantId)}
      today={today}
    />
  );
  return (
    <div className="flex flex-col items-start gap-1.5 whitespace-normal">
      <PaymentInvoices
        documents={documents}
        href={teamHref}
        pending={
          <span className="flex flex-col">
            <span>Not issued yet: tried again by itself</span>
            {documents.pendingError && (
              <span className="text-xs text-ink-muted">
                {pendingIssueText(documents.pendingError)}
              </span>
            )}
          </span>
        }
        before={<span>None: paid before GST invoices began (invoiced by hand)</span>}
        extra={(invoice) => (
          <span className="flex flex-col items-start gap-1">
            <EmailState email={invoice.email} formatTime={formatDateTime} />
            {tools(invoice)}
          </span>
        )}
      />
      {documents.invoices.length === 0 && tools(null)}
      {documents.creditNotesWaiting > 0 && (
        <span className="text-xs text-ink-muted">
          A refund’s credit note is waiting to be issued: tried again by itself.
        </span>
      )}
      {documents.creditNotesHeld.map((hold, index) => (
        <span key={index} className="text-xs text-ink-muted">
          A refund has no credit note: {CREDIT_NOTE_HOLD_LABELS[hold]}
        </span>
      ))}
    </div>
  );
}

export function TeamCreditNotes({
  creditNotes,
  canRecord,
}: {
  creditNotes: ListedCreditNote[];
  canRecord: boolean;
}) {
  if (creditNotes.length === 0) return null;
  return (
    <Section title="Credit notes">
      <CreditNotesTable
        creditNotes={creditNotes}
        href={teamHref}
        formatDay={formatDate}
        extra={{
          head: 'Email',
          cell: (note) => (
            <span className="flex flex-col items-start gap-1">
              <EmailState email={note.email} formatTime={formatDateTime} />
              <CreditNoteTools creditNote={note} canRecord={canRecord} />
            </span>
          ),
        }}
      />
    </Section>
  );
}
