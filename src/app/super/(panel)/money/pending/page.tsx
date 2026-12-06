import { FileClock } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { EmptyState } from '@/components/shared/empty-state';
import { Money } from '@/components/shared/money';
import { PageHeader } from '@/components/shared/page-header';
import { Pager } from '@/components/shared/pager';
import { buttonVariants } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  paymentHow,
  PENDING_LIST_HELP,
  PENDING_LIST_LABELS,
  PENDING_LISTS,
  PENDING_PATH,
  pendingReason,
  readPendingFilters,
  refundHow,
  type PendingList,
  type PendingRow,
} from '@/features/invoices/pending-documents';
import { listPendingTaxDocuments } from '@/features/invoices/queries';
import { formatDate, formatDateTime } from '@/features/platform/platform';
import { requirePlatformPermission } from '@/lib/auth/guards';
import { hrefWithParams } from '@/lib/date-range';

export const metadata: Metadata = {
  title: 'Pending and held',
};

const listHref = (list: PendingList, page?: number) =>
  hrefWithParams(PENDING_PATH, {
    list: list === 'invoices' ? undefined : list,
    page: page && page > 1 ? String(page) : undefined,
  });

/**
 * Pending and held (docs/DECISIONS.md SA-101, SA-110; in the Money group): what is owed a tax
 * document and hasn't one. Invoices whose issuing failed and credit notes waiting for theirs, each
 * tried again by the tax documents job with its next try; credit notes held on purpose for the CA;
 * and what nothing will try again, for the developer. Read-only, for the team members who see
 * money (money.view).
 */
export default async function PendingPage({ searchParams }: PageProps<'/super/money/pending'>) {
  await requirePlatformPermission('money.view');
  const filters = readPendingFilters(await searchParams);
  const pending = await listPendingTaxDocuments(filters);
  const { list } = pending;

  return (
    <>
      <PageHeader
        title="Pending and held"
        description="Tax invoices and credit notes not issued yet, and those held for the CA. Read-only: invoices and credit notes waiting are tried again by the tax documents job; held credit notes are for the CA; anything nothing tries again is for the developer."
      />

      <nav aria-label="Pending and held" className="flex flex-wrap gap-2">
        {PENDING_LISTS.map((next) => (
          <Link
            key={next}
            href={listHref(next)}
            aria-current={list === next ? 'page' : undefined}
            className={buttonVariants({
              variant: list === next ? 'default' : 'outline',
              size: 'touch',
            })}
          >
            {PENDING_LIST_LABELS[next]}{' '}
            <span className="tabular-nums">({pending.counts[next]})</span>
          </Link>
        ))}
      </nav>

      <p className="text-sm text-ink-muted">{PENDING_LIST_HELP[list]}</p>

      {pending.rows.length === 0 ? (
        <EmptyState icon={FileClock} title={`No ${PENDING_LIST_LABELS[list].toLowerCase()}`} />
      ) : (
        <div className="rounded-lg border border-line bg-surface">
          <PendingTable list={list} rows={pending.rows} />
        </div>
      )}
      <Pager
        page={pending.page}
        pageSize={pending.pageSize}
        total={pending.total}
        hrefFor={(page) => listHref(list, page)}
      />
    </>
  );
}

function RestaurantLink({ row }: { row: PendingRow }) {
  return (
    <Link
      href={`/super/restaurants/${row.restaurant.id}/billing#section-payments`}
      className="font-medium break-words text-brand underline-offset-4 hover:underline"
    >
      {row.restaurant.name}
    </Link>
  );
}

function Payment({ row }: { row: PendingRow }) {
  return (
    <span className="flex flex-col">
      <Money paise={row.payment.amountPaise} className="font-medium" />
      <span className="text-xs text-ink-muted">
        {paymentHow(row.payment)}, paid {formatDate(row.payment.paidAt)}
      </span>
    </span>
  );
}

function Refund({ row }: { row: PendingRow }) {
  if (!row.refund) return <>—</>;
  return (
    <span className="flex flex-col">
      <Money paise={row.refund.amountPaise} className="font-medium" />
      <span className="text-xs text-ink-muted">
        {refundHow(row.refund)}, refunded {formatDate(row.refund.refundedAt)}
      </span>
    </span>
  );
}

function NextTry({ row }: { row: PendingRow }) {
  if (row.hold) return <>Never: held for the CA</>;
  if (!row.nextAttemptAt) return <>Not queued</>;
  return <>{formatDateTime(row.nextAttemptAt)}</>;
}

type Column = { head: string; right?: boolean; cell: (row: PendingRow) => ReactNode };

const RESTAURANT: Column = { head: 'Restaurant', cell: (row) => <RestaurantLink row={row} /> };
const WHY: Column = { head: 'Why', cell: (row) => pendingReason(row) };
const TRIES: Column = { head: 'Tries', right: true, cell: (row) => row.attempts ?? '—' };
const SINCE: Column = { head: 'Waiting since', cell: (row) => formatDateTime(row.since) };
const NEXT: Column = { head: 'Next try', cell: (row) => <NextTry row={row} /> };
const REFUND: Column = { head: 'Refund', cell: (row) => <Refund row={row} /> };
const INVOICE: Column = {
  head: 'Against invoice',
  cell: (row) =>
    row.invoiceNumber ??
    (row.hold === 'no_tax_invoice' ? 'None: invoiced by hand (MMH)' : 'None issued yet'),
};

const COLUMNS: Record<PendingList, Column[]> = {
  invoices: [
    RESTAURANT,
    { head: 'Payment', cell: (row) => <Payment row={row} /> },
    WHY,
    TRIES,
    SINCE,
    NEXT,
  ],
  credit_notes: [RESTAURANT, REFUND, INVOICE, WHY, TRIES, SINCE, NEXT],
  held: [RESTAURANT, REFUND, INVOICE, { ...WHY, head: 'Why it is held' }, SINCE],
  refunds: [RESTAURANT, REFUND, INVOICE, WHY, { ...SINCE, head: 'Recorded' }],
};

function PendingTable({ list, rows }: { list: PendingList; rows: PendingRow[] }) {
  const columns = COLUMNS[list];
  return (
    <Table label={PENDING_LIST_LABELS[list]}>
      <TableHeader>
        <TableRow>
          {columns.map((column) => (
            <TableHead key={column.head} className={column.right ? 'text-right' : undefined}>
              {column.head}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={`${row.paymentId}:${row.refundId ?? ''}:${row.pendingId ?? ''}`}>
            {columns.map((column) => (
              <TableCell
                key={column.head}
                className={
                  column.right
                    ? 'text-right align-top tabular-nums'
                    : 'max-w-80 align-top whitespace-normal'
                }
              >
                {column.cell(row)}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
