import { cn } from 'cn';

import { Money } from '@/components/shared/money';
import { formatBillDate, formatClockTime } from '@/features/ordering/format';

import { type AuditEntry, type BillDetail, type OrderType, PAYMENT_MODE_LABELS } from '../bill';
import { rupees, shareName } from '../split';

const STATUS_STYLES = {
  unpaid: 'border-attention text-attention',
  part_paid: 'border-status-preparing bg-status-preparing-fill text-status-preparing-foreground',
  paid: 'border-status-served bg-status-served text-status-served-foreground',
  void: 'border-status-void bg-status-void-fill text-status-void-foreground',
} as const;

const STATUS_LABELS = {
  unpaid: 'Unpaid',
  part_paid: 'Part paid',
  paid: 'Paid',
  void: 'Void',
} as const;

/**
 * Unpaid / Part paid / Paid / Void, as text and colour (spec §16 colour is never the only signal).
 * Part paid is an unpaid bill with something received (docs/DECISIONS.md P11-23).
 */
export function BillStatusBadge({
  status,
  paymentStatus,
  receivedPaise = 0,
  className,
}: {
  status: BillDetail['bill']['status'];
  paymentStatus: BillDetail['bill']['paymentStatus'];
  receivedPaise?: number;
  className?: string;
}) {
  const partPaid = paymentStatus === 'unpaid' && receivedPaise > 0;
  const key = status === 'void' ? 'void' : partPaid ? 'part_paid' : paymentStatus;
  return (
    <span
      className={cn(
        'inline-flex h-8 items-center rounded-full border-2 px-3 text-base font-semibold',
        STATUS_STYLES[key],
        className,
      )}
    >
      {STATUS_LABELS[key]}
    </span>
  );
}

/** Payments on the bill, newest last; void ones struck through. */
export function BillPayments({ detail }: { detail: BillDetail }) {
  const { bill, payments, print, audit } = detail;
  // Every payment of a void bill is void. One undone before that isn't money to give back.
  const undone = new Set(
    audit
      .filter((entry) => entry.action === 'payment.undone')
      .map((entry) => entry.before?.payment_id),
  );
  return (
    <section
      aria-labelledby="bill-payments"
      className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-3"
    >
      <h2 id="bill-payments" className="text-base font-semibold text-ink">
        Payments
      </h2>
      {payments.length === 0 ? (
        <p className="text-sm text-ink-muted">
          {bill.status === 'void' ? 'No payment was recorded.' : 'Not paid yet.'}
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {payments.map((payment) => (
            <li
              key={payment.id}
              className={cn(
                'flex flex-wrap items-baseline justify-between gap-2 py-2 text-base text-ink',
                payment.isVoid && 'text-ink-muted line-through',
              )}
            >
              <span className="flex flex-col">
                <span className="font-medium">
                  {PAYMENT_MODE_LABELS[payment.mode]}
                  {payment.shareNumber !== null && ` · ${shareName(payment.shareNumber)}`}
                  {payment.reference && ` · ${payment.reference}`}
                </span>
                <span className="text-sm text-ink-muted">
                  {formatClockTime(payment.createdAt, print.timezone)}
                  {payment.recordedByName && ` by ${payment.recordedByName}`}
                  {payment.isVoid &&
                    (bill.status !== 'void' || undone.has(payment.id) ? ' · undone' : ' · voided')}
                </span>
              </span>
              <Money paise={payment.amountPaise} className="font-semibold" />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const ACTION_LABELS: Record<string, string> = {
  'bill.generated': 'Bill generated',
  'discount.applied': 'Discount applied',
  'payment.recorded': 'Payment recorded',
  'payment.undone': 'Payment undone',
  'bill.dishes_moved': 'Dishes moved between shares',
  'bill.voided': 'Bill voided',
  'session.reopened': 'Table reopened',
  'session.closed_unbilled': 'Closed without bill',
  'session.handed_over': 'Handed over',
  'waiter.assigned': 'Waiter assigned',
  'waiter.reassigned': 'Waiter reassigned',
  'waiter.unassigned': 'Waiter unassigned',
};

/** How a split changed, in words; null for anything else (docs/DECISIONS.md P11-23). */
function describeSplit({ action, before, after }: AuditEntry): string | null {
  const number = (value: unknown) => (typeof value === 'number' ? value : null);
  if (action === 'bill.split') {
    if (after?.mode === 'none') return 'Split stopped';
    if (after?.mode === 'dishes') return 'Split by dishes';
    const rest = number(after?.rest_paise);
    const what = rest === null ? 'Split' : `The rest, ${rupees(rest)}, split`;
    return `${what} equally between ${number(after?.people) ?? 'the guests'}`;
  }
  const share = number(after?.share_number) ?? number(before?.share_number);
  if (share === null) return null;
  if (action === 'bill.share_claimed') {
    return `${shareName(share)}: guest says ${rupees(number(after?.amount_paise) ?? 0)} is paid`;
  }
  if (action === 'bill.share_moved') return `${shareName(share)} moved to the others`;
  return ACTION_LABELS[action] ? `${ACTION_LABELS[action]}: ${shareName(share)}` : null;
}

function describe(entry: AuditEntry, orderType: OrderType): string {
  if (entry.action === 'session.reopened' && orderType === 'takeaway') return 'Order reopened';
  const split = describeSplit(entry);
  if (split) return split;
  const label =
    ACTION_LABELS[entry.action] ??
    entry.action.replace(/[._]/g, ' ').replace(/^\w/, (letter) => letter.toUpperCase());
  const waiter = entry.after?.waiter_name;
  return typeof waiter === 'string' && entry.action.startsWith('waiter.')
    ? `${label}: ${waiter}`
    : label;
}

/** Who did what to this bill and its table or takeaway order (docs/DECISIONS.md P5-15). */
export function BillAuditTrail({ detail }: { detail: BillDetail }) {
  const timezone = detail.print.timezone;
  return (
    <section
      aria-labelledby="bill-audit"
      className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-3"
    >
      <h2 id="bill-audit" className="text-base font-semibold text-ink">
        History
      </h2>
      {detail.audit.length === 0 ? (
        <p className="text-sm text-ink-muted">Nothing recorded yet.</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {detail.audit.map((entry) => (
            <li key={entry.id} className="flex flex-col text-sm text-ink">
              <span className="font-medium">{describe(entry, detail.bill.orderType)}</span>
              <span className="text-ink-muted">
                {formatBillDate(entry.createdAt, timezone)} · {entry.actorLabel}
                {entry.reason && ` · ${entry.reason}`}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
