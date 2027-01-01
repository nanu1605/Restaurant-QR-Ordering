import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';

import { PrintableBillPage } from '@/features/billing/components/printable-bill';
import { getBill } from '@/features/billing/queries';
import { requireMember } from '@/lib/auth/guards';
import { ADMIN_PANEL_ROLES } from '@/lib/auth/roles';

export const metadata: Metadata = {
  title: 'Print bill',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Bill print page (spec §15): opens the print dialog on load. With `?shares=1` the bill's shares
 * are printed on it, each with its own QR; "Print shares" on the bill page opens that after it has
 * closed the split for guests, so a split still open to them goes back there (docs/DECISIONS.md
 * P11-23).
 */
export default async function PrintBillPage({
  params,
  searchParams,
}: PageProps<'/admin/bills/[billId]/print'>) {
  // Printing a bill copy is the restaurant's own (docs/DECISIONS.md SA-49).
  if ((await requireMember(ADMIN_PANEL_ROLES)).support) redirect('/admin');
  const { billId } = await params;
  if (!UUID.test(billId)) notFound();
  const detail = await getBill(billId);
  if (!detail) notFound();
  const { copy, shares } = await searchParams;
  const { bill, print, split, receivedPaise } = detail;
  const billHref = `/admin/bills/${billId}`;

  if (shares === '1') {
    const printable =
      split?.closedAt && bill.status === 'active' && bill.paymentStatus === 'unpaid';
    if (!printable) redirect(billHref);
    return (
      <PrintableBillPage
        bill={bill}
        print={print}
        copy="customer"
        split={split}
        backHref={billHref}
        backLabel="Back to bill"
      />
    );
  }

  return (
    <PrintableBillPage
      bill={bill}
      print={print}
      copy={copy === 'office' ? 'office' : 'customer'}
      receivedPaise={receivedPaise}
      backHref={billHref}
      backLabel="Back to bill"
      selfHref={`${billHref}/print`}
    />
  );
}
