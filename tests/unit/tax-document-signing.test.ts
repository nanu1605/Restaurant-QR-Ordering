import { createHash } from 'node:crypto';

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as batchGet, HEAD as batchHead } from '@/app/super/(panel)/money/signing/batch/route';
import { uploadSignedTaxDocument } from '@/features/invoices/actions';
import { renderTaxDocumentPdf } from '@/features/invoices/pdf/render';
import {
  REMOTE_SIGNERS,
  remoteSigner,
  signRemotely,
  type RemoteSigner,
} from '@/features/invoices/remote-signer';
import { buildSigningBatch, manifestCsv } from '@/features/invoices/signing-batch';
import { SIGNING_BATCH_MAX } from '@/features/invoices/signing';
import { REMOTE_SIGNER_CONFIGURED } from '@/features/invoices/supplier';
import { dbErrorMessage } from '@/lib/db-errors';
import { createClient } from '@/lib/supabase/server';

import { fakeSign, tamperPrefix } from '../fake-signature';
import { readZip, readZipFiles } from '../read-zip';
import { interInvoice, intraInvoice } from './tax-document-fixtures';

// Signing on the PC (docs/DECISIONS.md SA-108): the batch ZIP the team downloads, the upload of
// each signed file (its permission, its checks, what the database is asked to store), and the
// framework for a signing service, which has no vendor yet. The database's own checks are pgTAP
// 698's; the file checks themselves are signed-pdf.test.ts's.

const guards = vi.hoisted(() => ({
  requirePlatformPermission: vi.fn<(permission: string) => Promise<{ id: string }>>(async () => ({
    id: 'u1',
  })),
}));
const db = vi.hoisted(() => ({
  rpc: vi.fn(),
  adminRpc: vi.fn(),
  invoiceRows: new Map<string, Record<string, unknown>>(),
}));
const cache = vi.hoisted(() => ({ refresh: vi.fn() }));
// What an action leaves for after its answer: the tax documents job, whose email it queued.
const next = vi.hoisted(() => ({ tasks: [] as (() => Promise<unknown>)[] }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => next.tasks.push(task),
}));
vi.mock('@/lib/auth/guards', () => guards);
vi.mock('next/cache', () => cache);
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: db.rpc,
    from: (table: string) => ({
      select: () => ({
        eq: (_column: string, id: string) => ({
          maybeSingle: async () => ({
            data: table === 'tax_invoices' ? (db.invoiceRows.get(id) ?? null) : null,
            error: null,
          }),
        }),
      }),
    }),
  }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: db.adminRpc }) }));

const ONE = '0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10';
const TWO = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d';
const NOTE = '3c4d5e6f-7a8b-4c1d-8e2f-5a6b7c8d9e0f';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

let unsignedOne: Uint8Array;
let unsignedTwo: Uint8Array;

beforeAll(async () => {
  unsignedOne = await renderTaxDocumentPdf(intraInvoice({ id: ONE }));
  unsignedTwo = await renderTaxDocumentPdf(interInvoice({ id: TWO }));
});

beforeEach(() => {
  db.rpc.mockReset();
  db.adminRpc.mockReset();
  db.invoiceRows.clear();
  cache.refresh.mockReset();
  guards.requirePlatformPermission.mockClear();
  next.tasks = [];
});

/** The database answers each function by name. */
function answer(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  db.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    const handler = handlers[name];
    if (!handler) throw new Error(`Unexpected call to ${name}`);
    const result = handler(args);
    return result instanceof Error
      ? { data: null, error: result }
      : { data: result as unknown, error: null };
  });
}

/** An invoice's copy as public.tax_invoices returns it, for drawing. */
function invoiceRow(id: string) {
  const doc = intraInvoice({ id });
  const s = doc.supplier;
  const r = doc.recipient;
  return {
    id: doc.id,
    number: doc.number,
    issued_at: doc.issuedAt,
    issue_date: doc.issueDate,
    signing_mode: doc.signingMode,
    signature_image_id: doc.signatureImageId,
    layout_version: doc.layoutVersion,
    supplier_legal_name: s.legalName,
    supplier_trade_name: s.tradeName,
    supplier_address_line1: s.addressLine1,
    supplier_address_line2: s.addressLine2,
    supplier_city: s.city,
    supplier_pincode: s.pincode,
    supplier_state_code: s.stateCode,
    supplier_state_name: s.stateName,
    supplier_gstin: s.gstin,
    supplier_cin: s.cin,
    supplier_phone: s.phone,
    supplier_email: s.email,
    supplier_website: s.website,
    recipient_legal_name: r.legalName,
    recipient_trade_name: r.tradeName,
    recipient_gstin: r.gstin,
    recipient_address_line1: r.addressLine1,
    recipient_address_line2: r.addressLine2,
    recipient_city: r.city,
    recipient_pincode: r.pincode,
    recipient_state_code: r.stateCode,
    recipient_state_name: r.stateName,
    recipient_is_sez: r.isSez,
    place_of_supply_code: doc.placeOfSupply.code,
    place_of_supply_name: doc.placeOfSupply.name,
    supply_type: doc.supplyType,
    reverse_charge: false,
    purpose: doc.purpose,
    description: doc.description,
    sac: doc.sac,
    taxable_paise: doc.taxablePaise,
    rate_bps: doc.rateBps,
    cgst_paise: doc.cgstPaise,
    sgst_paise: doc.sgstPaise,
    igst_paise: doc.igstPaise,
    total_paise: doc.totalPaise,
    gross_paise: doc.grossPaise,
    discount_paise: doc.discountPaise,
    payment_source: doc.paymentSource,
    payment_mode: doc.paymentMode,
    razorpay_payment_id: doc.razorpayPaymentId,
    paid_at: doc.paidAt,
  };
}

/** A document waiting to be signed, as platform_tax_documents_to_sign lists it. */
function waiting(
  id: string,
  number: string,
  unsigned: Uint8Array | null,
  kind: 'invoice' | 'credit_note' = 'invoice',
) {
  return {
    kind,
    id,
    number,
    issue_date: '2026-12-04',
    issued_at: '2026-12-04T05:31:12+00:00',
    total_paise: 106082,
    unsigned: unsigned !== null,
    unsigned_size: unsigned?.length ?? null,
    unsigned_sha256: unsigned ? sha256(unsigned) : null,
  };
}

/** The stored PDF tax_document_pdf gives. */
function storedPdf(id: string, number: string, bytes: Uint8Array) {
  return {
    kind: 'invoice',
    id,
    number,
    variant: 'unsigned',
    deliverable: false,
    sha256: sha256(bytes),
    pdf: base64(bytes),
  };
}

describe('the manifest', () => {
  it('lists each file with its number, kind, date, total and SHA-256, and nothing personal', () => {
    const csv = manifestCsv([
      {
        file: 'MM-2026-27-00001.pdf',
        number: 'MM/2026-27/00001',
        kind: 'invoice',
        issueDate: '2026-12-04',
        totalPaise: 106082,
        sha256: 'ab'.repeat(32),
      },
      {
        file: 'CN-2026-27-00001.pdf',
        number: 'CN/2026-27/00001',
        kind: 'credit_note',
        issueDate: '2026-12-09',
        totalPaise: 30000,
        sha256: 'cd'.repeat(32),
      },
    ]);
    expect(csv).toBe(
      '﻿File,Number,Kind,Issued on,Total (Rs),Unsigned SHA-256\r\n' +
        `MM-2026-27-00001.pdf,MM/2026-27/00001,Tax invoice,2026-12-04,1060.82,${'ab'.repeat(32)}\r\n` +
        `CN-2026-27-00001.pdf,CN/2026-27/00001,Credit note,2026-12-09,300.00,${'cd'.repeat(32)}\r\n`,
    );
  });

  it('keeps a spreadsheet from reading a cell as a formula', () => {
    const csv = manifestCsv([
      {
        file: '=HYPERLINK("x")',
        number: '+1',
        kind: 'invoice',
        issueDate: '@2026',
        totalPaise: 1,
        sha256: '-0',
      },
    ]);
    expect(csv.split('\r\n')[1]).toBe(`"'=HYPERLINK(""x"")",'+1,Tax invoice,'@2026,0.01,-0`);
  });
});

describe('the batch to sign (money.record)', () => {
  it('zips the unsigned PDFs waiting, drawing those not drawn yet, with the manifest', async () => {
    db.invoiceRows.set(TWO, { ...invoiceRow(TWO), number: 'MM/2026-27/00002' });
    answer({
      platform_tax_documents_to_sign: () => ({
        waiting: 7,
        oldest_issued_at: '2026-12-04T05:31:12+00:00',
        documents: [
          waiting(ONE, 'MM/2026-27/00001', unsignedOne),
          waiting(TWO, 'MM/2026-27/00002', null),
        ],
      }),
      tax_document_pdf: ({ p_id }) =>
        p_id === ONE ? storedPdf(ONE, 'MM/2026-27/00001', unsignedOne) : null,
    });
    db.adminRpc.mockResolvedValue({ data: { stored: true }, error: null });
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});

    const response = await batchGet();
    expect(guards.requirePlatformPermission).toHaveBeenCalledWith('money.record');
    expect(db.rpc).toHaveBeenCalledWith('platform_tax_documents_to_sign', {
      p_limit: SIGNING_BATCH_MAX,
    });
    expect(db.rpc).toHaveBeenCalledWith('tax_document_pdf', {
      p_kind: 'invoice',
      p_id: ONE,
      p_variant: 'unsigned',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/zip');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-disposition')).toMatch(
      /^attachment; filename="menumesh-to-sign-\d{4}-\d{2}-\d{2}-\d{4}\.zip"$/,
    );

    const zip = Buffer.from(await response.arrayBuffer());
    expect(response.headers.get('content-length')).toBe(String(zip.length));
    const files = readZipFiles(zip);
    expect(Object.keys(files)).toEqual([
      'MM-2026-27-00001.pdf',
      'MM-2026-27-00002.pdf',
      'manifest.csv',
    ]);
    expect(new Uint8Array(files['MM-2026-27-00001.pdf']!)).toEqual(unsignedOne);
    // The second was drawn from its copy and stored once, as the server.
    const drawn = new Uint8Array(files['MM-2026-27-00002.pdf']!);
    expect(drawn).toEqual(
      await renderTaxDocumentPdf(intraInvoice({ id: TWO, number: 'MM/2026-27/00002' })),
    );
    expect(db.adminRpc).toHaveBeenCalledTimes(1);
    expect(db.adminRpc).toHaveBeenCalledWith('store_unsigned_tax_document', {
      p_kind: 'invoice',
      p_id: TWO,
      p_pdf: base64(drawn),
    });
    expect(readZip(zip)['manifest.csv']!.split('\r\n').slice(1, 3)).toEqual([
      `MM-2026-27-00001.pdf,MM/2026-27/00001,Tax invoice,2026-12-04,1060.82,${sha256(unsignedOne)}`,
      `MM-2026-27-00002.pdf,MM/2026-27/00002,Tax invoice,2026-12-04,1060.82,${sha256(drawn)}`,
    ]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toEqual([
      '[signing-batch]',
      JSON.stringify({ documents: 2, drawn: 1, failed: [], waiting: 7 }),
    ]);
  });

  it('leaves out a document that can’t be drawn, and names it in its one log line', async () => {
    db.invoiceRows.set(TWO, { ...invoiceRow(TWO), number: 'MM/2026-27/00002' });
    answer({
      platform_tax_documents_to_sign: () => ({
        waiting: 2,
        oldest_issued_at: '2026-12-04T05:31:12+00:00',
        documents: [
          waiting(ONE, 'MM/2026-27/00001', unsignedOne),
          waiting(TWO, 'MM/2026-27/00002', null),
          waiting(NOTE, 'CN/2026-27/00001', null, 'credit_note'),
        ],
      }),
      tax_document_pdf: () => storedPdf(ONE, 'MM/2026-27/00001', unsignedOne),
    });
    // The drawing differs from what is stored for the second; the credit note can't be read.
    db.adminRpc.mockResolvedValue({
      data: null,
      error: { code: 'P0001', message: 'TAX_DOCUMENT_PDF_MISMATCH', details: 'MM/2026-27/00002' },
    });
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const response = await batchGet();
    expect(response.status).toBe(200);
    expect(Object.keys(readZipFiles(Buffer.from(await response.arrayBuffer())))).toEqual([
      'MM-2026-27-00001.pdf',
      'manifest.csv',
    ]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[1]).toBe(
      JSON.stringify({
        documents: 1,
        drawn: 0,
        failed: ['MM/2026-27/00002', 'CN/2026-27/00001'],
        waiting: 2,
      }),
    );
  });

  it('leaves out a document whatever keeps it out, and signs the rest', async () => {
    db.invoiceRows.set(TWO, { ...invoiceRow(TWO), number: 'MM/2026-27/00002' });
    answer({
      platform_tax_documents_to_sign: () => ({
        waiting: 2,
        oldest_issued_at: '2026-12-04T05:31:12+00:00',
        documents: [
          waiting(TWO, 'MM/2026-27/00002', null),
          waiting(ONE, 'MM/2026-27/00001', unsignedOne),
        ],
      }),
      tax_document_pdf: () => storedPdf(ONE, 'MM/2026-27/00001', unsignedOne),
    });
    // Storing the first's PDF fails for a reason no one foresaw: it is that document's alone.
    db.adminRpc.mockResolvedValue({
      data: null,
      error: { code: '23514', message: 'violates check constraint "unforeseen"' },
    });
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const response = await batchGet();
    expect(response.status).toBe(200);
    expect(Object.keys(readZipFiles(Buffer.from(await response.arrayBuffer())))).toEqual([
      'MM-2026-27-00001.pdf',
      'manifest.csv',
    ]);
    expect(log.mock.calls[0]?.[1]).toBe(
      JSON.stringify({ documents: 1, drawn: 0, failed: ['MM/2026-27/00002'], waiting: 2 }),
    );
  });

  it('says so when nothing waits, or none can be drawn', async () => {
    answer({
      platform_tax_documents_to_sign: () => ({ waiting: 0, oldest_issued_at: null, documents: [] }),
    });
    const empty = await batchGet();
    expect(empty.status).toBe(404);
    expect(await empty.text()).toBe('Nothing is waiting to be signed.');
    expect(empty.headers.get('cache-control')).toBe('private, no-store');

    answer({
      platform_tax_documents_to_sign: () => ({
        waiting: 1,
        oldest_issued_at: '2026-12-04T05:31:12+00:00',
        documents: [waiting(TWO, 'MM/2026-27/00002', null)],
      }),
    });
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const none = await batchGet();
    expect(none.status).toBe(500);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('is the team’s with money.record only: nothing is read without it', async () => {
    guards.requirePlatformPermission.mockRejectedValueOnce(new Error('NEXT_REDIRECT'));
    await expect(batchGet()).rejects.toThrow('NEXT_REDIRECT');
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('dates the ZIP and its files by India’s clock, as the PC unzipping it shows them', async () => {
    answer({
      platform_tax_documents_to_sign: () => ({
        waiting: 1,
        oldest_issued_at: '2026-12-04T05:31:12+00:00',
        documents: [waiting(ONE, 'MM/2026-27/00001', unsignedOne)],
      }),
      tax_document_pdf: () => storedPdf(ONE, 'MM/2026-27/00001', unsignedOne),
    });
    // 20:31 UTC on 5 December is 02:01 on 6 December in India.
    const batch = await buildSigningBatch(
      (await createClient()) as never,
      new Date('2026-12-05T20:31:58Z'),
    );
    expect(batch?.filename).toBe('menumesh-to-sign-2026-12-06-0201.zip');
    const [time, date] = [batch!.zip.readUInt16LE(10), batch!.zip.readUInt16LE(12)];
    expect([(date >> 9) + 1980, (date >> 5) & 15, date & 31]).toEqual([2026, 12, 6]);
    expect([time >> 11, (time >> 5) & 63, (time & 31) * 2]).toEqual([2, 1, 58]);
  });

  it('answers HEAD without listing, drawing or storing anything', () => {
    const response = batchHead();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(db.rpc).not.toHaveBeenCalled();
    expect(db.adminRpc).not.toHaveBeenCalled();
  });
});

describe('uploading a signed PDF (money.record)', () => {
  let signedOne: Uint8Array;

  beforeAll(async () => {
    signedOne = await fakeSign(unsignedOne);
  });

  const form = (bytes: Uint8Array, name: string) => {
    const data = new FormData();
    data.set('file', new File([new Uint8Array(bytes)], name, { type: 'application/pdf' }));
    return data;
  };
  /** The document MM/2026-27/00001 as the upload looks it up. */
  const one = (overrides: Record<string, unknown> = {}) => ({
    kind: 'invoice',
    id: ONE,
    number: 'MM/2026-27/00001',
    signing_mode: 'pc_batch',
    unsigned_size: unsignedOne.length,
    unsigned_sha256: sha256(unsignedOne),
    signed_sha256: null,
    ...overrides,
  });
  const message = (code: string, detail = '') =>
    dbErrorMessage({ code: 'P0001', message: code, details: detail });

  it('stores the file the tool saved, as the team member, and says the email is queued', async () => {
    answer({
      platform_tax_document_signing: () => one(),
      store_signed_tax_document: () => ({
        kind: 'invoice',
        id: ONE,
        number: 'MM/2026-27/00001',
        stored: true,
        sha256: sha256(signedOne),
        email_queued: true,
      }),
    });
    await expect(
      uploadSignedTaxDocument(form(signedOne, 'MM-2026-27-00001_signed.pdf')),
    ).resolves.toEqual({
      ok: true,
      data: {
        kind: 'invoice',
        id: ONE,
        number: 'MM/2026-27/00001',
        alreadySigned: false,
        emailQueued: true,
      },
    });
    expect(guards.requirePlatformPermission).toHaveBeenCalledWith('money.record');
    expect(db.rpc).toHaveBeenCalledWith('platform_tax_document_signing', {
      p_number: 'MM/2026-27/00001',
    });
    expect(db.rpc).toHaveBeenCalledWith('store_signed_tax_document', {
      p_kind: 'invoice',
      p_id: ONE,
      p_pdf: base64(signedOne),
    });
    expect(db.adminRpc).not.toHaveBeenCalled();
    expect(cache.refresh).toHaveBeenCalled();
    // The email it queued goes at once: the tax documents job starts after the answer.
    expect(next.tasks).toHaveLength(1);
  });

  it('is the team’s with money.record only: nothing is read or stored without it', async () => {
    guards.requirePlatformPermission.mockRejectedValueOnce(new Error('NEXT_REDIRECT'));
    await expect(uploadSignedTaxDocument(form(signedOne, 'MM-2026-27-00001.pdf'))).rejects.toThrow(
      'NEXT_REDIRECT',
    );
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('says "already signed" for the same file again, and refuses another one', async () => {
    answer({ platform_tax_document_signing: () => one({ signed_sha256: sha256(signedOne) }) });
    await expect(
      uploadSignedTaxDocument(form(signedOne, 'MM-2026-27-00001.pdf')),
    ).resolves.toMatchObject({ ok: true, data: { alreadySigned: true, emailQueued: false } });
    // Nothing queued now, so no run of the job.
    expect(next.tasks).toHaveLength(0);
    const other = await fakeSign(unsignedOne, 'valid', {
      llx: 370,
      lly: 50,
      urx: 550,
      ury: 110,
    });
    await expect(uploadSignedTaxDocument(form(other, 'MM-2026-27-00001.pdf'))).resolves.toEqual({
      ok: false,
      error: message('TAX_DOCUMENT_ALREADY_SIGNED', 'MM/2026-27/00001'),
      fieldErrors: undefined,
      code: 'TAX_DOCUMENT_ALREADY_SIGNED',
      detail: 'MM/2026-27/00001',
    });
    expect(db.rpc).not.toHaveBeenCalledWith('store_signed_tax_document', expect.anything());
  });

  it('refuses, storing nothing, each file that fails a check', async () => {
    answer({
      platform_tax_document_signing: () => one(),
      platform_tax_documents_to_sign: () => ({
        waiting: 1,
        oldest_issued_at: '2026-12-04T05:31:12+00:00',
        documents: [waiting(ONE, 'MM/2026-27/00001', unsignedOne)],
      }),
    });
    const cases: [Uint8Array, string][] = [
      [unsignedOne, 'not_appended'],
      [tamperPrefix(signedOne, unsignedOne.length), 'not_appended'],
      [await fakeSign(unsignedOne, 'later_revision'), 'not_to_end'],
      [await fakeSign(unsignedOne, 'short_range'), 'not_to_end'],
      [await fakeSign(unsignedOne, 'zero_contents'), 'contents'],
      [await fakeSign(unsignedOne, 'empty_contents'), 'contents'],
      [await fakeSign(unsignedOne, 'contents_outside_gap'), 'contents'],
      [await fakeSign(unsignedOne, 'not_a_signature'), 'no_signature'],
      [await fakeSign(unsignedOne, 'wrong_prev'), 'not_incremental'],
      [await fakeSign(unsignedOne, 'stamp_annotation'), 'changes_document'],
      [await fakeSign(unsignedOne, 'page_content_overridden'), 'changes_document'],
      [
        await fakeSign(unsignedOne, 'valid', { llx: 0, lly: 0, urx: 180, ury: 60 }),
        'signature_box',
      ],
      [new TextEncoder().encode('Not a PDF'), 'not_pdf'],
    ];
    for (const [bytes, problem] of cases) {
      const result = await uploadSignedTaxDocument(form(bytes, 'MM-2026-27-00001.pdf'));
      expect(result, problem).toMatchObject({
        ok: false,
        error: message('SIGNED_PDF_INVALID', problem),
        code: 'SIGNED_PDF_INVALID',
        detail: problem,
      });
    }
    expect(db.rpc).not.toHaveBeenCalledWith('store_signed_tax_document', expect.anything());
    expect(cache.refresh).not.toHaveBeenCalled();
  });

  it('names the document a file holds when it is named after another (two files swapped)', async () => {
    const signedTwo = await fakeSign(unsignedTwo);
    answer({
      platform_tax_document_signing: () => one(),
      platform_tax_documents_to_sign: () => ({
        waiting: 2,
        oldest_issued_at: '2026-12-04T05:31:12+00:00',
        documents: [
          waiting(ONE, 'MM/2026-27/00001', unsignedOne),
          waiting(TWO, 'MM/2026-27/00002', unsignedTwo),
        ],
      }),
    });
    await expect(
      uploadSignedTaxDocument(form(signedTwo, 'MM-2026-27-00001.pdf')),
    ).resolves.toMatchObject({
      ok: false,
      error: message('SIGNED_PDF_OTHER_DOCUMENT', 'MM/2026-27/00002'),
      code: 'SIGNED_PDF_OTHER_DOCUMENT',
    });
    expect(db.rpc).toHaveBeenCalledWith('platform_tax_documents_to_sign', { p_limit: 500 });
    expect(db.rpc).not.toHaveBeenCalledWith('store_signed_tax_document', expect.anything());
  });

  it('takes a file whose name a tool left with no number, when it is the one document waiting it holds', async () => {
    answer({
      platform_tax_documents_to_sign: () => ({
        waiting: 2,
        oldest_issued_at: '2026-12-04T05:31:12+00:00',
        documents: [
          waiting(ONE, 'MM/2026-27/00001', unsignedOne),
          waiting(TWO, 'MM/2026-27/00002', unsignedTwo),
        ],
      }),
      platform_tax_document_signing: () => one(),
      store_signed_tax_document: () => ({
        kind: 'invoice',
        id: ONE,
        number: 'MM/2026-27/00001',
        stored: true,
        sha256: sha256(signedOne),
        email_queued: true,
      }),
    });
    await expect(uploadSignedTaxDocument(form(signedOne, 'Signed document.pdf'))).resolves.toEqual({
      ok: true,
      data: {
        kind: 'invoice',
        id: ONE,
        number: 'MM/2026-27/00001',
        alreadySigned: false,
        emailQueued: true,
      },
    });
    expect(db.rpc).toHaveBeenCalledWith('platform_tax_documents_to_sign', { p_limit: 500 });
    expect(db.rpc).toHaveBeenCalledWith('platform_tax_document_signing', {
      p_number: 'MM/2026-27/00001',
    });
  });

  it('refuses a name that names no document, and a document that isn’t signed on the PC or drawn yet', async () => {
    // No number in the name, and no document waiting whose PDF the file holds.
    answer({
      platform_tax_documents_to_sign: () => ({
        waiting: 1,
        oldest_issued_at: '2026-12-04T05:31:12+00:00',
        documents: [waiting(TWO, 'MM/2026-27/00002', unsignedTwo)],
      }),
    });
    await expect(uploadSignedTaxDocument(form(signedOne, 'signed.pdf'))).resolves.toMatchObject({
      ok: false,
      error: message('SIGNED_PDF_NAME'),
      code: 'SIGNED_PDF_NAME',
    });
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.rpc).not.toHaveBeenCalledWith('platform_tax_document_signing', expect.anything());

    const refusals: [Record<string, unknown> | null, string, string][] = [
      [null, 'SIGNED_PDF_NAME', 'MM/2026-27/00001'],
      [one({ signing_mode: 'none' }), 'SIGNING_MODE_MISMATCH', 'none'],
      [one({ signing_mode: 'remote' }), 'SIGNING_MODE_MISMATCH', 'remote'],
      // Signed with the director's signature image as it is drawn: nothing to sign on the PC.
      [one({ signing_mode: 'image' }), 'SIGNING_MODE_MISMATCH', 'image'],
      [
        one({ unsigned_size: null, unsigned_sha256: null }),
        'UNSIGNED_PDF_MISSING',
        'MM/2026-27/00001',
      ],
    ];
    for (const [state, code, detail] of refusals) {
      answer({ platform_tax_document_signing: () => state });
      await expect(
        uploadSignedTaxDocument(form(signedOne, 'MM-2026-27-00001.pdf')),
        code,
      ).resolves.toMatchObject({ ok: false, error: message(code, detail), code, detail });
    }
    await expect(uploadSignedTaxDocument(new FormData())).resolves.toEqual({
      ok: false,
      error: 'Choose a signed PDF to upload.',
      fieldErrors: undefined,
    });
  });

  it('words the database’s own refusal, and a file over 1.5 MB is refused before any call', async () => {
    answer({
      platform_tax_document_signing: () => one(),
      store_signed_tax_document: () =>
        Object.assign(new Error('TAX_DOCUMENT_ALREADY_SIGNED'), {
          code: 'P0001',
          message: 'TAX_DOCUMENT_ALREADY_SIGNED',
          details: 'MM/2026-27/00001',
        }),
    });
    await expect(
      uploadSignedTaxDocument(form(signedOne, 'MM-2026-27-00001.pdf')),
    ).resolves.toMatchObject({
      ok: false,
      error: message('TAX_DOCUMENT_ALREADY_SIGNED', 'MM/2026-27/00001'),
    });

    db.rpc.mockReset();
    const large = new Uint8Array(1_572_865);
    large.set(new TextEncoder().encode('%PDF-1.7'));
    await expect(
      uploadSignedTaxDocument(form(large, 'MM-2026-27-00001.pdf')),
    ).resolves.toMatchObject({ ok: false, code: 'SIGNED_PDF_INVALID', detail: 'too_large' });
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

describe('a signing service (no vendor yet)', () => {
  it('is not configured: no service is registered, and Platform settings offer none', () => {
    expect(REMOTE_SIGNERS).toEqual([]);
    expect(remoteSigner()).toEqual({ configured: false, reason: 'no_vendor' });
    expect(REMOTE_SIGNER_CONFIGURED).toBe(remoteSigner().configured);
  });

  it('without one, a document waits: nothing is read, signed or stored', async () => {
    await expect(
      signRemotely({ kind: 'invoice', id: ONE, number: 'MM/2026-27/00001' }),
    ).resolves.toEqual({ status: 'not_configured' });
    expect(db.adminRpc).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  /** A service that answers with what `answer` makes of the unsigned PDF it is sent. */
  const service = (answer: (unsigned: Uint8Array) => Promise<unknown> | unknown): RemoteSigner => ({
    vendor: 'test',
    sign: vi.fn(async (request) => (await answer(request.unsigned)) as never),
  });
  const doc = { kind: 'invoice' as const, id: ONE, number: 'MM/2026-27/00001' };

  it('with one, its signed file is checked and stored by the server, as an upload is', async () => {
    const signed = await fakeSign(unsignedOne);
    db.adminRpc.mockImplementation(async (name: string) =>
      name === 'tax_document_pdf'
        ? { data: storedPdf(ONE, 'MM/2026-27/00001', unsignedOne), error: null }
        : {
            data: {
              kind: 'invoice',
              id: ONE,
              number: 'MM/2026-27/00001',
              stored: true,
              sha256: sha256(signed),
              email_queued: true,
            },
            error: null,
          },
    );
    const signer = service(() => ({ status: 'signed', pdf: signed }));
    await expect(signRemotely(doc, [signer])).resolves.toEqual({
      status: 'stored',
      alreadySigned: false,
      emailQueued: true,
    });
    expect(signer.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        number: 'MM/2026-27/00001',
        unsigned: unsignedOne,
        box: { llx: 375, lly: 56, urx: 555, ury: 116 },
      }),
      undefined,
    );
    expect(db.adminRpc).toHaveBeenCalledWith('tax_document_pdf', {
      p_kind: 'invoice',
      p_id: ONE,
      p_variant: 'unsigned',
    });
    expect(db.adminRpc).toHaveBeenCalledWith('store_signed_tax_document', {
      p_kind: 'invoice',
      p_id: ONE,
      p_pdf: base64(signed),
    });
  });

  it('stores nothing when its file fails the checks, or it hasn’t signed', async () => {
    db.adminRpc.mockResolvedValue({
      data: storedPdf(ONE, 'MM/2026-27/00001', unsignedOne),
      error: null,
    });
    await expect(
      signRemotely(doc, [
        service(async (unsigned) => ({
          status: 'signed',
          pdf: await fakeSign(unsigned, 'later_revision'),
        })),
      ]),
    ).resolves.toEqual({ status: 'refused', problem: 'not_to_end' });
    await expect(
      signRemotely(doc, [service(() => ({ status: 'pending', retryAfterSeconds: 60 }))]),
    ).resolves.toEqual({ status: 'pending', retryAfterSeconds: 60 });
    await expect(
      signRemotely(doc, [service(() => ({ status: 'failed', code: 'HSM_BUSY' }))]),
    ).resolves.toEqual({ status: 'failed', code: 'HSM_BUSY' });
    expect(db.adminRpc).not.toHaveBeenCalledWith('store_signed_tax_document', expect.anything());

    db.adminRpc.mockResolvedValue({ data: null, error: null });
    await expect(
      signRemotely(doc, [service(() => ({ status: 'signed', pdf: new Uint8Array() }))]),
    ).resolves.toEqual({ status: 'no_unsigned_pdf' });
  });
});
