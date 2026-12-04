import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { actionOk, fromDbError, type ActionResult } from '@/lib/action-result';
import type { Database } from '@/types/database';

import { storeSignedPdf, TAX_DOCUMENT_KINDS } from './documents';
import type { TaxDocumentKind } from './pdf/snapshot';
import {
  appendsTo,
  sha256Hex,
  signedPdfProblem,
  startsAsPdf,
  type UnsignedPdf,
} from './signed-pdf';
import { listDocumentsToSign } from './signing-batch';
import { numberFromFileName, SIGNED_PDF_MAX_BYTES } from './signing';

/**
 * A PDF signed on the PC, uploaded by the team (docs/DECISIONS.md SA-108): one file a call. Its
 * name names its document (the batch's MM-2026-27-00001.pdf, also with what a signing tool adds);
 * a name a tool left with no number at all is matched instead to the one document waiting whose
 * unsigned PDF the file starts with. The document must be signed on the PC, its unsigned PDF
 * drawn, and the file that PDF with a signature appended (signed-pdf.ts). Each refusal carries a
 * code worded in src/lib/db-errors.ts, the same codes the database raises when it checks the file
 * again as it stores it.
 */

type Client = SupabaseClient<Database>;

export type SigningState = {
  kind: TaxDocumentKind;
  id: string;
  number: string;
  signingMode: 'pc_batch' | 'remote' | 'none';
  /** The unsigned PDF as stored, or null before it is drawn. */
  unsigned: UnsignedPdf | null;
  /** The signed copy's SHA-256, once there is one. */
  signedSha256: string | null;
};

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const signingStateSchema = z.object({
  kind: z.enum(TAX_DOCUMENT_KINDS),
  id: z.uuid(),
  number: z.string().regex(/^(MM|CN)\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/),
  signing_mode: z.enum(['pc_batch', 'remote', 'none']),
  unsigned_size: z.number().int().positive().nullable(),
  unsigned_sha256: sha256.nullable(),
  signed_sha256: sha256.nullable(),
});

/** public.platform_tax_document_signing's answer: null for a number no document has. */
export function parseSigningState(data: unknown): SigningState | null {
  if (data === null) return null;
  const state = signingStateSchema.parse(data);
  return {
    kind: state.kind,
    id: state.id,
    number: state.number,
    signingMode: state.signing_mode,
    unsigned:
      state.unsigned_size !== null && state.unsigned_sha256 !== null
        ? { size: state.unsigned_size, sha256: state.unsigned_sha256 }
        : null,
    signedSha256: state.signed_sha256,
  };
}

export type SignedUpload = {
  kind: TaxDocumentKind;
  id: string;
  number: string;
  /** This very file was stored before: nothing changed. */
  alreadySigned: boolean;
  /** The document's email was queued now. */
  emailQueued: boolean;
};

/** A refusal worded as the database's would be (src/lib/db-errors.ts). */
function refused(code: string, detail = '') {
  return fromDbError({ code: 'P0001', message: code, details: detail }, code);
}

/**
 * The one waiting document whose unsigned PDF this file starts with, other than `named` (the one
 * its name names, if any): for a file named after one document but holding another's (two files
 * swapped), or named with no number at all. Null when none is, or more than one.
 */
async function documentHeld(
  supabase: Client,
  bytes: Uint8Array,
  named: string | null,
): Promise<string | null> {
  const { documents } = await listDocumentsToSign(supabase, 500);
  const held = documents.filter(
    (doc) => doc.number !== named && doc.unsigned !== null && appendsTo(bytes, doc.unsigned),
  );
  return held.length === 1 ? held[0]!.number : null;
}

/**
 * Checks one signed file and stores it as the team member (the caller has checked money.record;
 * the database checks it again, and the file). The same file again is "already signed".
 */
export async function uploadSignedPdf(
  supabase: Client,
  fileName: string,
  bytes: Uint8Array,
): Promise<ActionResult<SignedUpload>> {
  if (bytes.length > SIGNED_PDF_MAX_BYTES) return refused('SIGNED_PDF_INVALID', 'too_large');
  if (!startsAsPdf(bytes)) return refused('SIGNED_PDF_INVALID', 'not_pdf');
  // The number in its name; for a name with none, the one document waiting the file holds.
  const number = numberFromFileName(fileName) ?? (await documentHeld(supabase, bytes, null));
  if (!number) return refused('SIGNED_PDF_NAME');

  const lookup = await supabase.rpc('platform_tax_document_signing', { p_number: number });
  if (lookup.error) return fromDbError(lookup.error, 'platform_tax_document_signing');
  const doc = parseSigningState(lookup.data);
  if (!doc) return refused('SIGNED_PDF_NAME', number);
  if (doc.signingMode !== 'pc_batch') return refused('SIGNING_MODE_MISMATCH', doc.signingMode);
  const done = { kind: doc.kind, id: doc.id, number: doc.number };
  if (doc.signedSha256) {
    return sha256Hex(bytes) === doc.signedSha256
      ? actionOk({ ...done, alreadySigned: true, emailQueued: false })
      : refused('TAX_DOCUMENT_ALREADY_SIGNED', doc.number);
  }
  if (!doc.unsigned) return refused('UNSIGNED_PDF_MISSING', doc.number);

  const problem = signedPdfProblem(bytes, doc.unsigned);
  if (problem === 'not_appended') {
    const other = await documentHeld(supabase, bytes, doc.number);
    if (other) return refused('SIGNED_PDF_OTHER_DOCUMENT', other);
  }
  if (problem) return refused('SIGNED_PDF_INVALID', problem);

  const { data, error } = await storeSignedPdf(supabase, doc, bytes);
  if (error) return fromDbError(error, 'store_signed_tax_document');
  return actionOk({ ...done, alreadySigned: !data.stored, emailQueued: data.emailQueued });
}
