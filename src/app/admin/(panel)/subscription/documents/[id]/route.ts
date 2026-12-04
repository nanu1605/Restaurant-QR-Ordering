import { z } from 'zod';

import { getTaxDocumentPdf, pdfResponse } from '@/features/invoices/documents';
import { taxDocumentFilename } from '@/features/invoices/pdf/snapshot';
import { requireMember } from '@/lib/auth/guards';
import { createClient } from '@/lib/supabase/server';

/**
 * One of the restaurant's GST tax invoices or credit notes as a PDF, for its owner
 * (docs/DECISIONS.md SA-107): the copy the restaurant receives, once it exists (a document signed
 * on the PC waits for its batch). Nothing is drawn here. Another restaurant's document, one still
 * being signed and a made-up id all get the same 404; managers and support sessions go to their
 * own panel (the database refuses them anyway).
 */
export async function GET(
  _request: Request,
  ctx: RouteContext<'/admin/subscription/documents/[id]'>,
) {
  await requireMember(['owner']);
  const { id } = await ctx.params;
  if (!z.uuid().safeParse(id).success) return notFound();

  const pdf = await getTaxDocumentPdf(await createClient(), id, null);
  // Only the copy the restaurant receives (an owner who is also on the team could be given the
  // unsigned one being signed).
  if (!pdf?.deliverable) return notFound();
  return pdfResponse(pdf.bytes, taxDocumentFilename(pdf.number));
}

function notFound() {
  return new Response('Not found', { status: 404 });
}
