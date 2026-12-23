import { ReceiptText } from 'lucide-react';

import { BILL_LINK_STRINGS } from '@/features/ordering/bill-link-strings';
import { getLang } from '@/features/ordering/lang';

/**
 * A bill link that doesn't work: unknown, over 30 days old, or its restaurant has closed. The one
 * in src/app/t talks about QR codes.
 */
export default async function BillLinkNotFound() {
  const t = BILL_LINK_STRINGS[await getLang()].notFound;
  return (
    <main className="mx-auto flex w-full max-w-[560px] flex-1 flex-col items-center justify-center gap-4 px-6 py-16 text-center">
      <ReceiptText aria-hidden className="size-12 text-ink-muted" strokeWidth={1.5} />
      <h1 className="text-xl font-semibold text-ink">{t.title}</h1>
      <p className="max-w-sm text-base text-ink-muted">{t.body}</p>
    </main>
  );
}
