'use server';

import { refresh } from 'next/cache';
import { z } from 'zod';

import {
  actionError,
  actionOk,
  fromDbError,
  fromZodError,
  type ActionResult,
} from '@/lib/action-result';
import { requireMember, requirePlatformPermission } from '@/lib/auth/guards';
import { dbErrorCode, GENERIC_ERROR, type DbErrorLike } from '@/lib/db-errors';
import { createClient } from '@/lib/supabase/server';

import {
  billingDetailsPatch,
  billingDetailsSchema,
  type BillingDetailsInput,
} from './billing-details';
import {
  invoiceCorrectionPatch,
  invoiceCorrectionSchema,
  parseCreditNoteIssued,
  parseInvoiceReissued,
  parseRefundRecorded,
  refundPatch,
  refundSchema,
  type CreditNoteIssued,
  type InvoiceCorrectionInput,
  type InvoiceReissued,
  type RefundInput,
  type RefundRecorded,
} from './credit-notes';
import { startTaxDocumentJobs } from './document-jobs';
import { parseEmailQueuedAgain, type EmailQueuedAgain } from './email';
import { NO_SIGNATURE_IMAGE_FILE } from './signature-image';
import { uploadSignatureImage, type UploadedSignature } from './signature-upload';
import { uploadSignedPdf, type SignedUpload } from './signed-upload';
import { invoiceSettingsPatch, invoiceSettingsSchema, type InvoiceSettingsInput } from './supplier';

/**
 * Saving a restaurant's billing details (docs/DECISIONS.md SA-105), by its owner on the
 * Subscription page or by the team for it (money.record), and the invoice section of Platform
 * settings (SA-106, SA-108; settings.manage). The database checks the role again, applies the same
 * rules, refuses the owner's save for a closed account (the team's goes on: money can still
 * arrive, SA-94), and audits what changed. Refunds recorded by hand, and invoices corrected and
 * reissued or credited as issued in error (SA-110; money.record).
 * Signed PDFs uploaded from the PC (SA-108; money.record). The director's signature image (SA-113;
 * settings.manage). A document's email sent again (SA-109; money.record). Each action that issues a
 * document or queues an email starts the tax documents job once it has answered, to draw and send
 * what it can at once (SA-109).
 */

/** The error with its message on the form field the database names (its DETAIL, or its code). */
function onField(error: DbErrorLike, context: string, fields: Record<string, string>) {
  const result = fromDbError(error, context);
  const code = dbErrorCode(error);
  const field = code ? (fields[error.details?.trim() ?? ''] ?? fields[code]) : undefined;
  return field ? actionError(result.error, { [field]: result.error }) : result;
}

// ─── Billing details ────────────────────────────────────────────────────────
const BILLING_FIELDS: Record<string, string> = {
  legal_name: 'legalName',
  trade_name: 'tradeName',
  gstin: 'gstin',
  address_line1: 'addressLine1',
  address_line2: 'addressLine2',
  city: 'city',
  state_code: 'stateCode',
  pincode: 'pincode',
  is_sez: 'isSez',
};

/** The owner saves their restaurant's details: also while it is read-only, so that it can pay. */
export async function saveBillingDetails(input: BillingDetailsInput): Promise<ActionResult> {
  await requireMember(['owner']);
  const parsed = billingDetailsSchema.safeParse(input);
  if (!parsed.success) return fromZodError(parsed.error);

  const supabase = await createClient();
  const { error } = await supabase.rpc('admin_save_billing_details', {
    p_details: billingDetailsPatch(parsed.data),
  });
  if (error) return onField(error, 'admin_save_billing_details', BILLING_FIELDS);
  refresh();
  return actionOk();
}

/** The team saves a restaurant's details, as its owner gave them. */
export async function platformSaveBillingDetails(
  restaurantId: string,
  input: BillingDetailsInput,
): Promise<ActionResult> {
  await requirePlatformPermission('money.record');
  const id = z.uuid().safeParse(restaurantId);
  const parsed = billingDetailsSchema.safeParse(input);
  if (!id.success) return actionError(GENERIC_ERROR);
  if (!parsed.success) return fromZodError(parsed.error);

  const supabase = await createClient();
  const { error } = await supabase.rpc('platform_save_billing_details', {
    p_restaurant_id: id.data,
    p_details: billingDetailsPatch(parsed.data),
  });
  if (error) return onField(error, 'platform_save_billing_details', BILLING_FIELDS);
  refresh();
  return actionOk();
}

// ─── Platform settings: invoices ────────────────────────────────────────────
const INVOICE_SETTINGS_FIELDS: Record<string, string> = {
  supplier_legal_name: 'supplierLegalName',
  supplier_trade_name: 'supplierTradeName',
  supplier_address_line1: 'supplierAddressLine1',
  supplier_address_line2: 'supplierAddressLine2',
  supplier_city: 'supplierCity',
  supplier_pincode: 'supplierPincode',
  supplier_state_code: 'supplierStateCode',
  supplier_gstin: 'supplierGstin',
  supplier_cin: 'supplierCin',
  supplier_phone: 'supplierPhone',
  supplier_email: 'supplierEmail',
  supplier_website: 'supplierWebsite',
  supplier_bank_account_name: 'bankAccountName',
  supplier_bank_name: 'bankName',
  supplier_bank_branch: 'bankBranch',
  supplier_bank_account_number: 'bankAccountNumber',
  supplier_bank_ifsc: 'bankIfsc',
  invoice_sac_subscription: 'sacSubscription',
  invoice_sac_setup_fee: 'sacSetupFee',
  invoice_signing: 'signing',
  SIGNING_MODE_UNAVAILABLE: 'signing',
  SIGNATURE_IMAGE_MISSING: 'signing',
};

/**
 * Saves the supplier's particulars and bank account, the SACs and the signing mode; the database
 * audits what changed. Unsigned invoices are refused there except on local and CI databases
 * (SA-108), and the signature image until one is uploaded (SA-113). `bankEdited`: whether the bank
 * details were edited here; else the account stays as saved, whatever the page shows (SA-118).
 */
export async function updateInvoiceSettings(
  input: InvoiceSettingsInput,
  bankEdited: boolean,
): Promise<ActionResult> {
  await requirePlatformPermission('settings.manage');
  const parsed = invoiceSettingsSchema.safeParse(input);
  if (!parsed.success) return fromZodError(parsed.error);

  const supabase = await createClient();
  const { error } = await supabase.rpc('platform_update_settings', {
    p_patch: invoiceSettingsPatch(parsed.data, bankEdited === true),
  });
  if (error) return onField(error, 'platform_update_settings', INVOICE_SETTINGS_FIELDS);
  refresh();
  return actionOk();
}

/**
 * Uploads a PNG of the director's handwritten signature (form field `file`) as the image the
 * documents issued from now on are drawn with (SA-113). Read by its bytes, never its name or the
 * type the browser claims; drawn once with pdf-lib; then stored as a new version, made current and
 * audited (the database checks it again). The same image again changes nothing. Issued documents
 * keep theirs.
 */
export async function uploadInvoiceSignature(
  formData: FormData,
): Promise<ActionResult<UploadedSignature>> {
  await requirePlatformPermission('settings.manage');
  const file = formData.get('file');
  if (!(file instanceof File) || file.size === 0) return actionError(NO_SIGNATURE_IMAGE_FILE);
  const result = await uploadSignatureImage(
    await createClient(),
    new Uint8Array(await file.arrayBuffer()),
  );
  if (result.ok) refresh();
  return result;
}

// ─── Refunds and credit notes ───────────────────────────────────────────────
const REFUND_FIELDS: Record<string, string> = {
  amount_paise: 'amount',
  mode: 'mode',
  refunded_on: 'refundedOn',
  reason: 'reason',
  REASON_REQUIRED: 'reason',
  REFUND_EXCEEDS_PAYMENT: 'amount',
};
const CORRECTION_FIELDS: Record<string, string> = { reason: 'reason', REASON_REQUIRED: 'reason' };

/**
 * Records money given back by hand for a payment recorded by hand. Its credit note is issued at
 * once, or waits (an error, or the payment's invoice not issued yet), or is held on purpose for the
 * CA (the result says which). The same request id again returns what it recorded.
 */
export async function recordRefund(
  paymentId: string,
  input: RefundInput,
): Promise<ActionResult<RefundRecorded>> {
  await requirePlatformPermission('money.record');
  const id = z.uuid().safeParse(paymentId);
  const parsed = refundSchema.safeParse(input);
  if (!id.success) return actionError(GENERIC_ERROR);
  if (!parsed.success) return fromZodError(parsed.error);

  const supabase = await createClient();
  const { data, error } = await supabase.rpc('platform_record_refund', {
    p_payment_id: id.data,
    p_refund: refundPatch(parsed.data),
  });
  if (error) return onField(error, 'platform_record_refund', REFUND_FIELDS);
  startTaxDocumentJobs();
  refresh();
  return actionOk(parseRefundRecorded(data));
}

/**
 * Corrects an invoice and issues it again: a credit note for all of it and a new invoice from the
 * restaurant's billing details of now, both or neither.
 */
export async function reissueTaxInvoice(
  invoiceId: string,
  input: InvoiceCorrectionInput,
): Promise<ActionResult<InvoiceReissued>> {
  await requirePlatformPermission('money.record');
  const id = z.uuid().safeParse(invoiceId);
  const parsed = invoiceCorrectionSchema.safeParse(input);
  if (!id.success) return actionError(GENERIC_ERROR);
  if (!parsed.success) return fromZodError(parsed.error);

  const supabase = await createClient();
  const { data, error } = await supabase.rpc('platform_reissue_tax_invoice', {
    p_invoice_id: id.data,
    p_request: invoiceCorrectionPatch(parsed.data),
  });
  if (error) return onField(error, 'platform_reissue_tax_invoice', CORRECTION_FIELDS);
  startTaxDocumentJobs();
  refresh();
  return actionOk(parseInvoiceReissued(data));
}

/** Credits in full an invoice that shouldn't have been issued (what its refunds haven't). */
export async function creditTaxInvoiceInError(
  invoiceId: string,
  input: InvoiceCorrectionInput,
): Promise<ActionResult<CreditNoteIssued>> {
  await requirePlatformPermission('money.record');
  const id = z.uuid().safeParse(invoiceId);
  const parsed = invoiceCorrectionSchema.safeParse(input);
  if (!id.success) return actionError(GENERIC_ERROR);
  if (!parsed.success) return fromZodError(parsed.error);

  const supabase = await createClient();
  const { data, error } = await supabase.rpc('platform_credit_tax_invoice_in_error', {
    p_invoice_id: id.data,
    p_request: invoiceCorrectionPatch(parsed.data),
  });
  if (error) return onField(error, 'platform_credit_tax_invoice_in_error', CORRECTION_FIELDS);
  startTaxDocumentJobs();
  refresh();
  return actionOk(parseCreditNoteIssued(data));
}

// ─── Signing on the PC ──────────────────────────────────────────────────────
/**
 * Uploads one PDF signed on the PC, as the signing tool saved it, its name still holding the
 * document's number (form field `file`). It must be the document's unsigned PDF with a signature
 * appended; it is then stored once as the copy the restaurant receives, its email queued and the
 * signing audited, and the email job started so that it goes at once. The same file again is
 * "already signed".
 */
export async function uploadSignedTaxDocument(
  formData: FormData,
): Promise<ActionResult<SignedUpload>> {
  await requirePlatformPermission('money.record');
  const file = formData.get('file');
  if (!(file instanceof File) || file.size === 0) {
    return actionError('Choose a signed PDF to upload.');
  }
  const result = await uploadSignedPdf(
    await createClient(),
    file.name,
    new Uint8Array(await file.arrayBuffer()),
  );
  if (result.ok) {
    if (result.data.emailQueued) startTaxDocumentJobs();
    refresh();
  }
  return result;
}

// ─── Emails ─────────────────────────────────────────────────────────────────
/**
 * Sends a document's email again (a tax invoice's or a credit note's, by its id): one that was
 * refused, failed, found no one to send to, or was sent and is asked for again. It is queued under
 * a new key, so it really goes again, and the email job is started at once. Refused while it is on
 * its way, before the copy the restaurant receives is ready, or with no one to send it to.
 */
export async function sendTaxDocumentAgain(
  documentId: string,
): Promise<ActionResult<EmailQueuedAgain>> {
  await requirePlatformPermission('money.record');
  const id = z.uuid().safeParse(documentId);
  if (!id.success) return actionError(GENERIC_ERROR);

  const supabase = await createClient();
  const { data, error } = await supabase.rpc('platform_send_tax_document_again', {
    p_document_id: id.data,
  });
  if (error) return fromDbError(error, 'platform_send_tax_document_again');
  startTaxDocumentJobs();
  refresh();
  return actionOk(parseEmailQueuedAgain(data));
}
