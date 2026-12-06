import { readdirSync, readFileSync } from 'node:fs';

import { PDFDocument } from 'pdf-lib';
import { beforeAll, describe, expect, it } from 'vitest';

import { SIGNATURE_BOX } from '@/features/invoices/pdf/layout';
import { renderTaxDocumentPdf } from '@/features/invoices/pdf/render';
import {
  appendsTo,
  sha256Hex,
  signedPdfProblem,
  startsAsPdf,
  type UnsignedPdf,
} from '@/features/invoices/signed-pdf';
import {
  numberFromFileName,
  SIGNATURE_BOX_MARGIN,
  SIGNED_PDF_MAX_BYTES,
  SIGNED_PDF_PROBLEMS,
  SIGNING_BATCH_MAX,
} from '@/features/invoices/signing';
import { dbErrorMessage, SIGNED_PDF_MESSAGES } from '@/lib/db-errors';

import { fakeSign, tamperPrefix, type FakeSignatureVariant } from '../fake-signature';
import { readPdf } from './pdf-reader';
import { interInvoice, intraInvoice, refundCreditNote } from './tax-document-fixtures';

// The checks on a PDF signed on the PC (docs/DECISIONS.md SA-108; design E "Checks on an
// uploaded signed PDF"), against real invoice and credit note PDFs with a made-up signature
// appended as a signing tool appends one (tests/fake-signature.ts), and each way it can be wrong.
// The database makes the same checks (pgTAP 698); the codes are held together here.

const MIGRATIONS = readdirSync('supabase/migrations')
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => readFileSync(`supabase/migrations/${name}`, 'utf8'));
/** A function's latest definition across the migrations. */
function latestDefinition(name: string): string {
  for (const text of [...MIGRATIONS].reverse()) {
    const start = text.search(
      new RegExp(`create (or replace )?function ${name.replace('.', '\\.')}\\(`),
    );
    if (start >= 0) return text.slice(start, text.indexOf('\n$$;', start));
  }
  return '';
}

let unsigned: Uint8Array;
let info: UnsignedPdf;
let signed: Uint8Array;

beforeAll(async () => {
  unsigned = await renderTaxDocumentPdf(intraInvoice());
  info = { size: unsigned.length, sha256: sha256Hex(unsigned) };
  signed = await fakeSign(unsigned);
});

describe('a file’s name', () => {
  it('names its document as the batch wrote it, also with what a signing tool adds', () => {
    expect(numberFromFileName('MM-2026-27-00001.pdf')).toBe('MM/2026-27/00001');
    expect(numberFromFileName('MM-2026-27-00001_signed.pdf')).toBe('MM/2026-27/00001');
    expect(numberFromFileName('signed-CN-2026-27-00042 (1).PDF')).toBe('CN/2026-27/00042');
    expect(numberFromFileName('mm-2026-27-00007-signed.pdf')).toBe('MM/2026-27/00007');
    expect(numberFromFileName('MM-2026-27-00001 MM-2026-27-00001.pdf')).toBe('MM/2026-27/00001');
  });

  it('names nothing without a number, with two, or with one that isn’t a document’s', () => {
    expect(numberFromFileName('invoice.pdf')).toBeNull();
    expect(numberFromFileName('MM-2026-27-00001_MM-2026-27-00002.pdf')).toBeNull();
    expect(numberFromFileName('MM-2026-27-000012.pdf')).toBeNull();
    expect(numberFromFileName('XMM-2026-27-00001.pdf')).toBeNull();
    expect(numberFromFileName('MM-2026-28-00001.pdf')).toBeNull();
    expect(numberFromFileName('MM-2026-27-00000.pdf')).toBeNull();
    expect(numberFromFileName('MM_2026_27_00001.pdf')).toBeNull();
  });
});

describe('a signed PDF', () => {
  it('is the unsigned PDF, byte for byte, with a signature appended', () => {
    expect(startsAsPdf(signed)).toBe(true);
    expect(appendsTo(signed, info)).toBe(true);
    expect(signedPdfProblem(signed, info)).toBeNull();
  });

  it('passes for a credit note too, and a viewer reads it whole, its signature in the box', async () => {
    const note = await renderTaxDocumentPdf(refundCreditNote());
    const noteSigned = await fakeSign(note);
    expect(signedPdfProblem(noteSigned, { size: note.length, sha256: sha256Hex(note) })).toBeNull();

    const read = await readPdf(signed);
    expect(read.warnings).toEqual([]);
    expect(read.pages).toBe(1);
    expect(read.text).toContain('MM/2026-27/00001');
    expect(read.annotations).toEqual([
      {
        subtype: 'Widget',
        fieldType: 'Sig',
        rect: [SIGNATURE_BOX.llx, SIGNATURE_BOX.lly, SIGNATURE_BOX.urx, SIGNATURE_BOX.ury],
      },
    ]);
  });

  it('passes with a cross-reference stream in place of the table, which a viewer reads too', async () => {
    const streamed = await fakeSign(unsigned, 'xref_stream');
    expect(signedPdfProblem(streamed, info)).toBeNull();
    const read = await readPdf(streamed);
    expect(read.warnings).toEqual([]);
    expect(read.annotations).toHaveLength(1);
  });

  it.each<FakeSignatureVariant>([
    'no_line_break',
    'crlf',
    'nested_signature',
    'no_type',
    'trailing_white_space',
    'nul_white_space',
    'invisible',
  ])('passes as signing tools also write it: %s', async (variant) => {
    const file = await fakeSign(unsigned, variant);
    expect(signedPdfProblem(file, info)).toBeNull();
    const read = await readPdf(file);
    expect(read.warnings).toEqual([]);
    expect(read.text).toContain('MM/2026-27/00001');
  });

  it('takes the update of an iText-based tool, written straight after the line feed the PDF ends with', async () => {
    // pdf-lib saves "%%EOF" with no line end; the renderer adds one (render.ts endWithLineFeed).
    const saved = unsigned.subarray(0, unsigned.length - 1);
    expect(Buffer.from(saved).toString('latin1').endsWith('%%EOF')).toBe(true);
    expect(unsigned[unsigned.length - 1]).toBe(0x0a);
    const glued = await fakeSign(unsigned, 'no_line_break');
    expect(
      Buffer.from(glued.subarray(unsigned.length - 6, unsigned.length + 12)).toString(),
    ).toMatch(/^%%EOF\n\d+ 0 obj/);
    expect(signedPdfProblem(glued, info)).toBeNull();
    const read = await readPdf(glued);
    expect(read.warnings).toEqual([]);
    expect(read.annotations).toHaveLength(1);
    // Without that line feed, the same update would sit in %%EOF's comment: still refused.
    const savedInfo = { size: saved.length, sha256: sha256Hex(saved) };
    expect(signedPdfProblem(await fakeSign(saved, 'no_line_break'), savedInfo)).toBe(
      'not_incremental',
    );
    expect(signedPdfProblem(await fakeSign(saved), savedInfo)).toBeNull();
  });

  it.each<[FakeSignatureVariant, string]>([
    ['not_a_signature', 'no_signature'],
    ['timestamp_with_sig_text', 'no_signature'],
    ['range_not_from_start', 'byte_range'],
    ['short_range', 'not_to_end'],
    ['later_revision', 'not_to_end'],
    ['empty_contents', 'contents'],
    ['zero_contents', 'contents'],
    ['not_cms', 'contents'],
    ['contents_outside_gap', 'contents'],
    ['wrong_prev', 'not_incremental'],
    ['no_eof', 'not_incremental'],
  ])('is refused when %s: %s', async (variant, problem) => {
    expect(signedPdfProblem(await fakeSign(unsigned, variant), info)).toBe(problem);
  });

  it.each<FakeSignatureVariant>([
    'page_content_overridden',
    'stamp_annotation',
    'resources_changed',
    'rewrites_object',
    'frees_object',
    'catalog_pages_changed',
    'needs_rendering',
    'object_stream',
    'xref_stream_no_index',
  ])('is refused when the update changes the document itself: %s', async (variant) => {
    const file = await fakeSign(unsigned, variant);
    expect(signedPdfProblem(file, info)).toBe('changes_document');
  });

  it('shows what such a file would show: the total painted over, yet the shape of a signed file', async () => {
    const read = await readPdf(await fakeSign(unsigned, 'stamp_annotation'));
    expect(read.annotations.map((annotation) => annotation.subtype).sort()).toEqual([
      'Stamp',
      'Widget',
    ]);
    // Only the document check refuses it: its update is otherwise a well-formed signature.
    const overridden = await readPdf(await fakeSign(unsigned, 'page_content_overridden'));
    expect(overridden.warnings).toEqual([]);
  });

  it('is refused when the visible signature is outside the box, and passes inside it or just around it', async () => {
    const at = (box: { llx: number; lly: number; urx: number; ury: number }) =>
      fakeSign(unsigned, 'valid', box);
    // Where a tool puts it by default: over the footer.
    expect(signedPdfProblem(await at({ llx: 0, lly: 0, urx: 180, ury: 60 }), info)).toBe(
      'signature_box',
    );
    // Seven points left of the box: outside it.
    expect(signedPdfProblem(await at({ ...SIGNATURE_BOX, llx: SIGNATURE_BOX.llx - 7 }), info)).toBe(
      'signature_box',
    );
    // A box drawn by hand up to six points around the printed one, or a smaller one inside it.
    expect(
      signedPdfProblem(
        await at({
          llx: SIGNATURE_BOX.llx - 6,
          lly: SIGNATURE_BOX.lly - 6,
          urx: SIGNATURE_BOX.urx + 6,
          ury: SIGNATURE_BOX.ury + 6,
        }),
        info,
      ),
    ).toBeNull();
    expect(signedPdfProblem(await at({ llx: 400, lly: 60, urx: 500, ury: 100 }), info)).toBeNull();
  });

  it('is refused when one byte of the document changed, or it is another document’s', async () => {
    expect(signedPdfProblem(tamperPrefix(signed, unsigned.length), info)).toBe('not_appended');
    const other = await renderTaxDocumentPdf(interInvoice());
    expect(signedPdfProblem(await fakeSign(other), info)).toBe('not_appended');
  });

  it('is refused when the tool saved the document again instead of appending to it', async () => {
    const document = await PDFDocument.load(unsigned, { updateMetadata: false });
    document.setSubject('Signed');
    const rewritten = await document.save({ useObjectStreams: false });
    expect(signedPdfProblem(rewritten, info)).toBe('not_appended');
  });

  it('is refused when nothing was appended, or no signature', () => {
    expect(signedPdfProblem(unsigned, info)).toBe('not_appended');
    const comment = new Uint8Array(Buffer.concat([unsigned, Buffer.from('\n% signed\n')]));
    expect(signedPdfProblem(comment, info)).toBe('no_signature');
  });

  it('is refused when it isn’t a PDF or is over 1.5 MB', () => {
    expect(signedPdfProblem(new TextEncoder().encode('Hello'), info)).toBe('not_pdf');
    const large = new Uint8Array(SIGNED_PDF_MAX_BYTES + 1);
    large.set(new TextEncoder().encode('%PDF-1.7'));
    expect(signedPdfProblem(large, info)).toBe('too_large');
    expect(signedPdfProblem(large.subarray(0, SIGNED_PDF_MAX_BYTES), info)).toBe('not_appended');
  });

  it('is refused when what was appended isn’t one well-formed update', () => {
    const text = Buffer.from(signed).toString('latin1');
    const tail = text.slice(unsigned.length);
    /** The signed file with one change in what was appended, its length kept. */
    const changed = (from: string, to: string) => {
      expect(tail).toContain(from);
      const bytes = Buffer.from(text.slice(0, unsigned.length) + tail.replace(from, to), 'latin1');
      expect(bytes.length).toBe(signed.length);
      return new Uint8Array(bytes);
    };
    // An object's keyword misspelt.
    const head = /\n\d+ 0 obj\n/.exec(tail)![0];
    expect(signedPdfProblem(changed(head, head.replace('obj', 'ojb')), info)).toBe(
      'not_incremental',
    );
    // A cross-reference entry that isn't 20 bytes.
    const entry = /\n(\d{10} 00000 n) \n/.exec(tail)![1]!;
    expect(signedPdfProblem(changed(`${entry} \n`, `${entry}\n\n`), info)).toBe('not_incremental');
    // startxref pointing elsewhere than the new table.
    const xref = /startxref\n(\d+)\n%%EOF\n$/.exec(tail)![1]!;
    const elsewhere = String(Number(xref) - 1).padStart(xref.length, '0');
    expect(
      signedPdfProblem(changed(`startxref\n${xref}\n`, `startxref\n${elsewhere}\n`), info),
    ).toBe('not_incremental');
  });
});

describe('the codes', () => {
  it('are the database’s, each with its message', () => {
    const check = latestDefinition('private.signed_pdf_problem');
    const returned = new Set([...check.matchAll(/return '([a-z_]+)';/g)].map((match) => match[1]));
    expect([...returned].sort()).toEqual([...SIGNED_PDF_PROBLEMS].sort());
    expect(Object.keys(SIGNED_PDF_MESSAGES).sort()).toEqual([...SIGNED_PDF_PROBLEMS].sort());
    for (const problem of SIGNED_PDF_PROBLEMS) {
      expect(
        dbErrorMessage({ code: 'P0001', message: 'SIGNED_PDF_INVALID', details: problem }),
      ).toBe(SIGNED_PDF_MESSAGES[problem]);
    }
    expect(
      dbErrorMessage({ code: 'P0001', message: 'SIGNED_PDF_INVALID', details: 'constructor' }),
    ).toBe('This signed PDF can’t be used. Sign the batch’s file again.');
  });

  it('word every refusal the upload or the database gives', () => {
    const store = latestDefinition('public.store_signed_tax_document');
    const codes = new Set([...store.matchAll(/private\.fail\('([A-Z_]+)'/g)].map((m) => m[1]!));
    for (const code of [...codes, 'SIGNED_PDF_NAME', 'SIGNED_PDF_OTHER_DOCUMENT']) {
      expect(dbErrorMessage({ code: 'P0001', message: code, details: '' }), code).toBeTruthy();
    }
    expect(codes).toContain('SIGNED_PDF_INVALID');
    expect(
      dbErrorMessage({ code: 'P0001', message: 'SIGNED_PDF_NAME', details: 'MM/2026-27/00009' }),
    ).toBe(
      'No invoice or credit note is numbered MM/2026-27/00009. Keep each file’s name as the batch gave it.',
    );
    expect(
      dbErrorMessage({ code: 'P0001', message: 'SIGNING_MODE_MISMATCH', details: 'none' }),
    ).toBe('This document isn’t signed: its unsigned PDF is the one the restaurant receives.');
  });

  it('hold the limits the database and the server action keep', () => {
    expect(latestDefinition('private.signed_pdf_problem')).toContain(
      `if v_size > ${SIGNED_PDF_MAX_BYTES} then`,
    );
    // The signature box, and how far a signature may reach past it, as the layout has them.
    expect(latestDefinition('private.signed_pdf_problem')).toContain(
      `c_box constant numeric[] := array[${SIGNATURE_BOX.llx}, ${SIGNATURE_BOX.lly}, ${SIGNATURE_BOX.urx}, ${SIGNATURE_BOX.ury}];`,
    );
    expect(latestDefinition('private.signed_pdf_problem')).toContain(
      `c_margin constant numeric := ${SIGNATURE_BOX_MARGIN};`,
    );
    // next.config.ts lets a server action take 2 MiB, the form's own bytes included.
    expect(readFileSync('next.config.ts', 'utf8')).toContain("bodySizeLimit: '2mb'");
    expect(SIGNED_PDF_MAX_BYTES + 64 * 1024).toBeLessThan(2 * 1024 * 1024);
    expect(latestDefinition('public.platform_tax_documents_to_sign')).toContain(
      'p_limit not between 1 and 500',
    );
    expect(SIGNING_BATCH_MAX).toBeLessThanOrEqual(500);
  });
});
