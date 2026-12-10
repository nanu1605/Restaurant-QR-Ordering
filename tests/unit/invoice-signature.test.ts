import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

import { decodePDFRawStream, PDFDocument, PDFRawStream } from 'pdf-lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as previewGet } from '@/app/super/(panel)/settings/invoice-signature/route';
import { uploadInvoiceSignature } from '@/features/invoices/actions';
import { drawAndStoreUnsignedPdf, loadSignatureImage } from '@/features/invoices/documents';
import {
  layoutTaxDocument,
  PdfLayoutError,
  SIGNATURE_BOX,
  SIGNATURE_IMAGE_PADDING,
  signatureImagePlacement,
  UNSIGNED_WORDING,
  type TextMeasure,
} from '@/features/invoices/pdf/layout';
import {
  PdfSignatureError,
  renderTaxDocumentPdf,
  signatureEmbeds,
  type SignatureImage,
} from '@/features/invoices/pdf/render';
import type { InvoiceSnapshot } from '@/features/invoices/pdf/snapshot';
import {
  NO_SIGNATURE_IMAGE_FILE,
  SIGNATURE_IMAGE_MAX_BYTES,
  SIGNATURE_IMAGE_PROBLEMS,
} from '@/features/invoices/signature-image';
import { readSignaturePng } from '@/features/invoices/signature-png';
import { dbErrorMessage, SIGNATURE_IMAGE_MESSAGES } from '@/lib/db-errors';

import { fakeSignaturePng, pngChunk } from '../fake-signature-image';
import { readPdf, readPdfImages } from './pdf-reader';
import { intraInvoice, refundCreditNote } from './tax-document-fixtures';

// Signing with the director's signature image (docs/DECISIONS.md SA-113): the PNG checked by its
// own bytes, the upload (its permission, its refusals, what the database is asked to store), the
// preview, and the PDF drawn with the image in the signature box: where it goes, what else the page
// says, that only its pixels go in, and that the drawing never takes another version. The
// database's side (who may, the snapshot, nothing to sign, the email) is pgTAP 706's. The image is
// a made-up squiggle drawn in code (tests/fake-signature-image.ts), nobody's signature.

const guards = vi.hoisted(() => ({
  requirePlatformPermission: vi.fn<(permission: string) => Promise<{ id: string }>>(async () => ({
    id: 'u1',
  })),
}));
const cache = vi.hoisted(() => ({ refresh: vi.fn() }));
const db = vi.hoisted(() => ({ rpc: vi.fn(), adminRpc: vi.fn() }));
vi.mock('@/lib/auth/guards', () => guards);
vi.mock('next/cache', () => cache);
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: db.rpc }) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: db.adminRpc }) }));

const IMAGE_ID = '9b1f3c2d-4e5a-4b6c-8d7e-0f1a2b3c4d5e';
const OTHER_ID = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const PNG = fakeSignaturePng();
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

/** A document signed with the image (its version IMAGE_ID). */
const imageInvoice = (over: Partial<InvoiceSnapshot> = {}) =>
  intraInvoice({ signingMode: 'image', signatureImageId: IMAGE_ID, ...over });
const signature = (png: Uint8Array = PNG, id = IMAGE_ID): SignatureImage => ({ id, png });

/** The upload's form, as the settings send it. */
const form = (bytes: Uint8Array | null, name = 'signature.png') => {
  const data = new FormData();
  if (bytes) data.set('file', new File([new Uint8Array(bytes)], name, { type: 'image/png' }));
  return data;
};

/** How the database describes the current image (public.platform_invoice_signature). */
const stored = (bytes: Uint8Array, over: Record<string, unknown> = {}) => ({
  id: IMAGE_ID,
  sha256: sha256(bytes),
  byte_size: bytes.length,
  width: 600,
  height: 200,
  uploaded_at: '2026-12-10T05:30:00+00:00',
  ...over,
});

beforeEach(() => {
  guards.requirePlatformPermission.mockClear();
  cache.refresh.mockClear();
  db.rpc.mockReset();
  db.adminRpc.mockReset();
});

// ─── The PNG ─────────────────────────────────────────────────────────────────

describe('a signature image’s PNG', () => {
  it('is read by its own bytes: its size, whatever its encoding pdf-lib draws', async () => {
    expect(readSignaturePng(PNG)).toEqual({
      ok: true,
      width: 600,
      height: 200,
      bitDepth: 8,
      colourType: 6,
    });
    // 16-bit, interlaced and without alpha all decode in pdf-lib 1.17.1 (to 8 bits), so they pass.
    for (const png of [
      fakeSignaturePng({ bitDepth: 16 }),
      fakeSignaturePng({ interlace: 1 }),
      fakeSignaturePng({ colourType: 2, width: 200, height: 50 }),
      fakeSignaturePng({ width: 3000, height: 1500, colourType: 2 }),
    ]) {
      expect(readSignaturePng(png)).toMatchObject({ ok: true });
      expect(await signatureEmbeds(png)).toBe(true);
    }
  });

  it('refuses what isn’t a PNG, whatever its name says', () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Uint8Array(64)]);
    const header = (patch: (bytes: Uint8Array) => void) => {
      const bytes = new Uint8Array(PNG);
      patch(bytes);
      return bytes;
    };
    for (const bytes of [
      new Uint8Array(0),
      jpeg,
      new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      PNG.subarray(0, 20),
      header((bytes) => (bytes[11] = 14)), // IHDR of the wrong length
      header((bytes) => (bytes[25] = 5)), // no colour type 5
      header((bytes) => (bytes[24] = 3)), // RGBA in 3 bits
      header((bytes) => (bytes[26] = 1)), // compression method 1
      header((bytes) => (bytes[28] = 2)), // interlace method 2
    ]) {
      expect(readSignaturePng(bytes)).toEqual({ ok: false, problem: 'not_png' });
    }
  });

  it('refuses one over 300 KB, smaller than 200 x 50 or larger than 3,000 x 1,500 pixels', () => {
    const large = new Uint8Array(SIGNATURE_IMAGE_MAX_BYTES + 1);
    large.set(PNG);
    expect(readSignaturePng(large)).toEqual({ ok: false, problem: 'too_large' });
    expect(readSignaturePng(fakeSignaturePng({ width: 199 }))).toMatchObject({
      problem: 'too_small',
    });
    expect(readSignaturePng(fakeSignaturePng({ height: 49 }))).toMatchObject({
      problem: 'too_small',
    });
    expect(readSignaturePng(fakeSignaturePng({ width: 3001, colourType: 2 }))).toMatchObject({
      problem: 'too_big',
    });
    expect(readSignaturePng(fakeSignaturePng({ height: 1501, colourType: 2 }))).toMatchObject({
      problem: 'too_big',
    });
  });

  it('refuses a damaged one before pdf-lib sees it, so its decoder never loops on it', () => {
    const rows = (bytes: number) => deflateSync(new Uint8Array(bytes));
    const iend = PNG.length - 12;
    const tampered = new Uint8Array(PNG);
    // A byte of the compressed pixels: their chunk's CRC no longer holds.
    tampered[iend - 8] = tampered[iend - 8]! ^ 0xff;
    for (const bytes of [
      tampered,
      PNG.subarray(0, PNG.length - 5), // cut short
      PNG.subarray(0, iend), // no IEND
      Uint8Array.from([...PNG, 0, 0]), // something after IEND
      // Not a zlib stream: pdf-lib's own decoder never returns on this one.
      fakeSignaturePng({ idat: new TextEncoder().encode('not zlib data at all') }),
      fakeSignaturePng({ idat: rows(10) }), // rows missing
      fakeSignaturePng({ idat: rows(600 * 200 * 4 + 200 + 1) }), // rows too many
      fakeSignaturePng({ idat: deflateSync(new Uint8Array(200 * (1 + 600 * 4))).subarray(0, 30) }),
      fakeSignaturePng({ chunks: [['IHDR', PNG.subarray(16, 29)]] }), // a second header
    ]) {
      expect(readSignaturePng(bytes)).toEqual({ ok: false, problem: 'damaged' });
    }
    // No pixels at all.
    const noPixels = Uint8Array.from([
      ...PNG.subarray(0, 33),
      ...pngChunk('IEND', new Uint8Array(0)),
    ]);
    expect(readSignaturePng(noPixels)).toEqual({ ok: false, problem: 'damaged' });
  });

  it('refuses an animated one, which pdf-lib doesn’t draw, and pdf-lib’s own refusals', async () => {
    const animated = fakeSignaturePng({ chunks: [['acTL', new Uint8Array(8)]] });
    expect(readSignaturePng(animated)).toEqual({ ok: false, problem: 'unreadable' });
    // A palette image with no palette: whole, but pdf-lib can't draw it.
    const header = Buffer.alloc(13);
    header.writeUInt32BE(600, 0);
    header.writeUInt32BE(200, 4);
    header[8] = 8;
    header[9] = 3;
    const paletteless = Uint8Array.from([
      ...PNG.subarray(0, 8),
      ...pngChunk('IHDR', header),
      ...pngChunk('IDAT', deflateSync(new Uint8Array(200 * (1 + 600)))),
      ...pngChunk('IEND', new Uint8Array(0)),
    ]);
    expect(readSignaturePng(paletteless)).toMatchObject({ ok: true, colourType: 3 });
    expect(await signatureEmbeds(paletteless)).toBe(false);
  });

  it('words each refusal in plain English, the same for the browser, the server and the database', () => {
    expect(Object.keys(SIGNATURE_IMAGE_MESSAGES).sort()).toEqual(
      [...SIGNATURE_IMAGE_PROBLEMS].sort(),
    );
    for (const problem of SIGNATURE_IMAGE_PROBLEMS) {
      const message = dbErrorMessage({
        code: 'P0001',
        message: 'SIGNATURE_IMAGE_INVALID',
        details: problem,
      });
      expect(message, problem).toBe(SIGNATURE_IMAGE_MESSAGES[problem]);
      expect(message, problem).toMatch(/^[A-Z].*\.$/);
    }
    expect(SIGNATURE_IMAGE_MESSAGES.too_large).toBe(
      'A signature image is at most 300 KB. Crop it close to the signature, or save it smaller, then upload it again.',
    );
    expect(
      dbErrorMessage({ code: 'P0001', message: 'SIGNING_MODE_MISMATCH', details: 'image' }),
    ).toBe(
      'This document is signed with the director’s signature image as its PDF is drawn: there is nothing to sign on the PC.',
    );
  });
});

// ─── The upload ──────────────────────────────────────────────────────────────

describe('uploading the signature image (settings.manage)', () => {
  const refusal = (problem: string) => ({
    ok: false,
    error: SIGNATURE_IMAGE_MESSAGES[problem],
    code: 'SIGNATURE_IMAGE_INVALID',
    detail: problem,
  });

  it('checks the file, draws it once with pdf-lib, then has the database store it', async () => {
    db.rpc.mockResolvedValueOnce({ data: { ...stored(PNG), stored: true }, error: null });
    await expect(uploadInvoiceSignature(form(PNG))).resolves.toEqual({
      ok: true,
      data: {
        id: IMAGE_ID,
        sha256: sha256(PNG),
        byteSize: PNG.length,
        width: 600,
        height: 200,
        uploadedAt: '2026-12-10T05:30:00+00:00',
        stored: true,
      },
    });
    expect(guards.requirePlatformPermission).toHaveBeenCalledWith('settings.manage');
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.rpc).toHaveBeenCalledWith('platform_upload_invoice_signature', {
      p_png: base64(PNG),
    });
    expect(db.adminRpc).not.toHaveBeenCalled();
    expect(cache.refresh).toHaveBeenCalled();
  });

  it('is the team’s with settings.manage only: nothing is read or stored without it', async () => {
    guards.requirePlatformPermission.mockRejectedValueOnce(new Error('NEXT_REDIRECT'));
    await expect(uploadInvoiceSignature(form(PNG))).rejects.toThrow('NEXT_REDIRECT');
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('refuses each bad file in words, by its bytes and never its name, and stores nothing', async () => {
    await expect(uploadInvoiceSignature(form(null))).resolves.toEqual({
      ok: false,
      error: NO_SIGNATURE_IMAGE_FILE,
      fieldErrors: undefined,
    });
    const large = new Uint8Array(SIGNATURE_IMAGE_MAX_BYTES + 1);
    large.set(PNG);
    const animated = fakeSignaturePng({ chunks: [['acTL', new Uint8Array(8)]] });
    const cases: [Uint8Array, string][] = [
      [new TextEncoder().encode('GIF89a, named .png'), 'not_png'],
      [large, 'too_large'],
      [fakeSignaturePng({ width: 120 }), 'too_small'],
      [fakeSignaturePng({ width: 3200, colourType: 2 }), 'too_big'],
      [fakeSignaturePng({ idat: new TextEncoder().encode('not zlib data at all') }), 'damaged'],
      [animated, 'unreadable'],
    ];
    for (const [bytes, problem] of cases) {
      await expect(uploadInvoiceSignature(form(bytes)), problem).resolves.toMatchObject(
        refusal(problem),
      );
    }
    // A real PNG named otherwise is a PNG all the same.
    db.rpc.mockResolvedValueOnce({ data: { ...stored(PNG), stored: true }, error: null });
    await expect(uploadInvoiceSignature(form(PNG, 'scan.jpg'))).resolves.toMatchObject({
      ok: true,
    });
    expect(db.rpc).toHaveBeenCalledTimes(1);
  });

  it('says so when the image is the current one already, and words the database’s refusals', async () => {
    db.rpc.mockResolvedValueOnce({ data: { ...stored(PNG), stored: false }, error: null });
    await expect(uploadInvoiceSignature(form(PNG))).resolves.toMatchObject({
      ok: true,
      data: { stored: false },
    });
    db.rpc.mockResolvedValueOnce({
      data: null,
      error: { code: 'P0001', message: 'SIGNATURE_IMAGE_INVALID', details: 'too_big' },
    });
    await expect(uploadInvoiceSignature(form(PNG))).resolves.toMatchObject(refusal('too_big'));
    db.rpc.mockResolvedValueOnce({
      data: null,
      error: { code: 'P0001', message: 'FORBIDDEN', details: '' },
    });
    await expect(uploadInvoiceSignature(form(PNG))).resolves.toMatchObject({
      ok: false,
      error: "You don't have permission to do that.",
    });
    // What the database kept must be what was sent.
    db.rpc.mockResolvedValueOnce({
      data: { ...stored(PNG), sha256: 'b'.repeat(64), stored: true },
      error: null,
    });
    await expect(uploadInvoiceSignature(form(PNG))).rejects.toThrow('not the one sent');
  });
});

// ─── The preview ─────────────────────────────────────────────────────────────

describe('GET /super/settings/invoice-signature (settings.manage)', () => {
  it('serves the current image as a PNG, never cached or sniffed', async () => {
    db.rpc.mockResolvedValueOnce({ data: { ...stored(PNG), png: base64(PNG) }, error: null });
    const response = await previewGet();
    expect(guards.requirePlatformPermission).toHaveBeenCalledWith('settings.manage');
    expect(db.rpc).toHaveBeenCalledWith('platform_invoice_signature', { p_png: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-length')).toBe(String(PNG.length));
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
  });

  it('answers 404 while none is uploaded, and refuses an image that didn’t arrive whole', async () => {
    db.rpc.mockResolvedValueOnce({ data: null, error: null });
    const none = await previewGet();
    expect(none.status).toBe(404);
    expect(none.headers.get('cache-control')).toBe('private, no-store');
    expect(none.headers.get('content-type')).not.toBe('image/png');
    db.rpc.mockResolvedValueOnce({
      data: { ...stored(PNG), sha256: '0'.repeat(64), png: base64(PNG) },
      error: null,
    });
    await expect(previewGet()).rejects.toThrow('did not arrive whole');
  });

  it('is the team’s with settings.manage only: nothing is read without it', async () => {
    guards.requirePlatformPermission.mockRejectedValueOnce(new Error('NEXT_REDIRECT'));
    await expect(previewGet()).rejects.toThrow('NEXT_REDIRECT');
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

// ─── The PDF ─────────────────────────────────────────────────────────────────

const box = SIGNATURE_BOX;
const room = {
  left: box.llx + SIGNATURE_IMAGE_PADDING,
  bottom: box.lly + SIGNATURE_IMAGE_PADDING,
  right: box.urx - SIGNATURE_IMAGE_PADDING,
  top: box.ury - SIGNATURE_IMAGE_PADDING,
};

describe('where the image goes', () => {
  it('fills the signature box less 4 pt at its own aspect ratio, centred both ways', () => {
    const wide = signatureImagePlacement({ width: 600, height: 200 });
    expect(wide.x).toBeCloseTo(387, 9);
    expect(wide.y).toBeCloseTo(60, 9);
    expect(wide.width).toBeCloseTo(156, 9);
    expect(wide.height).toBeCloseTo(52, 9);
    for (const size of [
      { width: 3000, height: 50 },
      { width: 200, height: 1500 },
      { width: 860, height: 260 },
      { width: 1000, height: 1000 },
    ]) {
      const placed = signatureImagePlacement(size);
      expect(placed.width / placed.height).toBeCloseTo(size.width / size.height, 6);
      expect(placed.x).toBeGreaterThanOrEqual(room.left - 1e-9);
      expect(placed.y).toBeGreaterThanOrEqual(room.bottom - 1e-9);
      expect(placed.x + placed.width).toBeLessThanOrEqual(room.right + 1e-9);
      expect(placed.y + placed.height).toBeLessThanOrEqual(room.top + 1e-9);
      // Centred, and touching the room on one side or the other.
      expect(placed.x + placed.width / 2).toBeCloseTo((box.llx + box.urx) / 2, 6);
      expect(placed.y + placed.height / 2).toBeCloseTo((box.lly + box.ury) / 2, 6);
      expect(Math.min(placed.x - room.left, placed.y - room.bottom)).toBeCloseTo(0, 6);
    }
  });

  it('is in the layout only for a document signed with the image, with nothing else changed', () => {
    const m: TextMeasure = {
      ascent: 1.069,
      descent: 0.293,
      width: (weight, size, text) => text.length * size * (weight === 'bold' ? 0.62 : 0.56),
    };
    const size = { width: 600, height: 200 };
    const signed = layoutTaxDocument(imageInvoice(), m, size);
    const batch = layoutTaxDocument(intraInvoice(), m);
    expect(signed.ops.filter((op) => op.kind === 'image')).toEqual([
      { kind: 'image', ...signatureImagePlacement(size) },
    ]);
    // Everything else is drawn as for a document signed on the PC: the box, its label, the rest.
    expect(signed.ops.filter((op) => op.kind !== 'image')).toEqual(batch.ops);
    expect(() => layoutTaxDocument(imageInvoice(), m)).toThrow(PdfLayoutError);
    expect(() => layoutTaxDocument(intraInvoice(), m, size)).toThrow(PdfLayoutError);
    expect(() => layoutTaxDocument(intraInvoice({ signingMode: 'none' }), m, size)).toThrow(
      'not with the signature image',
    );
  });
});

describe('a document drawn with the signature image', () => {
  it('has the image in the signature box, “Authorised signatory” under it, and no unsigned wording', async () => {
    const bytes = await renderTaxDocumentPdf(imageInvoice(), signature());
    const pdf = await readPdf(bytes);
    expect(pdf.warnings).toEqual([]);
    expect(pdf.text).toContain('For JAINAV INFOTECH PRIVATE LIMITED');
    expect(pdf.text).toContain('Authorised signatory');
    expect(pdf.text).not.toContain(UNSIGNED_WORDING.invoice);
    expect(pdf.text).not.toContain('computer-generated');
    const [image, ...more] = await readPdfImages(bytes);
    expect(more).toEqual([]);
    const placed = signatureImagePlacement({ width: 600, height: 200 });
    expect(image!.x).toBeCloseTo(placed.x, 3);
    expect(image!.y).toBeCloseTo(placed.y, 3);
    expect(image!.width).toBeCloseTo(placed.width, 3);
    expect(image!.height).toBeCloseTo(placed.height, 3);
    // The rest of the page as a document signed on the PC draws it.
    const batch = await readPdf(await renderTaxDocumentPdf(intraInvoice()));
    expect(pdf.text).toBe(batch.text);
    expect(await readPdfImages(await renderTaxDocumentPdf(intraInvoice()))).toEqual([]);
  });

  it('carries it on a credit note too', async () => {
    const note = refundCreditNote({ signingMode: 'image', signatureImageId: IMAGE_ID });
    const bytes = await renderTaxDocumentPdf(note, signature());
    expect(await readPdfImages(bytes)).toHaveLength(1);
    const pdf = await readPdf(bytes);
    expect(pdf.text).toContain('Authorised signatory');
    expect(pdf.text).not.toContain(UNSIGNED_WORDING.credit_note);
  });

  it('takes only the image’s pixels: no text a PNG holds reaches the PDF', async () => {
    const marker = 'Scanned-by-MenuMesh-test-7f3a9c';
    const png = fakeSignaturePng({ text: { keyword: 'Author', value: marker } });
    expect(Buffer.from(png).toString('latin1')).toContain(marker);
    const bytes = await renderTaxDocumentPdf(imageInvoice(), signature(png));
    expect(Buffer.from(bytes).toString('latin1')).not.toContain(marker);
    // Nor inside any stream, decompressed.
    const pdf = await PDFDocument.load(bytes);
    let streams = 0;
    for (const [, object] of pdf.context.enumerateIndirectObjects()) {
      if (!(object instanceof PDFRawStream)) continue;
      streams += 1;
      const decoded = Buffer.from(decodePDFRawStream(object).decode()).toString('latin1');
      expect(decoded).not.toContain(marker);
    }
    // The page, the two fonts' files, and the image with its transparency at least.
    expect(streams).toBeGreaterThan(3);
  });

  it('is not signed digitally: no signature, signature field or form in it', async () => {
    const text = Buffer.from(await renderTaxDocumentPdf(imageInvoice(), signature())).toString(
      'latin1',
    );
    for (const name of ['/Sig', '/ByteRange', '/AcroForm']) {
      expect(text, name).not.toContain(name);
    }
  });

  it('is the same bytes for the same copy and version, and another version gives another file', async () => {
    const first = await renderTaxDocumentPdf(imageInvoice(), signature());
    const again = await renderTaxDocumentPdf(structuredClone(imageInvoice()), signature());
    expect(Buffer.from(again).equals(Buffer.from(first))).toBe(true);
    const newer = fakeSignaturePng({ width: 800, height: 240 });
    const other = await renderTaxDocumentPdf(
      imageInvoice({ signatureImageId: OTHER_ID }),
      signature(newer, OTHER_ID),
    );
    expect(Buffer.from(other).equals(Buffer.from(first))).toBe(false);
  });

  it('is never drawn without its own version, nor with a broken PNG', async () => {
    await expect(renderTaxDocumentPdf(imageInvoice())).rejects.toBeInstanceOf(PdfSignatureError);
    await expect(renderTaxDocumentPdf(imageInvoice(), signature(PNG, OTHER_ID))).rejects.toThrow(
      'it names another version',
    );
    await expect(
      renderTaxDocumentPdf(
        imageInvoice(),
        signature(fakeSignaturePng({ idat: new TextEncoder().encode('not zlib data at all') })),
      ),
    ).rejects.toThrow('its PNG is damaged');
    // A document not signed with it draws as before, whatever is passed.
    expect(
      Buffer.from(await renderTaxDocumentPdf(intraInvoice(), signature())).equals(
        Buffer.from(await renderTaxDocumentPdf(intraInvoice())),
      ),
    ).toBe(true);
  });
});

describe('drawing and storing a document signed with the image (the server)', () => {
  const admin = () => ({ rpc: db.adminRpc }) as never;

  it('draws it with the version it names, read with the service role, and stores it', async () => {
    db.adminRpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === 'invoice_signature_image') {
        return {
          data: args.p_id === IMAGE_ID ? { ...stored(PNG), png: base64(PNG) } : null,
          error: null,
        };
      }
      return { data: { stored: true, sha256: 'x', email_queued: true }, error: null };
    });
    const bytes = await drawAndStoreUnsignedPdf(imageInvoice(), admin());
    expect(db.adminRpc).toHaveBeenCalledWith('invoice_signature_image', { p_id: IMAGE_ID });
    expect(db.adminRpc).toHaveBeenCalledWith('store_unsigned_tax_document', {
      p_kind: 'invoice',
      p_id: imageInvoice().id,
      p_pdf: base64(bytes),
    });
    expect(
      Buffer.from(bytes).equals(
        Buffer.from(await renderTaxDocumentPdf(imageInvoice(), signature())),
      ),
    ).toBe(true);
    // A document signed otherwise reads no image.
    db.adminRpc.mockClear();
    await drawAndStoreUnsignedPdf(intraInvoice(), admin());
    expect(db.adminRpc).not.toHaveBeenCalledWith('invoice_signature_image', expect.anything());
  });

  it('refuses a version that isn’t stored, or didn’t arrive whole, and stores nothing', async () => {
    db.adminRpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(loadSignatureImage(admin(), IMAGE_ID)).rejects.toThrow('is not stored');
    db.adminRpc.mockResolvedValueOnce({
      data: { ...stored(PNG), sha256: '0'.repeat(64), png: base64(PNG) },
      error: null,
    });
    await expect(drawAndStoreUnsignedPdf(imageInvoice(), admin())).rejects.toThrow(
      'did not arrive whole',
    );
    expect(db.adminRpc).not.toHaveBeenCalledWith('store_unsigned_tax_document', expect.anything());
  });
});
