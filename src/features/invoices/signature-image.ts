import { z } from 'zod';

import { refusalMessage } from '@/lib/db-errors';

/**
 * The director's signature image (docs/DECISIONS.md SA-113): a PNG of the handwritten signature,
 * uploaded in Platform settings, Invoices (settings.manage), and drawn into the signature box of
 * every tax invoice and credit note issued while signing is image. Kept in the database only
 * (public.invoice_signature_images), each upload a new version. These are the rules both the
 * browser and the server use; the server checks the file itself (signature-png.ts), draws it once
 * with pdf-lib, and the database checks it again as it stores it.
 */

/** At most 300 KB (KiB, as every size here): a scanned signature is a few dozen. */
export const SIGNATURE_IMAGE_MAX_BYTES = 300 * 1024;
/** Its size in pixels, as its PNG header says. */
export const SIGNATURE_IMAGE_WIDTH = { min: 200, max: 3000 } as const;
export const SIGNATURE_IMAGE_HEIGHT = { min: 50, max: 1500 } as const;

/** Where the team's settings show the current image (settings.manage). */
export const SIGNATURE_IMAGE_PATH = '/super/settings/invoice-signature';

/** What the file input asks for, under it. */
export const SIGNATURE_IMAGE_HINT =
  'A PNG of the director’s handwritten signature, cropped close, on white or a transparent background: at most 300 KB, 200 to 3,000 pixels wide and 50 to 1,500 high. Documents issued after an upload are drawn with it; issued ones keep theirs.';

/**
 * Why an image is refused (SIGNATURE_IMAGE_INVALID's DETAIL, worded in src/lib/db-errors.ts):
 *   too_large   more than 300 KB;
 *   not_png     not a PNG: no PNG signature and header, or a header no PNG has;
 *   damaged     a PNG whose chunks or compressed pixels are broken or cut short;
 *   too_small   less than 200 pixels wide or 50 high;
 *   too_big     more than 3,000 pixels wide or 1,500 high;
 *   unreadable  a PNG pdf-lib can't draw into a PDF (an animated one, say).
 */
export const SIGNATURE_IMAGE_PROBLEMS = [
  'too_large',
  'not_png',
  'damaged',
  'too_small',
  'too_big',
  'unreadable',
] as const;
export type SignatureImageProblem = (typeof SIGNATURE_IMAGE_PROBLEMS)[number];

/** Said when the form is sent with no file chosen. */
export const NO_SIGNATURE_IMAGE_FILE = 'Choose a PNG of the signature to upload.';

/**
 * What the browser can see before it sends a file, in words: none chosen, or one too large to
 * take. Everything else is the server's to check, never the file's name or the type it claims.
 */
export function signatureFileProblem(file: { size: number } | null): string | null {
  if (!file || file.size === 0) return NO_SIGNATURE_IMAGE_FILE;
  if (file.size > SIGNATURE_IMAGE_MAX_BYTES) {
    return refusalMessage('SIGNATURE_IMAGE_INVALID', 'too_large');
  }
  return null;
}

/** The current image, as the settings show it: never its bytes. */
export type SignatureImageInfo = {
  id: string;
  sha256: string;
  byteSize: number;
  width: number;
  height: number;
  uploadedAt: string;
};

const infoSchema = z.object({
  id: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byte_size: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  uploaded_at: z.string().min(1),
});

/** public.platform_invoice_signature's answer (or an upload's), as the settings use it. */
export function parseSignatureImageInfo(data: unknown): SignatureImageInfo {
  const row = infoSchema.parse(data);
  return {
    id: row.id,
    sha256: row.sha256,
    byteSize: row.byte_size,
    width: row.width,
    height: row.height,
    uploadedAt: row.uploaded_at,
  };
}

/** An image's size as the settings print it: 12 KB, at least 1 KB. */
export function kilobytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
