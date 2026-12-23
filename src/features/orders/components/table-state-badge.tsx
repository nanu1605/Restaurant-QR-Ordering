import { cn } from 'cn';
import {
  BellRing,
  Circle,
  CircleCheck,
  CircleDashed,
  Hand,
  Timer,
  type LucideIcon,
} from 'lucide-react';

import {
  TABLE_STATE_LABELS,
  TAKEAWAY_STATE_LABELS,
  type TableState,
  type TakeawayPayment,
  type TakeawayState,
} from '../board-view';

type CardState = TableState | TakeawayState;

const STATE_LABELS: Record<CardState, string> = { ...TAKEAWAY_STATE_LABELS, ...TABLE_STATE_LABELS };

const STATE_STYLES: Record<CardState, { icon: LucideIcon; className: string }> = {
  // The one pulsing element on the board (spec §16.2 Motion).
  needs_approval: {
    icon: Hand,
    className:
      'bg-attention text-attention-foreground border-transparent motion-safe:animate-pulse',
  },
  in_progress: { icon: Timer, className: 'bg-surface text-ink border-line' },
  // Takeaway only: every dish is ready to hand over.
  ready: {
    icon: BellRing,
    className: 'bg-status-ready-fill text-status-ready-foreground border-transparent',
  },
  all_served: {
    icon: CircleCheck,
    className: 'bg-status-served-fill text-status-served-foreground border-transparent',
  },
  idle: { icon: CircleDashed, className: 'bg-surface text-ink-muted border-line' },
  free: { icon: Circle, className: 'bg-paper text-ink-muted border-line' },
};

/**
 * Table or takeaway state as icon + label; colour is never the only signal
 * (spec §10.4). English unless the worker panel passes its own label.
 */
export function TableStateBadge({
  state,
  label = STATE_LABELS[state],
  className,
}: {
  state: CardState;
  label?: string;
  className?: string;
}) {
  const { icon: Icon, className: stateClassName } = STATE_STYLES[state];
  return (
    <span
      data-state={state}
      className={cn(
        // Staff board labels are at least 16 px (spec §16.2).
        'inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-base font-semibold whitespace-nowrap',
        stateClassName,
        className,
      )}
    >
      <Icon aria-hidden className="size-4 shrink-0" strokeWidth={2.25} />
      {label}
    </span>
  );
}

const PAYMENT_STYLES: Record<TakeawayPayment, string> = {
  none: 'border-line text-ink-muted',
  unpaid: 'border-attention text-attention',
  paid: 'border-transparent bg-status-served-fill text-status-served-foreground',
};

/** Where a takeaway order's money stands (docs/DECISIONS.md P11-22): a pill, unlike its state. */
export function PaymentChip({ payment, label }: { payment: TakeawayPayment; label: string }) {
  return (
    <span
      data-payment={payment}
      className={cn(
        'inline-flex h-8 items-center rounded-full border px-3 text-base font-semibold whitespace-nowrap',
        PAYMENT_STYLES[payment],
      )}
    >
      {label}
    </span>
  );
}
