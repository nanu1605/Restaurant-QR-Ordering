import { getSignatureImagePng } from '@/features/invoices/queries';
import { requirePlatformPermission } from '@/lib/auth/guards';

/**
 * The director's signature image documents are drawn with now (docs/DECISIONS.md SA-113), as
 * uploaded, for its preview in Platform settings, Invoices: for the team members who change the
 * settings (settings.manage, which the database checks again). Never cached, never sniffed: it is
 * served as a PNG and only as one. 404 while none is uploaded.
 */
export async function GET() {
  await requirePlatformPermission('settings.manage');
  const png = await getSignatureImagePng();
  if (!png) {
    return new Response('No signature image is uploaded.', {
      status: 404,
      headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  return new Response(new Uint8Array(png), {
    headers: {
      'Content-Type': 'image/png',
      'Content-Length': String(png.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
