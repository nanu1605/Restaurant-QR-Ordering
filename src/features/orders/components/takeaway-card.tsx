'use client';

import { cn } from 'cn';
import { Clock3, ShoppingBag } from 'lucide-react';

import { useHighlighted } from '../alert-store';
import type { TakeawayOrder } from '../board';
import {
  minutesSince,
  statusCounts,
  takeawayPayment,
  takeawayState,
  takeawayTone,
} from '../board-view';
import { useStaffStrings } from '../staff-lang';
import { boardCardClass, DishCounts } from './table-card';
import { PaymentChip, TableStateBadge } from './table-state-badge';

type TakeawayCardProps = {
  order: TakeawayOrder;
  nowMs: number;
  /** It came after the board was first shown, so it slides in, once. */
  arrived: boolean;
  onOpen: (card: HTMLButtonElement) => void;
};

/**
 * One takeaway order on the board (docs/DECISIONS.md P11-22): its token, state, payment, time since
 * it was ordered and dishes by status. The bag tells its number from a table's.
 */
export function TakeawayCard({ order, nowMs, arrived, onOpen }: TakeawayCardProps) {
  const highlighted = useHighlighted(order.id);
  const t = useStaffStrings();
  const state = takeawayState(order);
  const payment = takeawayPayment(order);
  const elapsed = t.elapsed(minutesSince(order.openedAt, nowMs));

  return (
    <button
      type="button"
      onClick={(event) => onOpen(event.currentTarget)}
      aria-haspopup="dialog"
      data-takeaway={order.tokenNumber}
      data-state={state}
      className={cn(boardCardClass(takeawayTone(order), highlighted), arrived && 'card-slide-in')}
    >
      <span className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <span className="flex items-center gap-2 text-3xl leading-tight font-bold text-ink tabular-nums">
          <ShoppingBag aria-hidden className="size-6 shrink-0 text-ink-muted" />
          <span className="sr-only">{t.takeaway.heading(order.tokenNumber)}</span>
          <span aria-hidden>{order.tokenNumber}</span>
        </span>
        <TableStateBadge state={state} label={t.takeaway.state[state]} />
      </span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-base">
        <PaymentChip payment={payment} label={t.takeaway.payment[payment]} />
        <span className="inline-flex items-center gap-1 text-ink-muted tabular-nums">
          <Clock3 aria-hidden className="size-4" />
          <span className="sr-only">{t.takeaway.orderedAgo(elapsed)}</span>
          <span aria-hidden>{elapsed}</span>
        </span>
      </span>
      <DishCounts counts={statusCounts(order)} />
    </button>
  );
}
