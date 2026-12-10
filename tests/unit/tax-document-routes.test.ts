import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as ownerGet } from '@/app/admin/(panel)/subscription/documents/[id]/route';
import { GET as teamGet, HEAD as teamHead } from '@/app/super/(panel)/money/documents/[id]/route';
import { renderTaxDocumentPdf } from '@/features/invoices/pdf/render';

import { intraInvoice } from './tax-document-fixtures';

// Downloading a tax invoice or credit note (docs/DECISIONS.md SA-107): the owner's route only
// reads what the database gives it (tax_document_pdf decides who gets which copy); the team's
// draws and stores the unsigned copy of a document that has no PDF yet, once.

const ID = '0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10';
const PDF = new TextEncoder().encode('%PDF-1.7\n% a stored document\n%%EOF\n');

const guards = vi.hoisted(() => ({
  requireMember: vi.fn(async () => ({ restaurant: { id: 'r1' } })),
  requirePlatformPermission: vi.fn(async () => ({ id: 'u1' })),
}));
const db = vi.hoisted(() => ({
  rpc: vi.fn(),
  invoiceRow: null as Record<string, unknown> | null,
  adminRpc: vi.fn(),
}));

vi.mock('@/lib/auth/guards', () => guards);
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: db.rpc,
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: table === 'tax_invoices' ? db.invoiceRow : null,
            error: null,
          }),
        }),
      }),
    }),
  }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: db.adminRpc }) }));

function stored(variant: 'unsigned' | 'signed', deliverable: boolean, number = 'MM/2026-27/00001') {
  return {
    kind: 'invoice',
    id: ID,
    number,
    variant,
    deliverable,
    sha256: createHash('sha256').update(PDF).digest('hex'),
    pdf: Buffer.from(PDF).toString('base64'),
  };
}

/** The database's answer for each kind in turn: the invoice first, then the credit note. */
function answers(...data: unknown[]) {
  for (const answer of data) db.rpc.mockResolvedValueOnce({ data: answer, error: null });
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

/** An invoice's copy as the database returns it (snake_case, the columns the PDF reads). */
function invoiceRow() {
  const doc = intraInvoice({ id: ID });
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

beforeEach(() => {
  db.rpc.mockReset();
  db.adminRpc.mockReset();
  db.invoiceRow = null;
  guards.requireMember.mockClear();
  guards.requirePlatformPermission.mockClear();
});

describe("the owner's download", () => {
  it('gives the stored copy as a PDF attachment named by the number, never cached or sniffed', async () => {
    answers(stored('signed', true));
    const response = await ownerGet(
      new Request(`https://menumesh.test/admin/subscription/documents/${ID}`),
      ctx(ID),
    );
    expect(guards.requireMember).toHaveBeenCalledWith(['owner']);
    expect(db.rpc).toHaveBeenCalledWith('tax_document_pdf', { p_kind: 'invoice', p_id: ID });
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'application/pdf',
      'content-disposition': 'attachment; filename="MM-2026-27-00001.pdf"',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-length': String(PDF.length),
    });
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PDF);
  });

  it('asks for a credit note when the id is no invoice', async () => {
    answers(null, { ...stored('signed', true, 'CN/2026-27/00004'), kind: 'credit_note' });
    const response = await ownerGet(new Request('https://menumesh.test/x'), ctx(ID));
    expect(db.rpc).toHaveBeenLastCalledWith('tax_document_pdf', {
      p_kind: 'credit_note',
      p_id: ID,
    });
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="CN-2026-27-00004.pdf"',
    );
  });

  it('answers the same 404 for another restaurant’s document, one being signed, or a made-up id, and never draws one', async () => {
    answers(null, null);
    const response = await ownerGet(new Request('https://menumesh.test/x'), ctx(ID));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Not found');
    expect(db.adminRpc).not.toHaveBeenCalled();
    const madeUp = await ownerGet(new Request('https://menumesh.test/x'), ctx('MM-2026-27-00001'));
    expect(madeUp.status).toBe(404);
    expect(db.rpc).toHaveBeenCalledTimes(2);
  });

  it('gives only the copy the restaurant receives, even to an owner the database gives more', async () => {
    // An owner who is also a Finance member gets the unsigned copy being signed from the
    // database (it asks about money.view first): not here.
    answers(stored('unsigned', false));
    const response = await ownerGet(new Request('https://menumesh.test/x'), ctx(ID));
    expect(response.status).toBe(404);
    expect(db.rpc).toHaveBeenCalledTimes(1);
  });

  it('refuses a PDF that didn’t arrive whole', async () => {
    answers({ ...stored('signed', true), sha256: '0'.repeat(64) });
    await expect(ownerGet(new Request('https://menumesh.test/x'), ctx(ID))).rejects.toThrow(
      'did not arrive whole',
    );
  });
});

describe("the team's download (money.view)", () => {
  it('gives the copy asked for; an unsigned copy of a signed document says so in its name', async () => {
    answers(stored('unsigned', false));
    const response = await teamGet(
      new Request(`https://menumesh.test/super/money/documents/${ID}?variant=unsigned`),
      ctx(ID),
    );
    expect(guards.requirePlatformPermission).toHaveBeenCalledWith('money.view');
    expect(db.rpc).toHaveBeenCalledWith('tax_document_pdf', {
      p_kind: 'invoice',
      p_id: ID,
      p_variant: 'unsigned',
    });
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="MM-2026-27-00001-unsigned.pdf"',
    );
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('refuses an unknown variant, and a signed copy not made yet is not found', async () => {
    const odd = await teamGet(new Request('https://menumesh.test/x?variant=draft'), ctx(ID));
    expect(odd.status).toBe(400);
    expect(db.rpc).not.toHaveBeenCalled();
    answers(null, null);
    const signed = await teamGet(new Request('https://menumesh.test/x?variant=signed'), ctx(ID));
    expect(signed.status).toBe(404);
    expect(db.adminRpc).not.toHaveBeenCalled();
  });

  it('draws and stores the unsigned copy of a document with no PDF yet, from its copy', async () => {
    answers(null, null);
    db.invoiceRow = invoiceRow();
    db.adminRpc.mockResolvedValueOnce({
      data: { stored: true, sha256: 'x', email_queued: false },
      error: null,
    });
    const response = await teamGet(new Request('https://menumesh.test/x'), ctx(ID));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="MM-2026-27-00001-unsigned.pdf"',
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    // The renderer's bytes for the copy, stored as base64 by the server.
    expect(bytes).toEqual(await renderTaxDocumentPdf(intraInvoice({ id: ID })));
    expect(db.adminRpc).toHaveBeenCalledWith('store_unsigned_tax_document', {
      p_kind: 'invoice',
      p_id: ID,
      p_pdf: Buffer.from(bytes).toString('base64'),
    });
  });

  it('names an unsigned document’s drawn copy as the one the restaurant receives', async () => {
    answers(null, null);
    db.invoiceRow = { ...invoiceRow(), signing_mode: 'none' };
    db.adminRpc.mockResolvedValueOnce({ data: { stored: true }, error: null });
    const response = await teamGet(new Request('https://menumesh.test/x'), ctx(ID));
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="MM-2026-27-00001.pdf"',
    );
  });

  it('says so in one line, naming no one, when the drawing differs from the stored file', async () => {
    answers(null, null);
    db.invoiceRow = invoiceRow();
    db.adminRpc.mockResolvedValueOnce({
      data: null,
      error: { code: 'P0001', message: 'TAX_DOCUMENT_PDF_MISMATCH', details: 'MM/2026-27/00001' },
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await teamGet(new Request('https://menumesh.test/x'), ctx(ID));
    expect(response.status).toBe(500);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toBe(
      '[tax-documents] MM/2026-27/00001 could not be drawn: The PDF drawn for MM/2026-27/00001 differs from the one stored',
    );
  });

  it('is not found when the document isn’t there to read', async () => {
    answers(null, null);
    const response = await teamGet(new Request('https://menumesh.test/x'), ctx(ID));
    expect(response.status).toBe(404);
    expect(db.adminRpc).not.toHaveBeenCalled();
  });

  it('answers HEAD without reading, drawing or storing anything', () => {
    const response = teamHead();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(db.rpc).not.toHaveBeenCalled();
    expect(db.adminRpc).not.toHaveBeenCalled();
  });
});
