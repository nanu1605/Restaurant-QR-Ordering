import { z } from 'zod';

import {
  drawAndStoreUnsignedPdf,
  getTaxDocumentPdf,
  getTaxDocumentSnapshot,
  PDF_VARIANTS,
  pdfResponse,
  TaxDocumentPdfMismatchError,
  type PdfVariant,
} from '@/features/invoices/documents';
import { PdfLayoutError } from '@/features/invoices/pdf/layout';
import { PdfSignatureError, PdfTextError } from '@/features/invoices/pdf/render';
import { drawnCopyIsFinal, taxDocumentFilename } from '@/features/invoices/pdf/snapshot';
import { requirePlatformPermission } from '@/lib/auth/guards';
import { createClient } from '@/lib/supabase/server';

/**
 * A GST tax invoice or credit note as a PDF, for the team members who see money
 * (docs/DECISIONS.md SA-107; money.view, which the database checks again): ?variant=unsigned or
 * signed, else the copy the restaurant receives, or the unsigned one while that is being signed.
 * A document with no PDF yet has its unsigned copy drawn from the copy it keeps and stored, once
 * (the same copy always draws the same bytes); a signed copy only comes from its signing batch.
 */
export async function GET(request: Request, ctx: RouteContext<'/super/money/documents/[id]'>) {
  await requirePlatformPermission('money.view');
  const { id } = await ctx.params;
  if (!z.uuid().safeParse(id).success) return notFound();
  const asked = new URL(request.url).searchParams.get('variant');
  if (asked !== null && !(PDF_VARIANTS as readonly string[]).includes(asked)) {
    return new Response('Ask for variant=unsigned or variant=signed', { status: 400 });
  }
  const variant = asked as PdfVariant | null;

  const supabase = await createClient();
  const stored = await getTaxDocumentPdf(supabase, id, variant);
  if (stored) {
    return pdfResponse(
      stored.bytes,
      taxDocumentFilename(stored.number, stored.deliverable ? 'deliverable' : 'unsigned'),
    );
  }
  if (variant === 'signed') return notFound();

  const doc = await getTaxDocumentSnapshot(supabase, id);
  if (!doc) return notFound();
  try {
    const bytes = await drawAndStoreUnsignedPdf(doc);
    return pdfResponse(
      bytes,
      taxDocumentFilename(
        doc.number,
        drawnCopyIsFinal(doc.signingMode) ? 'deliverable' : 'unsigned',
      ),
    );
  } catch (error) {
    if (
      error instanceof PdfTextError ||
      error instanceof PdfLayoutError ||
      error instanceof PdfSignatureError ||
      error instanceof TaxDocumentPdfMismatchError
    ) {
      // The error names the document and the field, never its text.
      console.error(`[tax-documents] ${doc.number} could not be drawn: ${error.message}`);
      return new Response('This document’s PDF could not be drawn. Ask the developer.', {
        status: 500,
      });
    }
    throw error;
  }
}

function notFound() {
  return new Response('Not found', { status: 404 });
}

/**
 * HEAD: answered without drawing or storing anything (Next would otherwise answer it with GET).
 * The screens link here with a plain download link, never one a router prefetches.
 */
export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: 'GET' } });
}
