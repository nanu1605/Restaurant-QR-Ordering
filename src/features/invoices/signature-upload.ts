import 'server-only';

import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { actionOk, fromDbError, type ActionResult } from '@/lib/action-result';
import type { Database } from '@/types/database';

import { signatureEmbeds } from './pdf/render';
import { parseSignatureImageInfo, type SignatureImageInfo } from './signature-image';
import { readSignaturePng } from './signature-png';

/**
 * The director's signature image, uploaded by the team (docs/DECISIONS.md SA-113; settings.manage):
 * the file is read by its own bytes (signature-png.ts: a whole PNG of 200 x 50 to 3,000 x 1,500
 * pixels, at most 300 KB), drawn once with pdf-lib as the documents will draw it, and only then
 * sent to the database, which checks it again, keeps it as a new version made current, and
 * audits it. Each refusal carries a code worded in src/lib/db-errors.ts, the same the database
 * raises.
 */

type Client = SupabaseClient<Database>;

export type UploadedSignature = SignatureImageInfo & {
  /** False when this very image was the current one already: nothing changed. */
  stored: boolean;
};

/** A refusal worded as the database's would be (src/lib/db-errors.ts). */
function refused(problem: string) {
  return fromDbError(
    { code: 'P0001', message: 'SIGNATURE_IMAGE_INVALID', details: problem },
    'SIGNATURE_IMAGE_INVALID',
  );
}

/**
 * Checks one PNG and stores it as the team member (the caller has checked settings.manage; the
 * database checks it again, and the file).
 */
export async function uploadSignatureImage(
  supabase: Client,
  bytes: Uint8Array,
): Promise<ActionResult<UploadedSignature>> {
  const png = readSignaturePng(bytes);
  if (!png.ok) return refused(png.problem);
  if (!(await signatureEmbeds(bytes))) return refused('unreadable');

  const { data, error } = await supabase.rpc('platform_upload_invoice_signature', {
    p_png: Buffer.from(bytes).toString('base64'),
  });
  if (error) return fromDbError(error, 'platform_upload_invoice_signature');
  const info = parseSignatureImageInfo(data);
  if (info.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
    throw new Error('The signature image stored is not the one sent');
  }
  return actionOk({ ...info, stored: z.object({ stored: z.boolean() }).parse(data).stored });
}
