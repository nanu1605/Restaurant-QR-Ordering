import { CircleCheck } from 'lucide-react';
import type { Metadata, Viewport } from 'next';
import { notFound } from 'next/navigation';

import { accentColors } from '@/features/ordering/accent';
import { BILL_LINK_STRINGS } from '@/features/ordering/bill-link-strings';
import { CustomerBill } from '@/features/ordering/components/customer-bill';
import { RestaurantFrame } from '@/features/ordering/components/restaurant-frame';
import { getLang } from '@/features/ordering/lang';
import { getBillLink } from '@/features/ordering/queries';
import { STRINGS } from '@/features/ordering/strings';
import { lastDay } from '@/features/subscriptions/summary';
import { formatINR } from '@/lib/money';

type Params = Pick<PageProps<'/t/[qrToken]/bill'>, 'params'>;

/** The segment holds a bill's code here; the table's pages beside this one give it its name. */
const readLink = async ({ params }: Params) => getBillLink((await params).qrToken);

/** What WhatsApp previews under the link. A bill that is cancelled or gone isn't mentioned. */
export async function generateMetadata(props: Params): Promise<Metadata> {
  const link = await readLink(props);
  const robots = { index: false, follow: false };
  if (!link) {
    return { title: { absolute: BILL_LINK_STRINGS[await getLang()].notFound.title }, robots };
  }
  if (!link.bill) return { title: { absolute: link.restaurant.name }, robots };
  const { invoiceNumber, grandTotalPaise } = link.bill.bill;
  const title = `Your bill from ${link.restaurant.name}`;
  const description = `${invoiceNumber} · ${formatINR(grandTotalPaise, { fraction: 'auto' })}`;
  return { title: { absolute: title }, description, openGraph: { title, description }, robots };
}

export async function generateViewport(props: Params): Promise<Viewport> {
  const link = await readLink(props);
  return link ? { themeColor: accentColors(link.restaurant.accentColor).accent } : {};
}

/**
 * A bill opened by its own link (spec §13.1; docs/DECISIONS.md P11-20): the customer copy, for
 * whoever has the link, for 30 days. Drawn on the server, and it sets no cookie (src/proxy.ts).
 */
export default async function BillLinkPage(props: PageProps<'/t/[qrToken]/bill'>) {
  const link = await readLink(props);
  if (!link) notFound();
  const lang = await getLang();
  const t = STRINGS[lang].orders;
  const words = BILL_LINK_STRINGS[lang];

  return (
    <RestaurantFrame restaurant={link.restaurant}>
      <main className="flex flex-1 flex-col gap-4 px-4 pt-4 pb-10">
        {link.bill ? (
          <>
            <h1 className="text-xl font-semibold text-ink">{t.yourBill}</h1>
            {link.bill.bill.paymentStatus === 'paid' && (
              <p className="flex items-start gap-2 text-base text-ink">
                <CircleCheck aria-hidden className="mt-0.5 size-5 shrink-0 text-status-served" />
                {t.billPaid}
              </p>
            )}
            <div className="paper-slide-in">
              <CustomerBill {...link.bill} />
            </div>
            <p className="text-center text-sm text-ink-muted">
              {words.worksUntil(lastDay(link.validUntil, link.timezone))}
            </p>
          </>
        ) : (
          <h1 className="text-base font-medium text-ink">{words.cancelled}</h1>
        )}
      </main>
    </RestaurantFrame>
  );
}
