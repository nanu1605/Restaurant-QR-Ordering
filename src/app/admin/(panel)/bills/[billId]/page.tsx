import { cn } from 'cn';
import { ArrowLeft, Printer } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { PageHeader } from '@/components/shared/page-header';
import { buttonVariants } from '@/components/ui/button';
import { staffBillMessage } from '@/features/billing/bill-link';
import {
  BillAuditTrail,
  BillPayments,
  BillStatusBadge,
} from '@/features/billing/components/bill-activity';
import { BillDocument } from '@/features/billing/components/bill-document';
import { BillHandOver } from '@/features/billing/components/bill-hand-over';
import { BillShares } from '@/features/billing/components/bill-shares';
import { BillWatch } from '@/features/billing/components/bill-watch';
import { RecordPaymentDialog } from '@/features/billing/components/record-payment-dialog';
import { VoidBillDialog } from '@/features/billing/components/void-bill-dialog';
import { WhatsAppBillDialog } from '@/features/billing/components/whatsapp-bill-dialog';
import { getBill } from '@/features/billing/queries';
import { billUpiQr, shareUpiQrs } from '@/features/billing/upi-qr';
import { publicImageUrl } from '@/features/menu/images';
import { formatBillDate, tableHeading } from '@/features/ordering/format';
import { requireMember } from '@/lib/auth/guards';
import { ADMIN_PANEL_ROLES } from '@/lib/auth/roles';
import { getPublicEnv } from '@/lib/env';

export const metadata: Metadata = {
  title: 'Bill',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Bill detail (spec §13.3): the bill, its status, shares, payments, history, print, WhatsApp, Handed
 * over (takeaway) and void.
 */
export default async function BillDetailPage({ params }: PageProps<'/admin/bills/[billId]'>) {
  const { support } = await requireMember(ADMIN_PANEL_ROLES);
  const { billId } = await params;
  if (!UUID.test(billId)) notFound();
  const detail = await getBill(billId);
  if (!detail) notFound();

  const { bill, print, reopen, session, split, receivedPaise } = detail;
  const env = getPublicEnv();
  const upi = await billUpiQr(bill, print, receivedPaise);
  const logoUrl = bill.restaurant.logoPath
    ? publicImageUrl(env.NEXT_PUBLIC_SUPABASE_URL, 'logos', bill.restaurant.logoPath)
    : null;
  const active = bill.status === 'active';
  const unpaid = active && bill.paymentStatus === 'unpaid';
  // A split stays on a paid bill only if it was paid by shares. Without one, a table's bill offers
  // it, on plans with split payments (docs/DECISIONS.md P11-23).
  const sharesShown = split
    ? unpaid || (active && split.shares.some((share) => share.payment))
    : unpaid &&
      !support &&
      detail.splitPayments &&
      bill.orderType === 'dine_in' &&
      bill.grandTotalPaise > 0;
  // Sending a bill copy is the restaurant's own (docs/DECISIONS.md SA-49): a link would also
  // outlast the support session.
  const share = support ? null : staffBillMessage(detail, env.NEXT_PUBLIC_APP_URL);

  return (
    <>
      <PageHeader
        title={`Bill ${bill.invoiceNumber}`}
        description={`${tableHeading(bill.tableLabel)} · ${formatBillDate(bill.generatedAt, print.timezone)}${
          bill.generatedByName ? ` · by ${bill.generatedByName}` : ''
        }`}
        actions={
          <>
            <Link
              href="/admin/billing"
              className={buttonVariants({ variant: 'outline', size: 'touch' })}
            >
              <ArrowLeft aria-hidden /> Billing
            </Link>
            <Link
              href={`/admin/bills/${bill.id}/print`}
              target="_blank"
              className={buttonVariants({ variant: 'outline', size: 'touch' })}
            >
              <Printer aria-hidden /> Print
            </Link>
            {share && <WhatsAppBillDialog {...share} />}
            {unpaid && (
              <RecordPaymentDialog
                billId={billId}
                invoiceNumber={bill.invoiceNumber}
                grandTotalPaise={bill.grandTotalPaise}
                duePaise={bill.grandTotalPaise - receivedPaise}
                splitPayments={detail.splitPayments}
              />
            )}
            {/* A support session never hands an order over (docs/DECISIONS.md SA-49). */}
            {active && !support && bill.tokenNumber !== null && !session.handedOverAt && (
              <BillHandOver
                sessionId={session.id}
                tokenNumber={bill.tokenNumber}
                paid={bill.paymentStatus === 'paid'}
              />
            )}
            {active && (
              <VoidBillDialog
                billId={billId}
                invoiceNumber={bill.invoiceNumber}
                tableLabel={bill.tableLabel}
                orderType={bill.orderType}
                reopenUntil={reopen.allowed ? reopen.until : null}
                receivedPaise={receivedPaise}
                timezone={print.timezone}
              />
            )}
          </>
        }
      />

      <div
        id="bill-status"
        tabIndex={-1}
        className="flex flex-wrap items-center gap-3 rounded-md text-base text-ink focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <BillStatusBadge
          status={bill.status}
          paymentStatus={bill.paymentStatus}
          receivedPaise={receivedPaise}
        />
        {bill.status === 'void' && (
          <span>
            Voided{bill.voidedByName && ` by ${bill.voidedByName}`}
            {bill.voidedAt && ` · ${formatBillDate(bill.voidedAt, print.timezone)}`}
            {bill.voidReason && ` · ${bill.voidReason}`}
          </span>
        )}
        <span className="text-sm text-ink-muted">
          Printed {bill.printCount} {bill.printCount === 1 ? 'time' : 'times'}
        </span>
      </div>

      <BillWatch billId={billId} updatedAt={detail.updatedAt} />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_22rem] lg:grid-rows-[auto_1fr]">
        {/* Above the preview on a small screen, first in the right column on a large one. */}
        {sharesShown && (
          <div className="lg:col-start-2 lg:row-start-1">
            <BillShares
              billId={billId}
              invoiceNumber={bill.invoiceNumber}
              grandTotalPaise={bill.grandTotalPaise}
              receivedPaise={receivedPaise}
              paid={!unpaid}
              split={split}
              qrs={await shareUpiQrs(bill, print, split)}
              payeeName={print.upi?.payeeName ?? null}
              timezone={print.timezone}
              readOnly={Boolean(support)}
            />
          </div>
        )}
        <section
          aria-label="Bill preview"
          className="overflow-x-auto rounded-lg bg-muted p-4 lg:col-start-1 lg:row-span-2 lg:row-start-1"
        >
          <BillDocument
            bill={bill}
            print={print}
            copy="office"
            logoUrl={logoUrl}
            upi={upi}
            className="mx-auto w-full max-w-sm rounded-md p-4 text-sm shadow-sm"
          />
        </section>
        <div
          className={cn(
            'flex flex-col gap-4 lg:col-start-2',
            sharesShown ? 'lg:row-start-2' : 'lg:row-span-2 lg:row-start-1',
          )}
        >
          <BillPayments detail={detail} />
          <BillAuditTrail detail={detail} />
        </div>
      </div>
    </>
  );
}
