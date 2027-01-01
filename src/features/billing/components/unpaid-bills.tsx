'use client';

import { BadgeIndianRupee } from 'lucide-react';
import Link from 'next/link';

import { Money } from '@/components/shared/money';
import { buttonVariants } from '@/components/ui/button';
import { listNames, tableHeading } from '@/features/ordering/format';

import type { UnpaidBill } from '../bill';

type UnpaidBillsProps = {
  bills: UnpaidBill[];
  /** How many there are today, when the list stops short of them. */
  total: number;
};

/** "Share 2 says paid", "Shares 2 and 3 say paid". */
function claims(numbers: number[]): string {
  return numbers.length === 1
    ? `Share ${numbers[0]} says paid`
    : `Shares ${listNames(numbers.map(String))} say paid`;
}

/**
 * Today's bills that still have money to come (spec §13.3 Billing; docs/DECISIONS.md P11-23), those
 * with a guest who says they paid first. Staff open the bill to check and receive it.
 */
export function UnpaidBills({ bills, total }: UnpaidBillsProps) {
  if (bills.length === 0) return null;
  return (
    <section aria-labelledby="waiting-for-payment" className="flex flex-col gap-2">
      <h2 id="waiting-for-payment" className="text-lg font-semibold text-ink">
        Waiting for payment
      </h2>
      <ul aria-labelledby="waiting-for-payment" className="flex flex-col gap-2">
        {bills.map((bill) => (
          <li
            key={bill.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface p-3"
          >
            <div className="flex min-w-0 flex-col gap-1">
              <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="text-lg font-bold text-ink">{tableHeading(bill.tableLabel)}</span>
                <span className="text-sm text-ink-muted">{bill.invoiceNumber}</span>
              </span>
              <span className="flex flex-wrap items-center gap-2 text-sm text-ink">
                <span>
                  <Money
                    paise={bill.grandTotalPaise - bill.receivedPaise}
                    className="font-semibold"
                  />{' '}
                  {bill.receivedPaise > 0 ? (
                    <>
                      due of <Money paise={bill.grandTotalPaise} />
                    </>
                  ) : (
                    'due'
                  )}
                </span>
                {bill.shares > 0 && (
                  <>
                    <span aria-hidden>·</span>
                    <span className="tabular-nums">
                      {bill.sharesReceived} of {bill.shares}{' '}
                      {bill.shares === 1 ? 'share' : 'shares'} received
                    </span>
                  </>
                )}
                {bill.claimed.length > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-attention/10 px-2 font-medium text-attention">
                    <BadgeIndianRupee aria-hidden className="size-4" />
                    {claims(bill.claimed)}
                  </span>
                )}
              </span>
            </div>
            <Link
              href={`/admin/bills/${bill.id}`}
              className={buttonVariants({ variant: 'outline', size: 'touch' })}
            >
              Open bill<span className="sr-only"> {bill.invoiceNumber}</span>
            </Link>
          </li>
        ))}
      </ul>
      {total > bills.length && (
        <Link
          href="/admin/total-orders?payment=unpaid&void=hide"
          className={buttonVariants({
            variant: 'outline',
            size: 'touch',
            className: 'self-start',
          })}
        >
          All {total} in Total orders
        </Link>
      )}
    </section>
  );
}
