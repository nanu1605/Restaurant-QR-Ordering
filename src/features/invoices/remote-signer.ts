import 'server-only';

import { createAdminClient } from '@/lib/supabase/admin';

import { getTaxDocumentPdf, storeSignedPdf } from './documents';
import { SIGNATURE_BOX } from './pdf/layout';
import type { TaxDocumentKind } from './pdf/snapshot';
import { sha256Hex, signedPdfProblem } from './signed-pdf';
import type { SignedPdfProblem } from './signing';

/**
 * Signing by a service (invoice_signing 'remote', docs/DECISIONS.md SA-108): the framework only.
 * No vendor is chosen (a cloud Class 3 document signer, its key in an HSM, needs a contract and
 * the organisation's KYC first), so no service is registered and every document issued remote
 * waits: it is never sent unsigned in its place (the copy its restaurant receives is the signed
 * one, and its email is queued only when that is stored), and private.tax_document_health()
 * counts it (remote_to_sign). A vendor's commit implements RemoteSigner, registers it here with
 * its settings, and lets Platform settings offer remote (REMOTE_SIGNER_CONFIGURED, supplier.ts).
 * Its signed file goes through the same checks as a PC upload (signedPdfProblem) and the same
 * database function (public.store_signed_tax_document, as the server), which checks it again.
 */

export type RemoteSignRequest = {
  kind: TaxDocumentKind;
  id: string;
  number: string;
  /** The unsigned PDF as stored: the service appends its signature to exactly these bytes. */
  unsigned: Uint8Array;
  /** Where the visible signature goes: page 1, PDF points from the bottom-left corner. */
  box: typeof SIGNATURE_BOX;
};

export type RemoteSignResult =
  /** The same file with a signature appended (an incremental update). */
  | { status: 'signed'; pdf: Uint8Array }
  /** The service signs later (asked again after this long). */
  | { status: 'pending'; retryAfterSeconds: number }
  /** The service refused or failed: its own code, never a name or an address. */
  | { status: 'failed'; code: string };

/** A signing service: signs one document's unsigned PDF. */
export interface RemoteSigner {
  /** The vendor, for logs and Health. */
  readonly vendor: string;
  sign(request: RemoteSignRequest, signal?: AbortSignal): Promise<RemoteSignResult>;
}

/** The signing services MenuMesh uses: none yet. */
export const REMOTE_SIGNERS: readonly RemoteSigner[] = [];

export type RemoteSignerLookup =
  { configured: true; signer: RemoteSigner } | { configured: false; reason: 'no_vendor' };

/** The signing service to use, or why there is none. */
export function remoteSigner(
  signers: readonly RemoteSigner[] = REMOTE_SIGNERS,
): RemoteSignerLookup {
  const signer = signers[0];
  return signer ? { configured: true, signer } : { configured: false, reason: 'no_vendor' };
}

export type RemoteSigning =
  /** No service: the document keeps waiting, unsigned and unsent. */
  | { status: 'not_configured' }
  /** Its unsigned PDF isn't drawn yet. */
  | { status: 'no_unsigned_pdf' }
  | { status: 'pending'; retryAfterSeconds: number }
  | { status: 'failed'; code: string }
  /** The service's file failed the checks: nothing stored. */
  | { status: 'refused'; problem: SignedPdfProblem }
  /** Stored as the copy the restaurant receives (or stored already), its email queued. */
  | { status: 'stored'; alreadySigned: boolean; emailQueued: boolean };

/**
 * Has one document issued remote signed by the service and stores the signed file, as the server.
 * Without a service it does nothing at all: the document waits.
 */
export async function signRemotely(
  doc: { kind: TaxDocumentKind; id: string; number: string },
  signers: readonly RemoteSigner[] = REMOTE_SIGNERS,
  signal?: AbortSignal,
): Promise<RemoteSigning> {
  const lookup = remoteSigner(signers);
  if (!lookup.configured) return { status: 'not_configured' };

  const admin = createAdminClient();
  const unsigned = await getTaxDocumentPdf(admin, doc.id, 'unsigned', doc.kind);
  if (!unsigned) return { status: 'no_unsigned_pdf' };
  const result = await lookup.signer.sign(
    { ...doc, unsigned: unsigned.bytes, box: SIGNATURE_BOX },
    signal,
  );
  if (result.status !== 'signed') return result;

  const problem = signedPdfProblem(result.pdf, {
    size: unsigned.bytes.length,
    sha256: sha256Hex(unsigned.bytes),
  });
  if (problem) return { status: 'refused', problem };
  const { data, error } = await storeSignedPdf(admin, doc, result.pdf);
  if (error) {
    throw new Error(`The signed PDF of ${doc.number} was not stored: ${error.message}`);
  }
  return { status: 'stored', alreadySigned: !data.stored, emailQueued: data.emailQueued };
}
