import { buildSigningBatch } from '@/features/invoices/signing-batch';
import { requirePlatformPermission } from '@/lib/auth/guards';
import { createClient } from '@/lib/supabase/server';

/**
 * The batch of GST tax invoices and credit notes to sign on the PC (docs/DECISIONS.md SA-108), as a
 * ZIP: the oldest documents waiting (at most SIGNING_BATCH_MAX), each its unsigned PDF named by its
 * number, and manifest.csv. Documents with no PDF yet are drawn and stored first. For the team
 * members who record money (money.record; the database checks money.view again). One log line of
 * counts and the numbers left out, never names.
 */
export async function GET() {
  await requirePlatformPermission('money.record');
  const batch = await buildSigningBatch(await createClient());
  if (!batch) {
    return new Response('Nothing is waiting to be signed.', {
      status: 404,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  }
  console.info(
    '[signing-batch]',
    JSON.stringify({
      documents: batch.documents,
      drawn: batch.drawn,
      failed: batch.failed,
      waiting: batch.waiting,
    }),
  );
  if (batch.documents === 0) {
    return new Response('None of the documents waiting could be drawn. Ask the developer.', {
      status: 500,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  }
  return new Response(new Uint8Array(batch.zip), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${batch.filename}"`,
      'Content-Length': String(batch.zip.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * HEAD: answered without drawing or storing anything (Next would otherwise answer it with GET).
 * The screens link here with a plain download link, never one a router prefetches.
 */
export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: 'GET' } });
}
