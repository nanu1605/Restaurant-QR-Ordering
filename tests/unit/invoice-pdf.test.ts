import * as fontkitModule from '@pdf-lib/fontkit';
import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
} from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CREATOR,
  indiaDay,
  layoutTaxDocument,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  PdfLayoutError,
  printedDate,
  printedRate,
  PRODUCER,
  SCALES,
  SEZ_ENDORSEMENT,
  SIGNATURE_BOX,
  UNSIGNED_WORDING,
  wrapText,
  type TextMeasure,
} from '@/features/invoices/pdf/layout';
import { PdfTextError, renderTaxDocumentPdf } from '@/features/invoices/pdf/render';
import {
  parseCreditNoteSnapshot,
  parseInvoiceSnapshot,
  TAX_CREDIT_NOTE_PDF_COLUMNS,
  TAX_INVOICE_PDF_COLUMNS,
  taxDocumentFilename,
  type TaxDocumentSnapshot,
} from '@/features/invoices/pdf/snapshot';

import { readPdf } from './pdf-reader';
import {
  interInvoice,
  intraInvoice,
  MAHARASHTRA_GSTIN,
  refundCreditNote,
  SEZ_GSTIN,
  SEZ_RECIPIENT,
  setupFeeInvoice,
  worstCaseInvoice,
} from './tax-document-fixtures';

// GST tax invoices and credit notes as PDFs (docs/DECISIONS.md SA-107): drawn with the real
// renderer and read back with pdf.js, as a viewer reads them.

const fontkit = ((fontkitModule as unknown as { default?: typeof fontkitModule }).default ??
  fontkitModule) as typeof fontkitModule;

async function read(doc: TaxDocumentSnapshot) {
  return readPdf(await renderTaxDocumentPdf(doc));
}

/** Expects every phrase on the page, as one reads it (wrapped lines joined by a space). */
function expectAll(text: string, phrases: string[]) {
  for (const phrase of phrases) expect(text, phrase).toContain(phrase);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('a tax invoice', () => {
  it('prints every Rule 46 item, the billhead line and the notes, on one A4 page', async () => {
    const pdf = await read(intraInvoice());
    expect(pdf.pages).toBe(1);
    expect(pdf.view).toEqual([0, 0, PAGE_WIDTH, PAGE_HEIGHT]);
    expectAll(pdf.text, [
      // Rule 48(2) and the document's nature.
      'TAX INVOICE',
      'ORIGINAL FOR RECIPIENT',
      // 46(a): the supplier; the Companies Act s.12(3)(c) billhead.
      'JAINAV INFOTECH PRIVATE LIMITED',
      'Trade name: MenuMesh',
      'Registered office: 8A Brejeshwary Annex, Near Bangali Square, Indore 452016',
      'State: Madhya Pradesh (23)',
      'GSTIN: 23AAHCJ6800H1ZS',
      'CIN: U62099MP2026PTC087972',
      'Phone: +91 92441 17127',
      'Email: support@menumesh.in',
      'Website: menumesh.in',
      // 46(b), (c), (n), (p).
      'Invoice number: MM/2026-27/00001',
      'Invoice date: 4 Dec 2026',
      'Place of supply: Madhya Pradesh (23)',
      'Reverse charge: No',
      // How it was paid.
      'Payment mode: Razorpay autopay',
      'Razorpay payment ID: pay_SampleAutopay01',
      'Paid on: 4 Dec 2026',
      // 46(d)-(f): the recipient, unregistered.
      'Bill to Sample Kitchen Private Limited',
      'Trade name: Sample Kitchen',
      'Address (also place of delivery): 12 MG Road, Near the Clock Tower, Indore 452001',
      'GSTIN: Unregistered',
      // 46(g)-(k): the line, with the billing period.
      '# Description of service SAC Gross Discount Taxable value',
      '1 MenuMesh Growth plan subscription (monthly), 4 Dec 2026 to 3 Jan 2027 998313 ₹899.00 ₹0.00 ₹899.00',
      // 46(l), (m), (j): the tax and the total, in words too.
      'Taxable value ₹899.00',
      'CGST @ 9% ₹80.91',
      'SGST @ 9% ₹80.91',
      'IGST @ 18% –',
      'Total tax ₹161.82',
      'Invoice total (paid in full) ₹1,060.82',
      'Amount in words Rupees One Thousand Sixty and Eighty Two Paise Only',
      // The notes, Terms 6.10's wording.
      '1. Razorpay’s payment receipt is not a tax invoice.',
      '2. Raise any dispute about this invoice in writing to support@menumesh.in within 15 days of the invoice date, failing which it is deemed accepted (Terms of Service, section 6.10).',
      // 46(q): the signature's place, and the footer.
      'For JAINAV INFOTECH PRIVATE LIMITED',
      'Authorised signatory',
      'MM/2026-27/00001 Page 1 of 1',
    ]);
    expect(pdf.text).not.toContain(SEZ_ENDORSEMENT);
    expect(pdf.text).not.toContain('computer-generated');
  });

  it('prints IGST, the recipient’s GSTIN and state for another state, with dashes for CGST and SGST', async () => {
    const pdf = await read(interInvoice());
    expectAll(pdf.text, [
      'Bill to Sample Foods LLP',
      `GSTIN: ${MAHARASHTRA_GSTIN}`,
      'State: Maharashtra (27)',
      'Place of supply: Maharashtra (27)',
      'CGST @ 9% –',
      'SGST @ 9% –',
      'IGST @ 18% ₹161.82',
      'Total tax ₹161.82',
      'Invoice total (paid in full) ₹1,060.82',
      'Address (also place of delivery): 1 FC Road, Pune 411004',
    ]);
    expect(pdf.text).not.toContain('Trade name: Sample');
  });

  it('endorses a supply to an SEZ unit, which pays IGST, in rule 46’s words', async () => {
    // The proviso to rule 46's "on payment of integrated tax" endorsement, word for word.
    expect(SEZ_ENDORSEMENT).toBe(
      'SUPPLY MEANT FOR EXPORT/SUPPLY TO SEZ UNIT OR SEZ DEVELOPER FOR AUTHORISED OPERATIONS ON PAYMENT OF INTEGRATED TAX',
    );
    const pdf = await read(
      interInvoice({
        recipient: SEZ_RECIPIENT,
        placeOfSupply: { code: '23', name: 'Madhya Pradesh' },
      }),
    );
    expectAll(pdf.text, [
      `GSTIN: ${SEZ_GSTIN}`,
      'Place of supply: Madhya Pradesh (23)',
      SEZ_ENDORSEMENT,
      'IGST @ 18% ₹161.82',
      'CGST @ 9% –',
    ]);
  });

  it('prints the gross and the discount of a discounted setup fee paid by link', async () => {
    const pdf = await read(setupFeeInvoice());
    expectAll(pdf.text, [
      'MenuMesh setup fee (onboarding and printed QR codes) 998313 ₹999.00 ₹500.00 ₹499.00',
      'Payment mode: Razorpay payment link',
      'CGST @ 9% ₹44.91',
      'SGST @ 9% ₹44.91',
      'Invoice total (paid in full) ₹588.82',
      'Rupees Five Hundred Eighty Eight and Eighty Two Paise Only',
    ]);
  });

  it('names the mode of a payment recorded by hand, and says nothing of Razorpay', async () => {
    const pdf = await read(
      intraInvoice({
        paymentSource: 'manual',
        paymentMode: 'bank_transfer',
        razorpayPaymentId: null,
        paidAt: '2026-12-01T18:30:00+00:00',
      }),
    );
    expectAll(pdf.text, ['Payment mode: Bank transfer', 'Paid on: 2 Dec 2026']);
    expect(pdf.text).not.toContain('Razorpay');
  });

  it('leaves out when it was paid where the payment didn’t say', async () => {
    const pdf = await read(intraInvoice({ paidAt: null }));
    expect(pdf.text).not.toContain('Paid on');
  });

  it('prints the wording for an unsigned invoice instead of the signature box', async () => {
    const pdf = await read(intraInvoice({ signingMode: 'none' }));
    expectAll(pdf.text, ['For JAINAV INFOTECH PRIVATE LIMITED', UNSIGNED_WORDING.invoice]);
    expect(pdf.text).not.toContain('Authorised signatory');
  });

  it('shows the recipient’s address as not on record when the copy has none', async () => {
    const doc = intraInvoice();
    const pdf = await read({
      ...doc,
      recipient: {
        ...doc.recipient,
        addressLine1: null,
        addressLine2: null,
        city: null,
        pincode: null,
      },
    });
    expect(pdf.text).toContain('Address (also place of delivery): not on record');
  });
});

describe('a credit note', () => {
  it('prints every Rule 53(1A) item: the invoice it is against, the amounts credited, the refund', async () => {
    const pdf = await read(refundCreditNote());
    expect(pdf.pages).toBe(1);
    expectAll(pdf.text, [
      'CREDIT NOTE',
      'ORIGINAL FOR RECIPIENT',
      'JAINAV INFOTECH PRIVATE LIMITED',
      'GSTIN: 23AAHCJ6800H1ZS',
      'Credit note number: CN/2026-27/00001',
      'Credit note date: 9 Dec 2026',
      'Place of supply: Madhya Pradesh (23)',
      'Reverse charge: No',
      'Bill to Sample Kitchen Private Limited',
      'GSTIN: Unregistered',
      'Against tax invoice: MM/2026-27/00003',
      'Tax invoice date: 4 Dec 2026',
      'Reason: Refund of the payment',
      'Refund mode: Bank transfer',
      'Refunded on: 9 Dec 2026',
      '# Description of service SAC Taxable value credited',
      '1 MenuMesh setup fee (onboarding and printed QR codes) 998313 ₹254.24',
      'Taxable value credited ₹254.24',
      'CGST @ 9% ₹22.88',
      'SGST @ 9% ₹22.88',
      'IGST @ 18% –',
      'Total tax credited ₹45.76',
      'Credit note total ₹300.00',
      'Amount in words Rupees Three Hundred Only',
      'Against tax invoice MM/2026-27/00003 dated 4 Dec 2026: this credit note reduces its value by the amounts above.',
      'Questions about this credit note: support@menumesh.in.',
      'For JAINAV INFOTECH PRIVATE LIMITED',
      'Authorised signatory',
      'CN/2026-27/00001 Page 1 of 1',
    ]);
    expect(pdf.text).not.toContain('TAX INVOICE');
    expect(pdf.text).not.toContain('Razorpay');
  });

  it('names Razorpay’s refund, and a credit note without a refund says why it was issued', async () => {
    const razorpay = await read(
      refundCreditNote({
        refund: {
          source: 'razorpay',
          razorpayRefundId: 'rfnd_SampleRefund01',
          mode: null,
          refundedAt: '2026-12-08T10:00:00+00:00',
        },
      }),
    );
    expectAll(razorpay.text, [
      'Razorpay refund ID: rfnd_SampleRefund01',
      'Refunded on: 8 Dec 2026',
    ]);
    const reissue = await read(refundCreditNote({ reason: 'reissue', refund: null }));
    expect(reissue.text).toContain('Reason: Invoice corrected and issued again');
    expect(reissue.text).not.toContain('Refunded on');
    const error = await read(refundCreditNote({ reason: 'invoice_error', refund: null }));
    expect(error.text).toContain('Reason: Invoice issued in error');
  });

  it('prints IGST for another state and its own wording when unsigned', async () => {
    const pdf = await read(
      refundCreditNote({
        signingMode: 'none',
        recipient: interInvoice().recipient,
        placeOfSupply: { code: '27', name: 'Maharashtra' },
        supplyType: 'inter',
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 4576,
      }),
    );
    expectAll(pdf.text, ['IGST @ 18% ₹45.76', 'CGST @ 9% –', UNSIGNED_WORDING.credit_note]);
    expect(pdf.text).not.toContain('rule 46');
  });

  it('carries no SEZ endorsement: the proviso is the invoice’s, which the note names', async () => {
    const pdf = await read(
      refundCreditNote({
        recipient: SEZ_RECIPIENT,
        supplyType: 'inter',
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 4576,
      }),
    );
    expectAll(pdf.text, [`GSTIN: ${SEZ_GSTIN}`, 'IGST @ 18% ₹45.76']);
    expect(pdf.text).not.toContain('SEZ UNIT');
  });
});

describe('the file', () => {
  it('is the same bytes for the same copy, whenever it is drawn', async () => {
    const first = await renderTaxDocumentPdf(intraInvoice());
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2031-03-31T23:59:59Z'));
    const again = await renderTaxDocumentPdf(structuredClone(intraInvoice()));
    expect(Buffer.from(again).equals(Buffer.from(first))).toBe(true);
    // And a different copy, a different file.
    const other = await renderTaxDocumentPdf(intraInvoice({ number: 'MM/2026-27/00002' }));
    expect(Buffer.from(other).equals(Buffer.from(first))).toBe(false);
  });

  it('carries the number as its title and the issue time as its dates', async () => {
    const pdf = await read(intraInvoice());
    expect(pdf.info).toMatchObject({
      Title: 'MM/2026-27/00001',
      Producer: PRODUCER,
      Creator: CREATOR,
      CreationDate: 'D:20261204053112Z',
      ModDate: 'D:20261204053112Z',
    });
  });

  it('reads cleanly: a classic cross-reference table whose every entry points at its object', async () => {
    const bytes = Buffer.from(await renderTaxDocumentPdf(intraInvoice()));
    expect(bytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.7');
    const pdf = await readPdf(bytes);
    expect(pdf.warnings).toEqual([]);
    const text = bytes.toString('latin1');
    expect(text).not.toContain('/ObjStm');
    expect(text).not.toContain('/XRef');
    // %%EOF and a line feed: a signing tool's update can start right after it (render.ts).
    expect(text.endsWith('\n%%EOF\n')).toBe(true);
    const startxref = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(text)?.[1]);
    expect(text.slice(startxref, startxref + 4)).toBe('xref');
    const table = text.slice(startxref).split(/\r?\n/);
    const [first, count] = table[1]!.split(' ').map(Number) as [number, number];
    expect(first).toBe(0);
    for (let index = 1; index < count; index += 1) {
      const entry = /^(\d{10}) (\d{5}) ([nf])/.exec(table[index + 2]!);
      expect(entry).toBeTruthy();
      if (entry?.[3] !== 'n') continue;
      const offset = Number(entry[1]);
      expect(text.slice(offset, offset + `${index} 0 obj`.length)).toBe(`${index} 0 obj`);
    }
  });

  it('embeds the two fonts as subsets, named as subsets, and stays well under 200 KB', async () => {
    const bytes = await renderTaxDocumentPdf(intraInvoice());
    expect(bytes.length).toBeLessThan(200 * 1024);
    const pdf = await PDFDocument.load(bytes);
    const fonts: { name: string; size: number; glyphs: number }[] = [];
    for (const [, object] of pdf.context.enumerateIndirectObjects()) {
      if (!(object instanceof PDFDict)) continue;
      if (object.get(PDFName.of('Subtype')) !== PDFName.of('Type0')) continue;
      const name = (object.get(PDFName.of('BaseFont')) as PDFName).decodeText();
      const descendant = pdf.context.lookup(
        (object.get(PDFName.of('DescendantFonts')) as PDFArray).get(0) as PDFRef,
        PDFDict,
      );
      const descriptor = pdf.context.lookup(descendant.get(PDFName.of('FontDescriptor')), PDFDict);
      const file = pdf.context.lookup(descriptor.get(PDFName.of('FontFile2')));
      if (!(file instanceof PDFRawStream)) throw new Error(`${name} has no embedded font file`);
      const ttf = decodePDFRawStream(file).decode();
      fonts.push({ name, size: ttf.length, glyphs: fontkit.create(ttf).numGlyphs });
    }
    expect(fonts.map((font) => font.name.replace(/^[A-Z]{6}\+/, '')).sort()).toEqual([
      'NotoSans-Bold',
      'NotoSans-Regular',
    ]);
    for (const font of fonts) {
      expect(font.name).toMatch(/^[A-Z]{6}\+NotoSans-(Regular|Bold)$/);
      // The whole fonts are 621,572 and 631,484 bytes with 3,884 glyphs each.
      expect(font.size).toBeLessThan(60_000);
      expect(font.glyphs).toBeLessThan(120);
    }
  });

  it('keeps every text of the longest values allowed inside the page, its columns and out of the signature box', async () => {
    const doc = worstCaseInvoice();
    const pdf = await read(doc);
    expect(pdf.pages).toBe(1);
    expect(pdf.warnings).toEqual([]);
    const box = SIGNATURE_BOX;
    for (const item of pdf.items) {
      const top = item.y + 1.069 * item.size;
      const bottom = item.y - 0.293 * item.size;
      expect(item.x, item.text).toBeGreaterThanOrEqual(40 - 0.01);
      expect(item.x + item.width, item.text).toBeLessThanOrEqual(PAGE_WIDTH - 40 + 0.01);
      expect(top, item.text).toBeLessThanOrEqual(PAGE_HEIGHT - 40 + 0.01);
      expect(bottom, item.text).toBeGreaterThanOrEqual(20);
      const inBox =
        item.x < box.urx && item.x + item.width > box.llx && bottom < box.ury && top > box.lly;
      expect(inBox, item.text).toBe(false);
    }
    // Shrunk to fit, but no further than the smallest step.
    expect(pdf.items.some((item) => item.text.startsWith('For'))).toBe(true);
    const sizes = pdf.items.map((item) => item.size);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(7.5 * SCALES.at(-1)! - 0.01);
    expect(Math.max(...sizes)).toBeLessThan(16);
    expectAll(pdf.text, [
      'TAX INVOICE',
      'Invoice total (paid in full) ₹10,00,000.00',
      'Rupees Ten Lakh Only',
    ]);
  });

  it('keeps an ordinary invoice and credit note at full size, nothing in the signature box', async () => {
    for (const doc of [intraInvoice(), refundCreditNote(), setupFeeInvoice()]) {
      const pdf = await read(doc);
      expect(Math.max(...pdf.items.map((item) => item.size))).toBe(16);
      const box = SIGNATURE_BOX;
      for (const item of pdf.items) {
        const inBox =
          item.x < box.urx &&
          item.x + item.width > box.llx &&
          item.y - 0.293 * item.size < box.ury &&
          item.y + 1.069 * item.size > box.lly;
        expect(inBox, item.text).toBe(false);
      }
    }
  });
});

describe('what the renderer refuses', () => {
  it('refuses a character its fonts can’t draw, naming the field, before drawing anything', async () => {
    const devanagari = intraInvoice({
      recipient: { ...intraInvoice().recipient, legalName: 'भोजनालय Kitchen' },
    });
    const refused = await renderTaxDocumentPdf(devanagari).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PdfTextError);
    expect(refused).toMatchObject({
      code: 'UNDRAWABLE_CHARACTER',
      field: 'recipient legal name',
      codePoint: 0x092d,
    });
    // The message names the field and the code point, never the text.
    expect((refused as Error).message).not.toContain('Kitchen');

    const emoji = intraInvoice({ description: 'Growth plan 🍛' });
    await expect(renderTaxDocumentPdf(emoji)).rejects.toMatchObject({
      field: 'description',
      codePoint: 0x1f35b,
    });
    const control = intraInvoice({
      recipient: { ...intraInvoice().recipient, city: 'Indore\nCity' },
    });
    await expect(renderTaxDocumentPdf(control)).rejects.toMatchObject({
      field: 'recipient city',
      codePoint: 0x0a,
    });
  });

  it('refuses a layout it doesn’t know', async () => {
    await expect(renderTaxDocumentPdf(intraInvoice({ layoutVersion: 2 }))).rejects.toBeInstanceOf(
      PdfLayoutError,
    );
  });
});

describe('the copy a PDF reads', () => {
  const invoiceRow = {
    id: '0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10',
    number: 'MM/2026-27/00001',
    issued_at: '2026-12-04T05:31:12.345678+00:00',
    issue_date: '2026-12-04',
    signing_mode: 'pc_batch',
    signature_image_id: null,
    layout_version: 1,
    supplier_legal_name: 'JAINAV INFOTECH PRIVATE LIMITED',
    supplier_trade_name: 'MenuMesh',
    supplier_address_line1: '8A Brejeshwary Annex',
    supplier_address_line2: 'Near Bangali Square',
    supplier_city: 'Indore',
    supplier_pincode: '452016',
    supplier_state_code: '23',
    supplier_state_name: 'Madhya Pradesh',
    supplier_gstin: '23AAHCJ6800H1ZS',
    supplier_cin: 'U62099MP2026PTC087972',
    supplier_phone: '+91 92441 17127',
    supplier_email: 'support@menumesh.in',
    supplier_website: 'menumesh.in',
    recipient_legal_name: 'Sample Kitchen Private Limited',
    recipient_trade_name: 'Sample Kitchen',
    recipient_gstin: null,
    recipient_address_line1: '12 MG Road',
    recipient_address_line2: 'Near the Clock Tower',
    recipient_city: 'Indore',
    recipient_pincode: '452001',
    recipient_state_code: '23',
    recipient_state_name: 'Madhya Pradesh',
    recipient_is_sez: false,
    place_of_supply_code: '23',
    place_of_supply_name: 'Madhya Pradesh',
    supply_type: 'intra',
    reverse_charge: false,
    purpose: 'subscription',
    description: 'MenuMesh Growth plan subscription (monthly), 4 Dec 2026 to 3 Jan 2027',
    sac: '998313',
    taxable_paise: 89900,
    rate_bps: 1800,
    cgst_paise: 8091,
    sgst_paise: 8091,
    igst_paise: 0,
    total_paise: 106082,
    gross_paise: 89900,
    discount_paise: 0,
    payment_source: 'razorpay',
    payment_mode: null,
    razorpay_payment_id: 'pay_SampleAutopay01',
    paid_at: '2026-12-04T05:30:55+00:00',
  };

  it('reads an invoice row with exactly the columns it selects', () => {
    expect(parseInvoiceSnapshot(invoiceRow)).toEqual(intraInvoice());
    expect(Object.keys(invoiceRow).sort()).toEqual(TAX_INVOICE_PDF_COLUMNS.split(', ').sort());
    expect(() => parseInvoiceSnapshot({ ...invoiceRow, number: 'CN/2026-27/00001' })).toThrow();
    expect(() => parseInvoiceSnapshot({ ...invoiceRow, reverse_charge: true })).toThrow();
  });

  it('reads a credit note row, its refund included', () => {
    const doc = refundCreditNote();
    const row = {
      ...Object.fromEntries(
        Object.entries(invoiceRow).filter(([key]) =>
          TAX_CREDIT_NOTE_PDF_COLUMNS.split(', ').includes(key),
        ),
      ),
      id: doc.id,
      number: doc.number,
      issued_at: doc.issuedAt,
      issue_date: doc.issueDate,
      purpose: 'setup_fee',
      description: doc.description,
      taxable_paise: 25424,
      cgst_paise: 2288,
      sgst_paise: 2288,
      total_paise: 30000,
      invoice_number: 'MM/2026-27/00003',
      invoice_issue_date: '2026-12-04',
      reason: 'refund',
      refund_source: 'manual',
      razorpay_refund_id: null,
      refund_mode: 'bank_transfer',
      refunded_at: '2026-12-08T18:30:00+00:00',
    };
    expect(Object.keys(row).sort()).toEqual(TAX_CREDIT_NOTE_PDF_COLUMNS.split(', ').sort());
    expect(parseCreditNoteSnapshot(row)).toEqual(doc);
    expect(
      parseCreditNoteSnapshot({
        ...row,
        reason: 'reissue',
        refund_source: null,
        refund_mode: null,
        refunded_at: null,
      }).refund,
    ).toBeNull();
  });

  it('downloads as the number with dashes, ASCII only', () => {
    expect(taxDocumentFilename('MM/2026-27/00001')).toBe('MM-2026-27-00001.pdf');
    expect(taxDocumentFilename('CN/2026-27/00012')).toBe('CN-2026-27-00012.pdf');
    expect(taxDocumentFilename('MM/2026-27/00001', 'unsigned')).toBe(
      'MM-2026-27-00001-unsigned.pdf',
    );
    expect(taxDocumentFilename('MM/2026-27/0000"1')).toBe('MM-2026-27-00001.pdf');
  });
});

describe('printing', () => {
  it('prints dates in India, rates and wrapped lines', () => {
    expect(printedDate('2026-12-04')).toBe('4 Dec 2026');
    expect(printedDate('2027-03-31')).toBe('31 Mar 2027');
    expect(indiaDay('2026-12-04T18:29:59Z')).toBe('2026-12-04');
    expect(indiaDay('2026-12-04T18:30:00Z')).toBe('2026-12-05');
    expect(indiaDay('2027-03-31T18:30:00+00:00')).toBe('2027-04-01');
    expect([printedRate(1800), printedRate(900), printedRate(625), printedRate(1250)]).toEqual([
      '18%',
      '9%',
      '6.25%',
      '12.5%',
    ]);
    const m: TextMeasure = { ascent: 1, descent: 0, width: (_w, _s, text) => text.length };
    expect(wrapText(m, 'regular', 10, 'one two three', 7)).toEqual(['one two', 'three']);
    expect(wrapText(m, 'regular', 10, 'abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrapText(m, 'regular', 10, '', 4)).toEqual([]);
  });

  it('draws an ordinary document at full size and the longest one smaller', () => {
    const m: TextMeasure = {
      ascent: 1.069,
      descent: 0.293,
      width: (weight, size, text) => text.length * size * (weight === 'bold' ? 0.62 : 0.56),
    };
    expect(layoutTaxDocument(intraInvoice(), m).scale).toBe(1);
    expect(layoutTaxDocument(worstCaseInvoice(), m).scale).toBeLessThan(1);
  });
});
