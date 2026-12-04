import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import { DEFAULT_TIMEZONE } from '@/lib/config';
import { zipArchive, zipBinaryEntry, zipEntry, type ZipEntry } from '@/lib/zip';
import type { Database } from '@/types/database';

import { parseStoredPdfs } from './documents';
import {
  ARCHIVE_MAX_PDF_BYTES,
  archivePlan,
  missingPdfsText,
  parseRegisterPage,
  pdfPages,
  pdfPath,
  registerFiles,
  type RegisterDocument,
  type RegisterPeriod,
} from './register';

/**
 * The CA's monthly GST export and the financial year's archive (docs/DECISIONS.md SA-112), as the
 * team member asking (money.view; the database checks it again, with the second factor). Both read
 * the register a page at a time; the archive also reads the stored PDFs a few at a time, and is
 * weighed first from the sizes the register gives. Everything is built in memory: nothing is
 * written to disk (the container's /tmp is 64 MB).
 */

type Client = SupabaseClient<Database>;

/** Documents a register page. */
export const REGISTER_PAGE = 1000;
/** PDFs read at a time: at most this many bytes and documents a call (the database takes 16 MiB). */
export const PDF_PAGE_BYTES = 8 * 1024 * 1024;
export const PDF_PAGE_IDS = 50;

/** Every document issued in the period, invoices first, by number. */
export async function readRegister(
  supabase: Client,
  period: RegisterPeriod,
): Promise<RegisterDocument[]> {
  const documents: RegisterDocument[] = [];
  let after: string | null = null;
  for (;;) {
    const { data, error } = await supabase.rpc('platform_tax_register', {
      p_from: period.from,
      p_to: period.to,
      p_limit: REGISTER_PAGE,
      ...(after ? { p_after: after } : {}),
    });
    if (error) throw new Error(`Could not read the register: ${error.message}`);
    const page = parseRegisterPage(data);
    documents.push(...page.documents);
    if (page.next === null) return documents;
    if (page.next === after) throw new Error('The register did not move on to its next page');
    after = page.next;
  }
}

const countKinds = (documents: RegisterDocument[]) => {
  const invoices = documents.filter((doc) => doc.kind === 'invoice').length;
  return { invoices, creditNotes: documents.length - invoices };
};

async function textEntries(files: { name: string; text: string }[]): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = [];
  for (const file of files) entries.push(await zipEntry(file.name, file.text));
  return entries;
}

export type RegisterExport = {
  zip: Buffer;
  filename: string;
  invoices: number;
  creditNotes: number;
};

/** The month's ZIP of CSVs for GSTR-1 (README.txt first), dated by India's clock. */
export async function buildRegisterExport(
  supabase: Client,
  period: RegisterPeriod,
  at: Date = new Date(),
): Promise<RegisterExport> {
  const documents = await readRegister(supabase, period);
  const entries = await textEntries(registerFiles(documents, period, at));
  return {
    zip: zipArchive(entries, at, DEFAULT_TIMEZONE),
    filename: `menumesh-gst-${period.label}.zip`,
    ...countKinds(documents),
  };
}

export type RegisterArchive =
  | { tooLarge: true; documents: number; pdfBytes: number }
  | {
      tooLarge: false;
      zip: Buffer;
      filename: string;
      documents: number;
      pdfs: number;
      /** Numbers of the documents with no PDF in the archive. */
      missing: string[];
      pdfBytes: number;
    };

/**
 * The period's archive: the same CSVs, and every document's stored PDF under invoices/ and
 * credit_notes/ (its signed copy where one is stored, else its unsigned one: named by its number
 * when it is the copy the restaurant receives, …-unsigned.pdf while it waits to be signed), with
 * pdfs_missing.txt naming any document that has none. Weighed first: over ARCHIVE_MAX_PDF_BYTES of
 * PDFs it is not built (tooLarge), and nothing else is read.
 */
export async function buildRegisterArchive(
  supabase: Client,
  period: RegisterPeriod,
  at: Date = new Date(),
): Promise<RegisterArchive> {
  const documents = await readRegister(supabase, period);
  const plan = archivePlan(documents);
  if (plan.bytes > ARCHIVE_MAX_PDF_BYTES) {
    return { tooLarge: true, documents: documents.length, pdfBytes: plan.bytes };
  }
  const entries = await textEntries(registerFiles(documents, period, at, true));
  const missingIds = new Set(plan.missing.map((doc) => doc.id));
  let pdfs = 0;
  for (const page of pdfPages(plan.pdfs, PDF_PAGE_BYTES, PDF_PAGE_IDS)) {
    const { data, error } = await supabase.rpc('platform_tax_document_pdfs', {
      p_ids: page.map((pdf) => pdf.id),
    });
    if (error) throw new Error(`Could not read the PDFs: ${error.message}`);
    const read = new Map(parseStoredPdfs(data).map((pdf) => [pdf.id, pdf]));
    for (const wanted of page) {
      const pdf = read.get(wanted.id);
      if (!pdf) {
        missingIds.add(wanted.id);
        continue;
      }
      entries.push(await zipBinaryEntry(pdfPath(pdf.kind, pdf.number, pdf.deliverable), pdf.bytes));
      pdfs += 1;
    }
  }
  // In register order: invoices first, by number.
  const missing = documents.filter((doc) => missingIds.has(doc.id)).map((doc) => doc.number);
  if (missing.length > 0)
    entries.push(await zipEntry('pdfs_missing.txt', missingPdfsText(missing)));
  return {
    tooLarge: false,
    zip: zipArchive(entries, at, DEFAULT_TIMEZONE),
    filename: `menumesh-gst-archive-${period.label}.zip`,
    documents: documents.length,
    pdfs,
    missing,
    pdfBytes: plan.bytes,
  };
}

/**
 * A ZIP download: never cached or sniffed, saved under its name. Its bytes go out as they are, as
 * a stream of the one buffer: a buffer given as the body would be copied whole first (an archive
 * is up to about 100 MB).
 */
export function zipResponse(zip: Buffer, filename: string): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(zip.buffer, zip.byteOffset, zip.byteLength));
      controller.close();
    },
  });
  return new Response(body, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(zip.byteLength),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** A plain refusal or message, never cached. */
export function textResponse(text: string, status: number): Response {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
  });
}
