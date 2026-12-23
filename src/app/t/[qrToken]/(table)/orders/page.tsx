import { MessageCircle } from 'lucide-react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { buttonVariants } from '@/components/ui/button';
import { guestBillHref } from '@/features/billing/bill-link';
import { BILL_LINK_STRINGS } from '@/features/ordering/bill-link-strings';
import { CustomerBill } from '@/features/ordering/components/customer-bill';
import { OrdersView } from '@/features/ordering/components/orders-view';
import { readDeviceId } from '@/features/ordering/device';
import { getLang, getStrings } from '@/features/ordering/lang';
import { getCustomerSession, getCustomerTable } from '@/features/ordering/queries';
import { getPublicEnv } from '@/lib/env';

export async function generateMetadata({
  params,
}: Pick<PageProps<'/t/[qrToken]/orders'>, 'params'>): Promise<Metadata> {
  const table = await getCustomerTable((await params).qrToken);
  const t = await getStrings();
  return {
    // Its own title, so screen readers announce the move from the menu.
    title: {
      absolute: table
        ? `${t.orders.title} · ${table.restaurant.name} · ${t.table(table.tableLabel)}`
        : t.qrNotWorking,
    },
    robots: { index: false, follow: false },
  };
}

/** The table's orders and their statuses (spec §13.1 Orders page). */
export default async function OrdersPage({ params }: PageProps<'/t/[qrToken]/orders'>) {
  const { qrToken } = await params;
  const session = await getCustomerSession(qrToken, await readDeviceId());
  if (!session) notFound();
  const { view, bill } = session;
  const saveHref = bill && guestBillHref(bill.bill, getPublicEnv().NEXT_PUBLIC_APP_URL);
  const words = BILL_LINK_STRINGS[await getLang()];
  return (
    <OrdersView
      qrToken={qrToken}
      initial={view}
      bill={
        bill && (
          <>
            <CustomerBill {...bill} />
            {saveHref && (
              <a
                href={saveHref}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonVariants({ variant: 'outline', size: 'touch' })}
              >
                <MessageCircle aria-hidden /> {words.save}
              </a>
            )}
          </>
        )
      }
    />
  );
}
