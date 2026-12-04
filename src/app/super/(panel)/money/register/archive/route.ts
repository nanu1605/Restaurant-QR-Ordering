import {
  ARCHIVE_MAX_PDF_BYTES,
  financialYearOfDay,
  financialYearPeriod,
  monthPeriod,
  type RegisterPeriod,
} from '@/features/invoices/register';
import {
  buildRegisterArchive,
  textResponse,
  zipResponse,
} from '@/features/invoices/register-export';
import { requirePlatformPermission } from '@/lib/auth/guards';
import { createClient } from '@/lib/supabase/server';

const megabytes = (bytes: number) => Math.ceil(bytes / 1024 / 1024);

/**
 * A financial year's GST records on demand (docs/DECISIONS.md SA-112; Rule 57): ?fy=2026-27 gives
 * the CA's CSVs for the whole year and every document's stored PDF, as one ZIP,
 * menumesh-gst-archive-2026-27.zip; &month=YYYY-MM, a month of that year, the same for that month.
 * The archive is weighed before a PDF is read: one holding more than ARCHIVE_MAX_PDF_BYTES of PDFs
 * is refused (413), naming the months to download instead. For the team members who see money
 * (money.view, which the database checks again). One log line of counts, never names.
 */
export async function GET(request: Request) {
  await requirePlatformPermission('money.view');
  const params = new URL(request.url).searchParams;
  const year = financialYearPeriod(params.get('fy'));
  if (!year) return textResponse('Ask for fy=YYYY-YY, a financial year such as 2026-27.', 400);
  let period: RegisterPeriod = year;
  const month = params.get('month');
  if (month !== null) {
    const asked = monthPeriod(month);
    if (!asked || financialYearOfDay(asked.from) !== year.label) {
      return textResponse(
        `Ask for a month of ${year.label}: month=${year.from.slice(0, 7)} to month=${year.to.slice(0, 7)}.`,
        400,
      );
    }
    period = asked;
  }

  const built = await buildRegisterArchive(await createClient(), period);
  console.info(
    '[gst-archive]',
    JSON.stringify({
      period: period.label,
      documents: built.documents,
      pdfBytes: built.pdfBytes,
      ...(built.tooLarge
        ? { refused: 'too_large' }
        : { pdfs: built.pdfs, missing: built.missing.length, bytes: built.zip.length }),
    }),
  );
  if (built.tooLarge) {
    const size = `The ${period.title} archive would hold about ${megabytes(built.pdfBytes)} MB of PDFs, more than the ${megabytes(ARCHIVE_MAX_PDF_BYTES)} MB one download may hold.`;
    return textResponse(
      period.kind === 'year'
        ? `${size} Download it a month at a time: add &month=${year.from.slice(0, 7)} and so on, to &month=${year.to.slice(0, 7)}.`
        : `${size} Ask the developer for it.`,
      413,
    );
  }
  return zipResponse(built.zip, built.filename);
}

/**
 * HEAD: answered without reading anything (Next would otherwise answer it with GET). The screens
 * link here with a plain download link, never one a router prefetches.
 */
export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: 'GET' } });
}
