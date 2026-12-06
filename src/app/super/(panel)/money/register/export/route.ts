import { monthPeriod } from '@/features/invoices/register';
import {
  buildRegisterExport,
  textResponse,
  zipResponse,
} from '@/features/invoices/register-export';
import { requirePlatformPermission } from '@/lib/auth/guards';
import { createClient } from '@/lib/supabase/server';

/**
 * The CA's monthly GST export (docs/DECISIONS.md SA-112): ?month=YYYY-MM gives a ZIP of CSVs of the
 * tax invoices and credit notes issued that month by India date, for GSTR-1 (the register, Tables
 * 12, 7, 9B and 13), menumesh-gst-2026-12.zip. For the team members who see money (money.view,
 * which the database checks again). One log line of counts, never names.
 */
export async function GET(request: Request) {
  await requirePlatformPermission('money.view');
  const period = monthPeriod(new URL(request.url).searchParams.get('month'));
  if (!period) return textResponse('Ask for month=YYYY-MM, a month from 2017-07 on.', 400);
  const built = await buildRegisterExport(await createClient(), period);
  console.info(
    '[gst-export]',
    JSON.stringify({
      month: period.label,
      invoices: built.invoices,
      creditNotes: built.creditNotes,
      bytes: built.zip.length,
    }),
  );
  return zipResponse(built.zip, built.filename);
}

/**
 * HEAD: answered without reading anything (Next would otherwise answer it with GET). The screens
 * link here with a plain download link, never one a router prefetches.
 */
export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: 'GET' } });
}
