import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { csvDateTime, paiseToRupees, toCsv } from '@/features/reports/csv';
import { DEFAULT_TIMEZONE } from '@/lib/config';
import { zipArchive, zipBinaryEntry, zipEntry, type ZipEntry } from '@/lib/zip';
import type { Database } from '@/types/database';

import {
  drawAndStoreUnsignedPdf,
  getTaxDocumentPdf,
  getTaxDocumentSnapshot,
  TAX_DOCUMENT_KINDS,
  TaxDocumentPdfMismatchError,
} from './documents';
import { PdfLayoutError } from './pdf/layout';
import { PdfTextError } from './pdf/render';
import { taxDocumentFilename, type TaxDocumentKind } from './pdf/snapshot';
import { sha256Hex, type UnsignedPdf } from './signed-pdf';
import { SIGNING_BATCH_MAX } from './signing';

/**
 * The batches signed on the PC (docs/DECISIONS.md SA-108): what waits to be signed, and the ZIP
 * the team downloads of it, the unsigned PDFs named by their numbers with a manifest.
 */

type Client = SupabaseClient<Database>;

export type DocumentToSign = {
  kind: TaxDocumentKind;
  id: string;
  number: string;
  /** YYYY-MM-DD, India. */
  issueDate: string;
  issuedAt: string;
  totalPaise: number;
  /** The unsigned PDF as stored, or null before it is drawn. */
  unsigned: UnsignedPdf | null;
};

export type DocumentsToSign = {
  /** How many wait in all, of which `documents` are the oldest. */
  waiting: number;
  oldestIssuedAt: string | null;
  documents: DocumentToSign[];
};

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const toSignSchema = z.object({
  waiting: z.number().int().min(0),
  oldest_issued_at: z.string().nullable(),
  documents: z.array(
    z.object({
      kind: z.enum(TAX_DOCUMENT_KINDS),
      id: z.uuid(),
      number: z.string().regex(/^(MM|CN)\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/),
      issue_date: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/),
      issued_at: z.string().min(1),
      total_paise: z.number().int().min(0),
      unsigned: z.boolean(),
      unsigned_size: z.number().int().positive().nullable(),
      unsigned_sha256: sha256.nullable(),
    }),
  ),
});

/** public.platform_tax_documents_to_sign's answer. */
export function parseDocumentsToSign(data: unknown): DocumentsToSign {
  const parsed = toSignSchema.parse(data);
  return {
    waiting: parsed.waiting,
    oldestIssuedAt: parsed.oldest_issued_at,
    documents: parsed.documents.map((doc) => ({
      kind: doc.kind,
      id: doc.id,
      number: doc.number,
      issueDate: doc.issue_date,
      issuedAt: doc.issued_at,
      totalPaise: doc.total_paise,
      unsigned:
        doc.unsigned && doc.unsigned_size !== null && doc.unsigned_sha256 !== null
          ? { size: doc.unsigned_size, sha256: doc.unsigned_sha256 }
          : null,
    })),
  };
}

/** The documents waiting to be signed on the PC, oldest first (money.view; the database checks). */
export async function listDocumentsToSign(
  supabase: Client,
  limit: number = SIGNING_BATCH_MAX,
): Promise<DocumentsToSign> {
  const { data, error } = await supabase.rpc('platform_tax_documents_to_sign', { p_limit: limit });
  if (error) throw new Error(`Could not list the documents to sign: ${error.message}`);
  return parseDocumentsToSign(data);
}

const KIND_LABELS: Record<TaxDocumentKind, string> = {
  invoice: 'Tax invoice',
  credit_note: 'Credit note',
};

export type ManifestRow = {
  file: string;
  number: string;
  kind: TaxDocumentKind;
  issueDate: string;
  totalPaise: number;
  sha256: string;
};

/**
 * manifest.csv: a row a PDF in the batch, to tick off as they are signed. No names or addresses:
 * the number, the kind, the date, the total and the unsigned file's SHA-256. Written as every CSV
 * here is (toCsv: text a spreadsheet would read as a formula is prefixed).
 */
export function manifestCsv(rows: ManifestRow[]): string {
  return toCsv({
    headers: ['File', 'Number', 'Kind', 'Issued on', 'Total (Rs)', 'Unsigned SHA-256'],
    rows: rows.map((row) => [
      row.file,
      row.number,
      KIND_LABELS[row.kind],
      row.issueDate,
      paiseToRupees(row.totalPaise),
      row.sha256,
    ]),
  });
}

export type SigningBatch = {
  zip: Buffer;
  filename: string;
  /** PDFs in the ZIP. */
  documents: number;
  /** Of those, drawn (and stored) now. */
  drawn: number;
  /** Numbers of documents left out because they couldn't be drawn. */
  failed: string[];
  /** How many wait in all. */
  waiting: number;
};

/** Errors that mean one document can't be drawn (the renderer's refusals, a changed drawing). */
function undrawable(error: unknown): boolean {
  return (
    error instanceof PdfTextError ||
    error instanceof PdfLayoutError ||
    error instanceof TaxDocumentPdfMismatchError
  );
}

/**
 * The batch to sign: the unsigned PDFs of the oldest documents waiting, at most SIGNING_BATCH_MAX,
 * each named by its number (MM-2026-27-00001.pdf, as the upload expects it back), and
 * manifest.csv. A document with no PDF yet has it drawn from its copy and stored first, with the
 * service role (once: the same copy always draws the same bytes); one that can't be drawn is left
 * out and named in `failed`. Null when nothing waits. As the team member (money.record checked by
 * the route; the database checks money.view).
 */
export async function buildSigningBatch(
  supabase: Client,
  at: Date = new Date(),
): Promise<SigningBatch | null> {
  const list = await listDocumentsToSign(supabase, SIGNING_BATCH_MAX);
  if (list.documents.length === 0) return null;

  const entries: ZipEntry[] = [];
  const rows: ManifestRow[] = [];
  const failed: string[] = [];
  let drawn = 0;
  for (const doc of list.documents) {
    let bytes: Uint8Array | null = null;
    try {
      if (doc.unsigned) {
        bytes = (await getTaxDocumentPdf(supabase, doc.id, 'unsigned', doc.kind))?.bytes ?? null;
      } else {
        const snapshot = await getTaxDocumentSnapshot(supabase, doc.id);
        if (snapshot) {
          bytes = await drawAndStoreUnsignedPdf(snapshot);
          drawn += 1;
        }
      }
    } catch (error) {
      if (!undrawable(error)) throw error;
    }
    if (!bytes) {
      failed.push(doc.number);
      continue;
    }
    const file = taxDocumentFilename(doc.number);
    entries.push(await zipBinaryEntry(file, bytes));
    rows.push({
      file,
      number: doc.number,
      kind: doc.kind,
      issueDate: doc.issueDate,
      totalPaise: doc.totalPaise,
      sha256: sha256Hex(bytes),
    });
  }
  if (rows.length > 0) entries.push(await zipEntry('manifest.csv', manifestCsv(rows)));
  const stamp = csvDateTime(at.toISOString(), DEFAULT_TIMEZONE).replace(' ', '-').replace(':', '');
  return {
    // Dated by India's clock, as the PC that unzips it shows them (and as the file's name says).
    zip: zipArchive(entries, at, DEFAULT_TIMEZONE),
    filename: `menumesh-to-sign-${stamp}.zip`,
    documents: rows.length,
    drawn,
    failed,
    waiting: list.waiting,
  };
}
