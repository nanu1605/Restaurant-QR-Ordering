import 'server-only';

import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { dbErrorCode } from '@/lib/db-errors';
import { createAdminClient } from '@/lib/supabase/admin';
import type { Database } from '@/types/database';

import { renderTaxDocumentPdf } from './pdf/render';
import {
  parseCreditNoteSnapshot,
  parseInvoiceSnapshot,
  TAX_CREDIT_NOTE_PDF_COLUMNS,
  TAX_INVOICE_PDF_COLUMNS,
  type TaxDocumentKind,
  type TaxDocumentSnapshot,
} from './pdf/snapshot';

/**
 * The PDFs of MenuMesh's tax invoices and credit notes (docs/DECISIONS.md SA-103, SA-107), kept in
 * the database (public.tax_document_files): the copy a caller may download, through
 * public.tax_document_pdf, which decides who gets which copy (the restaurant's owner the copy it
 * receives, and nothing while it is being signed; money.view either); and, for a document with no
 * PDF yet, the unsigned copy drawn from the document's own copy and stored, once, by the server.
 */

export const TAX_DOCUMENT_KINDS = ['invoice', 'credit_note'] as const;
export const PDF_VARIANTS = ['unsigned', 'signed'] as const;
export type PdfVariant = (typeof PDF_VARIANTS)[number];

type Client = SupabaseClient<Database>;

export type TaxDocumentPdf = {
  kind: TaxDocumentKind;
  id: string;
  number: string;
  variant: PdfVariant;
  /** Whether this is the copy the restaurant receives. */
  deliverable: boolean;
  bytes: Uint8Array;
};

const storedPdfSchema = z.object({
  kind: z.enum(TAX_DOCUMENT_KINDS),
  id: z.uuid(),
  number: z.string().regex(/^(MM|CN)\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/),
  variant: z.enum(PDF_VARIANTS),
  deliverable: z.boolean(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  pdf: z.string().min(1),
});

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The PDF of a document (an invoice or a credit note, by its id) the caller may download, as
 * stored: `variant` null for the default copy. Null when there is none to give, which says nothing
 * about whether the document exists.
 */
export async function getTaxDocumentPdf(
  supabase: Client,
  id: string,
  variant: PdfVariant | null,
): Promise<TaxDocumentPdf | null> {
  for (const kind of TAX_DOCUMENT_KINDS) {
    const { data, error } = await supabase.rpc('tax_document_pdf', {
      p_kind: kind,
      p_id: id,
      ...(variant ? { p_variant: variant } : {}),
    });
    if (error) throw new Error(`Could not load the document's PDF: ${error.message}`);
    if (data === null) continue;
    const stored = storedPdfSchema.parse(data);
    const bytes = new Uint8Array(Buffer.from(stored.pdf, 'base64'));
    if (sha256(bytes) !== stored.sha256) {
      throw new Error(`The PDF of ${stored.number} did not arrive whole`);
    }
    return {
      kind: stored.kind,
      id: stored.id,
      number: stored.number,
      variant: stored.variant,
      deliverable: stored.deliverable,
      bytes,
    };
  }
  return null;
}

/**
 * A document's copy, as the caller may read it (row level security: its owners and money.view),
 * or null.
 */
export async function getTaxDocumentSnapshot(
  supabase: Client,
  id: string,
): Promise<TaxDocumentSnapshot | null> {
  const invoice = await supabase
    .from('tax_invoices')
    .select(TAX_INVOICE_PDF_COLUMNS)
    .eq('id', id)
    .maybeSingle();
  if (invoice.error) throw new Error(`Could not load the invoice: ${invoice.error.message}`);
  if (invoice.data) return parseInvoiceSnapshot(invoice.data);
  const note = await supabase
    .from('tax_credit_notes')
    .select(TAX_CREDIT_NOTE_PDF_COLUMNS)
    .eq('id', id)
    .maybeSingle();
  if (note.error) throw new Error(`Could not load the credit note: ${note.error.message}`);
  return note.data ? parseCreditNoteSnapshot(note.data) : null;
}

/** A PDF drawn now for a document is not the one stored for it: the drawing changed. */
export class TaxDocumentPdfMismatchError extends Error {
  constructor(readonly number: string) {
    super(`The PDF drawn for ${number} differs from the one stored`);
    this.name = 'TaxDocumentPdfMismatchError';
  }
}

/**
 * Draws a document's unsigned PDF from its copy and stores it, with the service role (the caller
 * has checked who asked): once, so drawing it again changes nothing. For a document that isn't
 * signed this is the copy the restaurant receives, and its email waits from now
 * (public.store_unsigned_tax_document). Returns the PDF.
 */
export async function drawAndStoreUnsignedPdf(doc: TaxDocumentSnapshot): Promise<Uint8Array> {
  const bytes = await renderTaxDocumentPdf(doc);
  const { error } = await createAdminClient().rpc('store_unsigned_tax_document', {
    p_kind: doc.kind,
    p_id: doc.id,
    p_pdf: Buffer.from(bytes).toString('base64'),
  });
  if (error) {
    if (dbErrorCode(error) === 'TAX_DOCUMENT_PDF_MISMATCH') {
      throw new TaxDocumentPdfMismatchError(doc.number);
    }
    throw new Error(`Could not store the PDF of ${doc.number}: ${error.message}`);
  }
  return bytes;
}

/** A PDF download: never cached, never sniffed, saved under the document's number. */
export function pdfResponse(bytes: Uint8Array, filename: string): Response {
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(bytes.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
