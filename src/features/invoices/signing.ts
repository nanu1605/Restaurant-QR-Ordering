import { parseTaxDocumentNumber } from './numbers';

/**
 * Signing MenuMesh's tax invoices and credit notes on the PC (docs/DECISIONS.md SA-108; the
 * owner's choice of 4 Dec 2026): the team downloads a batch of the unsigned PDFs waiting, the
 * director signs each in append mode with the Class 3 DSC on its USB token (a visible signature in
 * the box the layout leaves, src/features/invoices/pdf/layout.ts SIGNATURE_BOX), and the team
 * uploads the signed files one by one. A signed file must be the unsigned one, byte for byte, with
 * a signature appended (an incremental update); the database stores it once and queues its email.
 * The rules here are the ones a form can show; the checks themselves are in signed-pdf.ts and,
 * again, in the database (private.signed_pdf_problem).
 */

/**
 * The largest signed PDF taken: 1.5 MiB. An invoice is about 26 KB unsigned and a signature with
 * its certificates, a timestamp and a visible appearance adds tens of KB; the server action's
 * 2 MiB body limit (next.config.ts) leaves room for the form's own bytes.
 */
export const SIGNED_PDF_MAX_BYTES = 1_572_864;

/**
 * At most this many documents in one batch ZIP, oldest first: about 1.5 MB to download and a few
 * seconds of drawing for those with no PDF yet. More waiting: sign this batch, then download the
 * next.
 */
export const SIGNING_BATCH_MAX = 50;

/** Health flags the signing as late once the oldest document waiting is older than this. */
export const SIGNING_OVERDUE_DAYS = 2;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a document issued at `issuedAt` has waited to be signed at `now`, in whole days, and
 * whether that is overdue: more than SIGNING_OVERDUE_DAYS, as Health counts it (Rule 47's 30 days
 * is the outer limit).
 */
export function signingWait(issuedAt: string, now: Date): { days: number; overdue: boolean } {
  const waited = now.getTime() - new Date(issuedAt).getTime();
  return {
    days: Math.max(0, Math.floor(waited / DAY_MS)),
    overdue: waited > SIGNING_OVERDUE_DAYS * DAY_MS,
  };
}

/**
 * How far past the layout's signature box (src/features/invoices/pdf/layout.ts SIGNATURE_BOX) a
 * visible signature may reach, in points (a sixth of an inch): room for a box drawn by hand around
 * the printed one.
 */
export const SIGNATURE_BOX_MARGIN = 6;

/** Why a signed file is refused (the DETAIL of SIGNED_PDF_INVALID), in the order checked. */
export const SIGNED_PDF_PROBLEMS = [
  'too_large',
  'not_pdf',
  'not_appended',
  'no_signature',
  'byte_range',
  'not_to_end',
  'contents',
  'not_incremental',
  'changes_document',
  'signature_box',
] as const;
export type SignedPdfProblem = (typeof SIGNED_PDF_PROBLEMS)[number];

/** A document's number as a file name holds it: MM-2026-27-00001, not glued to more digits. */
const NUMBER_IN_NAME = /(?<![A-Za-z0-9])(MM|CN)-([0-9]{4})-([0-9]{2})-([0-9]{5})(?![0-9])/gi;

/**
 * The document a file's name names: its number as the batch wrote it (MM-2026-27-00001.pdf), also
 * with what a signing tool adds around it (MM-2026-27-00001_signed.pdf). Null when the name holds
 * none, or two different ones.
 */
export function numberFromFileName(name: string): string | null {
  const numbers = new Set<string>();
  for (const [, prefix = '', start, end, serial] of name.matchAll(NUMBER_IN_NAME)) {
    const number = `${prefix.toUpperCase()}/${start}-${end}/${serial}`;
    if (parseTaxDocumentNumber(number)) numbers.add(number);
  }
  return numbers.size === 1 ? [...numbers][0]! : null;
}
