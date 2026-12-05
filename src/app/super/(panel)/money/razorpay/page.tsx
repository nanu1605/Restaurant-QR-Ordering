import { SearchCheck } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { EmptyState } from '@/components/shared/empty-state';
import { Money, withRupee } from '@/components/shared/money';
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
import { CopyButton } from '@/features/platform/components/copy-button';
import {
  FindingActions,
  FindingActionsProvider,
  RecordPaymentByIdForm,
  RecordRefundByIdForm,
} from '@/features/platform/components/razorpay-recovery';
import { Section } from '@/features/platform/components/restaurant-sections';
import {
  formatDate,
  formatDateTime,
  RAZORPAY_FINDING_KINDS,
  UNRECORDED_PAYMENT_KIND_LABELS,
  type RazorpayFindingKind,
} from '@/features/platform/platform';
import { listRazorpayFindings } from '@/features/platform/queries';
import {
  FINDING_LIST_EMPTY,
  FINDING_LIST_HELP,
  FINDING_LIST_LABELS,
  FINDINGS_PATH,
  NO_RAZORPAY,
  readFindingFilters,
  type Finding,
} from '@/features/platform/razorpay-findings';
import { AUTH_CHARGE_MAX_PAISE } from '@/features/platform/razorpay-recovery';
import { hasPlatformPermission, requirePlatformPermission } from '@/lib/auth/guards';
import { hrefWithParams } from '@/lib/date-range';
import { razorpayConfig } from '@/lib/razorpay/razorpay';

export const metadata: Metadata = {
  title: 'Razorpay check',
};

const listHref = (kind: RazorpayFindingKind, page?: number) =>
  hrefWithParams(FINDINGS_PATH, {
    kind: kind === 'unrecorded_payment' ? undefined : kind,
    page: page && page > 1 ? String(page) : undefined,
  });

/**
 * The Razorpay check (docs/DECISIONS.md SA-111; final.md issue 15, in the Money group): payments
 * and refunds Razorpay moved that MenuMesh hasn't recorded, as the nightly check and Razorpay's
 * charge counts found them, each recorded from Razorpay or dismissed with a reason; and a payment
 * or a refund recorded by its Razorpay ID, for the monthly reconciliation. Seeing it needs
 * money.view; recording and dismissing need money.record (the actions check again), and recording
 * needs the Razorpay keys.
 */
export default async function RazorpayCheckPage({
  searchParams,
}: PageProps<'/super/money/razorpay'>) {
  await requirePlatformPermission('money.view');
  const filters = readFindingFilters(await searchParams);
  const [findings, canRecord] = await Promise.all([
    listRazorpayFindings(filters),
    hasPlatformPermission('money.record'),
  ]);
  const razorpayReady = razorpayConfig() !== null;
  const { kind } = findings;
  const recordBlocked = !canRecord
    ? 'Recording needs permission to record money.'
    : !razorpayReady
      ? NO_RAZORPAY
      : null;

  return (
    <>
      <PageHeader
        title="Razorpay check"
        description="Money Razorpay took or gave back that MenuMesh hasn’t recorded: its webhooks never came. Found each night, and from Razorpay’s charge counts."
      />

      <Section title="Record by ID">
        <p className="text-sm text-ink-muted">
          For the monthly reconciliation, or a payment or refund not listed below: give its ID from
          the Razorpay Dashboard. One recorded already is refused, with nothing changed.
        </p>
        {recordBlocked && <p className="text-sm text-ink">{recordBlocked}</p>}
        <div className="grid gap-6 lg:grid-cols-2">
          <RecordPaymentByIdForm disabled={recordBlocked} />
          <RecordRefundByIdForm disabled={recordBlocked} />
        </div>
      </Section>

      <nav id="razorpay-findings" aria-label="Razorpay check" className="flex flex-wrap gap-2">
        {RAZORPAY_FINDING_KINDS.map((next) => (
          <Link
            key={next}
            href={listHref(next)}
            aria-current={kind === next ? 'page' : undefined}
            className={buttonVariants({
              variant: kind === next ? 'default' : 'outline',
              size: 'touch',
            })}
          >
            {FINDING_LIST_LABELS[next]}{' '}
            <span className="tabular-nums">({findings.counts[next]})</span>
          </Link>
        ))}
      </nav>

      <p className="text-sm text-ink-muted">{FINDING_LIST_HELP[kind]}</p>
      {canRecord && !razorpayReady && kind !== 'paid_count_gap' && (
        <p className="text-sm text-ink">{NO_RAZORPAY} Dismissing still works.</p>
      )}

      {/* Above the list, so a dialog stays open while recording drops its finding's row. */}
      <FindingActionsProvider returnFocusTo="#razorpay-findings [aria-current=page]">
        {findings.rows.length === 0 ? (
          <EmptyState
            icon={SearchCheck}
            title={FINDING_LIST_EMPTY[kind]}
            description="Nothing found here is waiting to be recorded."
          />
        ) : (
          <div className="rounded-lg border border-line bg-surface">
            <FindingsTable
              kind={kind}
              rows={findings.rows}
              canRecord={canRecord}
              razorpayReady={razorpayReady}
            />
          </div>
        )}
      </FindingActionsProvider>
      <Pager
        page={findings.page}
        pageSize={findings.pageSize}
        total={findings.total}
        hrefFor={(page) => listHref(kind, page)}
      />
    </>
  );
}

function RazorpayId({ id }: { id: string | null }) {
  if (!id) return <>—</>;
  return (
    <span className="inline-flex items-center gap-1 font-mono text-xs">
      {id}
      <CopyButton value={id} label={`Copy ${id}`} />
    </span>
  );
}

function Restaurant({ finding }: { finding: Finding }) {
  if (!finding.restaurant) return <span className="text-ink-muted">Not known</span>;
  return (
    <Link
      href={`/super/restaurants/${finding.restaurant.id}/billing#section-payments`}
      className="font-medium break-words text-brand underline-offset-4 hover:underline"
    >
      {finding.restaurant.name}
    </Link>
  );
}

const day = (value: string | null) => (value ? formatDate(value) : '—');

type Column = { head: string; right?: boolean; cell: (finding: Finding) => ReactNode };

const AMOUNT: Column = {
  head: 'Amount',
  right: true,
  cell: (finding) => (finding.amountPaise === null ? '—' : <Money paise={finding.amountPaise} />),
};
const RESTAURANT: Column = {
  head: 'Restaurant',
  cell: (finding) => <Restaurant finding={finding} />,
};
const FOUND: Column = { head: 'Found', cell: (finding) => day(finding.foundAt) };

const COLUMNS: Record<RazorpayFindingKind, Column[]> = {
  unrecorded_payment: [
    { head: 'Payment', cell: (finding) => <RazorpayId id={finding.razorpayId} /> },
    RESTAURANT,
    {
      head: 'Through',
      cell: (finding) => (
        <span className="flex flex-col">
          <span>{finding.flagKind ? UNRECORDED_PAYMENT_KIND_LABELS[finding.flagKind] : '—'}</span>
          <RazorpayId id={finding.razorpaySubscriptionId ?? finding.razorpayPaymentLinkId} />
        </span>
      ),
    },
    AMOUNT,
    { head: 'Paid', cell: (finding) => day(finding.at) },
    FOUND,
  ],
  unrecorded_refund: [
    { head: 'Refund', cell: (finding) => <RazorpayId id={finding.razorpayId} /> },
    RESTAURANT,
    { head: 'Of payment', cell: (finding) => <RazorpayId id={finding.razorpayPaymentId} /> },
    AMOUNT,
    { head: 'Refunded', cell: (finding) => day(finding.at) },
    FOUND,
  ],
  unmatched_refund: [
    { head: 'Refund', cell: (finding) => <RazorpayId id={finding.razorpayId} /> },
    { head: 'Of payment', cell: (finding) => <RazorpayId id={finding.razorpayPaymentId} /> },
    AMOUNT,
    { head: 'Refunded', cell: (finding) => day(finding.at) },
    {
      head: 'Note',
      cell: (finding) =>
        finding.amountPaise !== null && finding.amountPaise <= AUTH_CHARGE_MAX_PAISE
          ? withRupee('₹10 or less: most likely the refund of the charge that sets up autopay')
          : 'Its payment isn’t recorded yet',
    },
  ],
  paid_count_gap: [
    { head: 'Autopay', cell: (finding) => <RazorpayId id={finding.razorpayId} /> },
    RESTAURANT,
    { head: 'Razorpay counts', right: true, cell: (finding) => finding.paidCount ?? '—' },
    { head: 'Recorded', right: true, cell: (finding) => finding.recorded ?? '—' },
    { head: 'Since', cell: (finding) => (finding.at ? formatDateTime(finding.at) : '—') },
  ],
};

function FindingsTable({
  kind,
  rows,
  canRecord,
  razorpayReady,
}: {
  kind: RazorpayFindingKind;
  rows: Finding[];
  canRecord: boolean;
  razorpayReady: boolean;
}) {
  const columns = COLUMNS[kind];
  return (
    <Table label={FINDING_LIST_LABELS[kind]}>
      <TableHeader>
        <TableRow>
          {columns.map((column) => (
            <TableHead key={column.head} className={column.right ? 'text-right' : undefined}>
              {column.head}
            </TableHead>
          ))}
          <TableHead>
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((finding) => (
          <TableRow key={finding.razorpayId}>
            {columns.map((column) => (
              <TableCell
                key={column.head}
                className={
                  column.right
                    ? 'text-right align-top tabular-nums'
                    : 'max-w-72 align-top whitespace-normal'
                }
              >
                {column.cell(finding)}
              </TableCell>
            ))}
            <TableCell className="align-top">
              <FindingActions
                finding={finding}
                canRecord={canRecord}
                razorpayReady={razorpayReady}
              />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
