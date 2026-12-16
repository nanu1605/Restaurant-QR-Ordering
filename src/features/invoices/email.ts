import 'server-only';

import { z } from 'zod';

import { APP_NAME } from '@/lib/config';
import { emailButton, emailLayout, emailParagraphs } from '@/lib/email/layout';
import { formatINR } from '@/lib/money';

import { TAX_DOCUMENT_KINDS } from './documents';
import { indiaDay, printedDate } from './pdf/layout';
import type {
  CreditNoteSnapshot,
  InvoiceSnapshot,
  TaxDocumentKind,
  TaxDocumentSnapshot,
} from './pdf/snapshot';

/**
 * The email that takes a tax invoice or credit note to its restaurant (docs/DECISIONS.md SA-109),
 * with its PDF attached: written from the document's own copy, as the PDF is, in plain text and in
 * HTML as reminderEmail writes them, every value escaped in the HTML. Amounts with the rupee sign
 * and Indian grouping, dates as the PDF prints them (India).
 */

/**
 * Resend's idempotency key for a document's email: tax_invoice/<id> or credit_note/<id>, and from
 * its second queueing ("Send again") the generation after it, tax_invoice/<id>/2, so Resend sends
 * that one too. email_log takes its kind from the first part.
 */
export function taxDocumentEmailKey(
  kind: TaxDocumentKind,
  documentId: string,
  generation: number,
): string {
  const key = `${kind === 'invoice' ? 'tax_invoice' : 'credit_note'}/${documentId}`;
  return generation > 1 ? `${key}/${generation}` : key;
}

/** Why a credit note was issued, when it isn't for a refund. */
const CREDIT_REASON: Record<Exclude<CreditNoteSnapshot['reason'], 'refund'>, string> = {
  reissue: 'because that invoice was corrected and issued again',
  invoice_error: 'because that invoice was issued in error',
};

function invoiceParagraphs(doc: InvoiceSnapshot): string[] {
  const paid = doc.paidAt ? `, paid on ${printedDate(indiaDay(doc.paidAt))}` : '';
  return [
    `${APP_NAME} has issued tax invoice ${doc.number} to ${doc.recipient.legalName}, dated ${printedDate(doc.issueDate)}.`,
    `It is for ${formatINR(doc.totalPaise)}${paid}: ${doc.description}.`,
    'The invoice is attached as a PDF, and it is also on your Subscription page.',
    // As the PDF says it, for money that came through Razorpay (autopay or a payment link).
    ...(doc.paymentSource === 'manual' ? [] : ['Razorpay’s payment receipt is not a tax invoice.']),
    'Reply to this email with questions.',
  ];
}

function creditNoteParagraphs(doc: CreditNoteSnapshot): string[] {
  const against = `against tax invoice ${doc.invoiceNumber} dated ${printedDate(doc.invoiceIssueDate)}`;
  const why = doc.refund
    ? `for the refund made on ${printedDate(indiaDay(doc.refund.refundedAt))}`
    : doc.reason === 'refund'
      ? 'for a refund'
      : CREDIT_REASON[doc.reason];
  return [
    `${APP_NAME} has issued credit note ${doc.number} to ${doc.recipient.legalName}, dated ${printedDate(doc.issueDate)}.`,
    `It credits ${formatINR(doc.totalPaise)} ${against}, ${why}.`,
    'The credit note is attached as a PDF, and it is also on your Subscription page.',
    'Reply to this email with questions.',
  ];
}

/** Subject, plain text and HTML for one document's email; appUrl is NEXT_PUBLIC_APP_URL. */
export function taxDocumentEmail(doc: TaxDocumentSnapshot, appUrl: string) {
  const paragraphs = doc.kind === 'invoice' ? invoiceParagraphs(doc) : creditNoteParagraphs(doc);
  const link = `${appUrl.replace(/\/+$/, '')}/admin/subscription`;
  const title = `${doc.kind === 'invoice' ? 'Tax invoice' : 'Credit note'} ${doc.number}`;
  const subject = `${title} from ${APP_NAME}`;
  return {
    subject,
    text: [...paragraphs, `Subscription page: ${link}`, `— ${APP_NAME}`].join('\n\n'),
    html: emailLayout({
      title: subject,
      preview: paragraphs[0]!,
      heading: title,
      body: [emailParagraphs(paragraphs), emailButton('Open the subscription page', link)].join(
        '\n',
      ),
    }),
  };
}

const queuedAgainSchema = z.object({
  kind: z.enum(TAX_DOCUMENT_KINDS),
  id: z.uuid(),
  number: z.string().regex(/^(MM|CN)\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/),
  generation: z.number().int().min(2),
});

export type EmailQueuedAgain = {
  kind: TaxDocumentKind;
  id: string;
  number: string;
  /** How often its email has been queued, this time included. */
  generation: number;
};

/** public.platform_send_tax_document_again's answer. */
export function parseEmailQueuedAgain(data: unknown): EmailQueuedAgain {
  return queuedAgainSchema.parse(data);
}
