import 'server-only';

import { createHash } from 'node:crypto';

import { z } from 'zod';

import { todayInIndia } from '@/features/platform/platform';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';

import { parseTaxDocumentHealth, type TaxDocumentHealth } from './attention';
import {
  BILLING_DETAILS_COLUMNS,
  billingDetailsPrefill,
  parseBillingDetails,
  type BillingDetails,
  type BillingDetailsInput,
} from './billing-details';
import {
  parsePendingDocuments,
  type PendingDocuments,
  type PendingFilters,
} from './pending-documents';
import {
  parseRegisterList,
  registerQuery,
  type RegisterFilters,
  type RegisterList,
} from './register-list';
import {
  LISTED_CREDIT_NOTE_COLUMNS,
  LISTED_EMAIL_COLUMNS,
  LISTED_INVOICE_COLUMNS,
  LISTED_PAYMENT_COLUMNS,
  LISTED_PENDING_COLUMNS,
  LISTED_REFUND_COLUMNS,
  restaurantTaxDocuments,
  type RestaurantTaxDocuments,
} from './restaurant-documents';
import { parseSignatureImageInfo, type SignatureImageInfo } from './signature-image';
import {
  INVOICE_SETTINGS_COLUMNS,
  parseInvoiceSettings,
  type InvoiceSettings,
  type SupplierParticulars,
} from './supplier';

/**
 * A restaurant's billing details (docs/DECISIONS.md SA-105), or null before the first save. Read
 * as the signed-in user: its owners and the team members who see money (money.view) get them,
 * anyone else null.
 */
export async function getBillingDetails(restaurantId: string): Promise<BillingDetails | null> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('restaurant_billing_details')
    .select(BILLING_DETAILS_COLUMNS)
    .eq('restaurant_id', restaurantId)
    .maybeSingle();
  if (error) throw new Error(`Could not load the billing details: ${error.message}`);
  return data ? parseBillingDetails(data) : null;
}

/** A first draft of the details from the restaurant's own profile, for a form with none saved. */
export async function getBillingDetailsPrefill(restaurantId: string): Promise<BillingDetailsInput> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('restaurants')
    .select('name, legal_name, address_line, city, state, pincode, gstin')
    .eq('id', restaurantId)
    .single();
  if (error) throw new Error(`Could not load the restaurant: ${error.message}`);
  return billingDetailsPrefill(data);
}

/**
 * The invoice section of Platform settings (docs/DECISIONS.md SA-106, SA-108), read as the
 * signed-in team member (platform admins read the settings row).
 */
export async function getInvoiceSettings(): Promise<InvoiceSettings> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('platform_settings')
    .select(INVOICE_SETTINGS_COLUMNS)
    .eq('id', 1)
    .single();
  if (error) throw new Error(`Could not load the invoice settings: ${error.message}`);
  return parseInvoiceSettings(data);
}

/**
 * The director's signature image documents are drawn with now (docs/DECISIONS.md SA-113), as the
 * Invoices section of Platform settings shows it, or null while none is uploaded: read as the
 * signed-in team member (settings.manage; public.platform_invoice_signature checks it).
 */
export async function getSignatureImageInfo(): Promise<SignatureImageInfo | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc('platform_invoice_signature', {});
  if (error) throw new Error(`Could not load the signature image: ${error.message}`);
  return data === null ? null : parseSignatureImageInfo(data);
}

/**
 * That image's PNG, as uploaded, for its preview (settings.manage), checked whole against its
 * SHA-256; null while none is uploaded.
 */
export async function getSignatureImagePng(): Promise<Uint8Array | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc('platform_invoice_signature', { p_png: true });
  if (error) throw new Error(`Could not load the signature image: ${error.message}`);
  if (data === null) return null;
  const info = parseSignatureImageInfo(data);
  const png = new Uint8Array(
    Buffer.from(z.object({ png: z.string().min(1) }).parse(data).png, 'base64'),
  );
  if (createHash('sha256').update(png).digest('hex') !== info.sha256) {
    throw new Error('The signature image did not arrive whole');
  }
  return png;
}

/**
 * MenuMesh's particulars as the supplier, for documents made where no one is signed in (the
 * invoice job, a sample PDF): read with the service role. An issued invoice keeps its own copy.
 */
export async function getSupplierParticulars(): Promise<SupplierParticulars> {
  const { data, error } = await createAdminClient()
    .from('platform_settings')
    .select(INVOICE_SETTINGS_COLUMNS)
    .eq('id', 1)
    .single();
  if (error) throw new Error(`Could not load the supplier's particulars: ${error.message}`);
  return parseInvoiceSettings(data).supplier;
}

/**
 * Which of these restaurants have billing details (docs/DECISIONS.md SA-105), for the forms that
 * need them first (a payment recorded by hand, a payment link): read as the team member
 * (money.view), so the result is empty for anyone else.
 */
export async function getRestaurantsWithBillingDetails(
  restaurantIds: readonly string[],
): Promise<Set<string>> {
  if (restaurantIds.length === 0) return new Set();
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('restaurant_billing_details')
    .select('restaurant_id')
    .in('restaurant_id', [...restaurantIds]);
  if (error) throw new Error(`Could not load the billing details: ${error.message}`);
  return new Set(data.map((row) => row.restaurant_id));
}

/**
 * When GST invoices began (platform_settings.tax_invoices_from, set by the release and never by a
 * form): money received before it was invoiced by hand (docs/DECISIONS.md SA-101).
 */
export async function getTaxInvoicesFrom(): Promise<string> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('platform_settings')
    .select('tax_invoices_from')
    .eq('id', 1)
    .single();
  if (error) throw new Error(`Could not load when GST invoices began: ${error.message}`);
  return data.tax_invoices_from;
}

/** The India day GST invoices began: recording money received before it asks so. */
export async function getTaxInvoicesFromDay(): Promise<string> {
  return todayInIndia(new Date(await getTaxInvoicesFrom()));
}

/**
 * A restaurant's tax invoices and credit notes, each payment's and their emails, as its owner's
 * Subscription page and the team's Billing tab list them (docs/DECISIONS.md SA-103, SA-109). Read as
 * the signed-in user: its owners and money.view get them; anyone else gets nothing.
 */
export async function getRestaurantTaxDocuments(
  restaurantId: string,
): Promise<RestaurantTaxDocuments> {
  const supabase = await createClient();
  const [payments, invoices, creditNotes, emails, refunds, pending] = await Promise.all([
    supabase
      .from('subscription_payments')
      .select(LISTED_PAYMENT_COLUMNS)
      .eq('restaurant_id', restaurantId),
    supabase
      .from('tax_invoices')
      .select(LISTED_INVOICE_COLUMNS)
      .eq('restaurant_id', restaurantId)
      .order('issued_at'),
    supabase
      .from('tax_credit_notes')
      .select(LISTED_CREDIT_NOTE_COLUMNS)
      .eq('restaurant_id', restaurantId)
      .order('issued_at'),
    supabase
      .from('tax_document_emails')
      .select(LISTED_EMAIL_COLUMNS)
      .eq('restaurant_id', restaurantId),
    supabase
      .from('subscription_refunds')
      .select(LISTED_REFUND_COLUMNS)
      .eq('restaurant_id', restaurantId),
    supabase
      .from('tax_document_pending')
      .select(LISTED_PENDING_COLUMNS)
      .eq('restaurant_id', restaurantId)
      .is('resolved_at', null),
  ]);
  for (const read of [payments, invoices, creditNotes, emails, refunds, pending]) {
    if (read.error) throw new Error(`Could not load the tax documents: ${read.error.message}`);
  }
  return restaurantTaxDocuments({
    payments: payments.data ?? [],
    invoices: invoices.data ?? [],
    creditNotes: creditNotes.data ?? [],
    emails: emails.data ?? [],
    refunds: refunds.data ?? [],
    pending: pending.data ?? [],
  });
}

/**
 * A page of the GST register (docs/DECISIONS.md SA-112): the tax invoices and credit notes
 * issued, as the filters ask, with each one's restaurant and email (money.view; the database
 * checks it).
 */
export async function listTaxDocuments(filters: RegisterFilters): Promise<RegisterList> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc('platform_list_tax_documents', {
    p_filters: registerQuery(filters),
  });
  if (error) throw new Error(`Could not load the GST register: ${error.message}`);
  return parseRegisterList(data);
}

/**
 * A page of one list of Pending and held (docs/DECISIONS.md SA-101, SA-110): invoices not issued,
 * credit notes waiting or held, refunds with no credit note, with every list's count (money.view;
 * the database checks it).
 */
export async function listPendingTaxDocuments(filters: PendingFilters): Promise<PendingDocuments> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc('platform_list_pending_tax_documents', {
    p_filters: { list: filters.list, page: filters.page },
  });
  if (error) throw new Error(`Could not load the pending tax documents: ${error.message}`);
  return parsePendingDocuments(data);
}

/**
 * How GST invoice work stands (docs/DECISIONS.md SA-101, SA-108 to SA-111): what
 * private.tax_document_health() counts, for System health (money.view; the database checks it).
 */
export async function getTaxDocumentHealth(): Promise<TaxDocumentHealth> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc('platform_tax_document_health');
  if (error) throw new Error(`Could not load the GST invoice checks: ${error.message}`);
  return parseTaxDocumentHealth(data);
}
