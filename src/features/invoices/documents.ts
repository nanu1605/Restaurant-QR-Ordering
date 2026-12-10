import 'server-only';

import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { dbErrorCode, type DbErrorLike } from '@/lib/db-errors';
import { createAdminClient } from '@/lib/supabase/admin';
import type { Database } from '@/types/database';

import { renderTaxDocumentPdf, type SignatureImage } from './pdf/render';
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
 * receives, and nothing while it is being signed; money.view either); for a document with no PDF
 * yet, the copy drawn from the document's own copy (the "unsigned" one, which for a document
 * signed with the director's signature image carries that image, SA-113) and stored, once, by the
 * server; and the signed copy, from the PC or a signing service (SA-108), stored once after the
 * database's checks.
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

/** A stored PDF as the database sends it (base64), checked whole against its SHA-256. */
function storedPdf(data: unknown): TaxDocumentPdf {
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

/**
 * A page of stored PDFs, as public.platform_tax_document_pdfs and
 * public.restaurant_export_tax_document_pdfs send them, each checked whole.
 */
export function parseStoredPdfs(data: unknown): TaxDocumentPdf[] {
  return z.array(z.unknown()).parse(data).map(storedPdf);
}

/**
 * The PDF of a document (an invoice or a credit note, by its id; `only` its kind, when it is known)
 * the caller may download, as stored: `variant` null for the default copy. Null when there is none
 * to give, which says nothing about whether the document exists.
 */
export async function getTaxDocumentPdf(
  supabase: Client,
  id: string,
  variant: PdfVariant | null,
  only?: TaxDocumentKind,
): Promise<TaxDocumentPdf | null> {
  for (const kind of only ? [only] : TAX_DOCUMENT_KINDS) {
    const { data, error } = await supabase.rpc('tax_document_pdf', {
      p_kind: kind,
      p_id: id,
      ...(variant ? { p_variant: variant } : {}),
    });
    if (error) throw new Error(`Could not load the document's PDF: ${error.message}`);
    if (data === null) continue;
    return storedPdf(data);
  }
  return null;
}

/**
 * A document's copy, as the caller may read it (row level security: its owners and money.view),
 * or null; `only` its kind, when it is known.
 */
export async function getTaxDocumentSnapshot(
  supabase: Client,
  id: string,
  only?: TaxDocumentKind,
): Promise<TaxDocumentSnapshot | null> {
  if (only !== 'credit_note') {
    const invoice = await supabase
      .from('tax_invoices')
      .select(TAX_INVOICE_PDF_COLUMNS)
      .eq('id', id)
      .maybeSingle();
    if (invoice.error) throw new Error(`Could not load the invoice: ${invoice.error.message}`);
    if (invoice.data) return parseInvoiceSnapshot(invoice.data);
    if (only === 'invoice') return null;
  }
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

const storedSignatureSchema = z.object({
  id: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  png: z.string().min(1),
});

/**
 * The version of the signature image a document names (SA-113), as stored, read with the service
 * role (public.invoice_signature_image) and checked whole against its SHA-256.
 */
export async function loadSignatureImage(admin: Client, id: string): Promise<SignatureImage> {
  const { data, error } = await admin.rpc('invoice_signature_image', { p_id: id });
  if (error) throw new Error(`Could not load the signature image: ${error.message}`);
  if (data === null) throw new Error(`The signature image ${id} is not stored`);
  const stored = storedSignatureSchema.parse(data);
  const png = new Uint8Array(Buffer.from(stored.png, 'base64'));
  if (stored.id !== id || sha256(png) !== stored.sha256) {
    throw new Error(`The signature image ${id} did not arrive whole`);
  }
  return { id, png };
}

/**
 * Draws a document's PDF from its copy and stores it as its "unsigned" copy (as drawn), with the
 * service role (the caller has checked who asked): once, so drawing it again changes nothing. A
 * document signed with the signature image is drawn with the version it names. For one that isn't
 * signed afterwards (none, image) this is the copy the restaurant receives, and its email waits
 * from now (public.store_unsigned_tax_document). Returns the PDF. `admin`: the service role's
 * client, when the caller has one (the job).
 */
export async function drawAndStoreUnsignedPdf(
  doc: TaxDocumentSnapshot,
  admin: Client = createAdminClient(),
): Promise<Uint8Array> {
  const signature =
    doc.signingMode === 'image' && doc.signatureImageId
      ? await loadSignatureImage(admin, doc.signatureImageId)
      : null;
  const bytes = await renderTaxDocumentPdf(doc, signature);
  const { error } = await admin.rpc('store_unsigned_tax_document', {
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

const storedSignedSchema = z.object({
  kind: z.enum(TAX_DOCUMENT_KINDS),
  id: z.uuid(),
  number: z.string().regex(/^(MM|CN)\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/),
  stored: z.boolean(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  email_queued: z.boolean(),
});

export type SignedPdfStored = {
  kind: TaxDocumentKind;
  id: string;
  number: string;
  /** False when this very file was stored already. */
  stored: boolean;
  /** Whether the document's email was queued now. */
  emailQueued: boolean;
};

/**
 * Stores a document's signed PDF (public.store_signed_tax_document) as the client's caller: a team
 * member with money.record for a document signed on the PC, or the server (the service role) for
 * one a signing service signed. The database checks the file again against the unsigned PDF,
 * stores it once, queues the document's email and audits the signing, in one transaction; a
 * refusal comes back as its error.
 */
export async function storeSignedPdf(
  supabase: Client,
  doc: { kind: TaxDocumentKind; id: string },
  bytes: Uint8Array,
): Promise<{ data: SignedPdfStored; error: null } | { data: null; error: DbErrorLike }> {
  const { data, error } = await supabase.rpc('store_signed_tax_document', {
    p_kind: doc.kind,
    p_id: doc.id,
    p_pdf: Buffer.from(bytes).toString('base64'),
  });
  if (error) return { data: null, error };
  const stored = storedSignedSchema.parse(data);
  if (stored.sha256 !== sha256(bytes)) {
    throw new Error(`The signed PDF stored for ${stored.number} is not the one sent`);
  }
  return {
    data: {
      kind: stored.kind,
      id: stored.id,
      number: stored.number,
      stored: stored.stored,
      emailQueued: stored.email_queued,
    },
    error: null,
  };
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
