'use client';

import { cn } from 'cn';
import { Trash2, Undo2 } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { toast } from 'sonner';

import { FoodTypeMark } from '@/components/shared/food-type-mark';
import { StatusChip } from '@/components/shared/status-chip';
import { Button } from '@/components/ui/button';
import { useOffline } from '@/features/live/live-provider';
import { randomUuid } from '@/features/ordering/cart';
import { dishName, formatClockTime } from '@/features/ordering/format';
import { ORDER_ITEM_STATUS_LABELS, isVoidStatus } from '@/lib/order-status';

import { removeOrder, revertItemStatus } from '../actions';
import type { Board, BoardItem, BoardRound } from '../board';
import { type ActiveStatus, activeItems, isActiveStatus, nextStatus } from '../board-view';
import { withItemStatus } from '../optimistic';
import type { ForwardStatus } from '../schemas';
import { useStaffStrings } from '../staff-lang';
import type { StaffStrings } from '../strings';
import { useBoardAction, useStatusChange } from '../use-board';
import type { BoardMode } from './live-board';
import { ReasonDialog } from './reason-dialog';

/** The rounds and dishes in a table's drawer and a takeaway order's. */

const PREVIOUS: Partial<Record<ActiveStatus, ActiveStatus>> = {
  preparing: 'placed',
  ready: 'preparing',
  served: 'ready',
};

/** "Round 2 · 7:42 pm · Added by staff", with the round's own label beside it. */
export function RoundHeading({
  round,
  timezone,
  label,
}: {
  round: BoardRound;
  timezone: string;
  label?: string;
}) {
  const t = useStaffStrings();
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="text-base font-semibold text-ink">
        {t.drawer.round(round.roundNumber)}{' '}
        <span className="font-normal text-ink-muted">
          · <span lang="en">{formatClockTime(round.createdAt, timezone)}</span> ·{' '}
          {round.placedVia === 'staff' ? t.drawer.addedByStaff : t.drawer.customer}
        </span>
      </h3>
      {label && <span className="text-sm font-semibold text-attention">{label}</span>}
    </div>
  );
}

function roundLabel(round: BoardRound, t: StaffStrings): string | undefined {
  if (round.status === 'rejected') return t.drawer.roundRejected;
  if (round.status === 'removed') return t.drawer.roundDeleted;
  if (round.status === 'pending_approval') return t.drawer.roundCancelled;
  return undefined;
}

/** What the dish and round buttons may do; everything, for a table's open session. */
type RowRules = {
  /** Off for takeaway: handing the order over serves its dishes (docs/DECISIONS.md P11-22). */
  canServe?: boolean;
  /** Off once a takeaway order is billed: dishes still move, but none can be removed. */
  editable?: boolean;
};

type RoundSectionProps = RowRules & {
  round: BoardRound;
  board: Board;
  mode: BoardMode;
  onRemoveItem: (item: BoardItem) => void;
  onDelete: () => void;
};

/** One round with its dishes, each with its next step, Revert and Remove (spec §13.2). */
export function RoundSection({
  round,
  board,
  mode,
  canServe = true,
  editable = true,
  onRemoveItem,
  onDelete,
}: RoundSectionProps) {
  const serveRound = useStatusChange();
  const offline = useOffline();
  const t = useStaffStrings();
  const isManager = board.role === 'owner' || board.role === 'manager';
  const accepted = round.status === 'accepted';
  const onTheWay = activeItems(round).filter((item) => item.status !== 'served');
  const label = roundLabel(round, t);
  const canServeAll = canServe && accepted && onTheWay.length > 1;
  // Waiting rounds are deleted from the waiting section above; a pending round
  // shown here was cancelled by the customer and has nothing left to delete.
  const canDelete = editable && mode === 'admin' && isManager && accepted;

  return (
    <section
      aria-label={t.drawer.round(round.roundNumber)}
      className={cn(
        'flex flex-col gap-2 rounded-lg border border-line bg-surface p-3',
        !accepted && 'bg-paper',
      )}
    >
      <RoundHeading round={round} timezone={board.timezone} label={label} />
      {round.customerNote && (
        <p className="text-sm text-ink">{t.drawer.note(round.customerNote)}</p>
      )}
      {round.status === 'rejected' && round.rejectReason && (
        <p className="text-sm text-status-void">
          {t.drawer.rejectedReason(t.reason.text(round.rejectReason))}
        </p>
      )}
      {round.status === 'removed' && round.removedReason && (
        <p className="text-sm text-status-void">
          {t.drawer.deletedBy(round.removedByName, t.reason.text(round.removedReason))}
        </p>
      )}

      <ul className="flex flex-col">
        {round.items.map((item) => (
          <ItemRow
            key={item.id}
            item={item}
            actionable={accepted}
            board={board}
            mode={mode}
            canServe={canServe}
            editable={editable}
            onRemove={() => onRemoveItem(item)}
          />
        ))}
      </ul>

      {(canServeAll || canDelete) && (
        <div className="flex flex-wrap gap-2 border-t border-line pt-2">
          {canServeAll && (
            <Button
              size="touch"
              variant="outline"
              onClick={() => serveRound.mutate({ key: randomUuid(), orderId: round.id })}
            >
              {t.drawer.markAllServed}
              <span className="sr-only">{t.drawer.inRound(round.roundNumber)}</span>
            </Button>
          )}
          {canDelete && (
            <Button
              size="touch"
              variant="ghost"
              className="text-status-void"
              disabled={offline}
              onClick={onDelete}
            >
              <Trash2 aria-hidden />
              Delete order<span className="sr-only"> round {round.roundNumber}</span>
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

/** A dish with its option, add-ons, note and, once removed, by whom and why. */
export function ItemName({ item }: { item: BoardItem }) {
  const voided = isVoidStatus(item.status);
  const t = useStaffStrings();
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <p
        className={cn(
          'flex items-center gap-2 text-base font-medium text-ink',
          voided && 'text-ink-muted line-through',
        )}
      >
        <FoodTypeMark type={item.foodType} size="sm" label={t.foodType[item.foodType]} />
        <span className="tabular-nums">{item.quantity} ×</span>
        <span className="min-w-0 break-words">
          {item.name}
          {item.variant && <span className="text-ink-muted"> ({item.variant})</span>}
        </span>
      </p>
      {item.addons.length > 0 && (
        <p className={cn('pl-6 text-sm text-ink', voided && 'text-ink-muted line-through')}>
          + {item.addons.join(', ')}
        </p>
      )}
      {item.note && <p className="text-sm text-ink-muted">{t.drawer.note(item.note)}</p>}
      {item.status === 'removed' && (
        <p className="text-sm text-status-void">
          {t.drawer.removedBy(
            item.removedByName,
            item.removedReason && t.reason.text(item.removedReason),
          )}
        </p>
      )}
    </div>
  );
}

type ItemRowProps = Required<RowRules> & {
  item: BoardItem;
  actionable: boolean;
  board: Board;
  mode: BoardMode;
  onRemove: () => void;
};

function ItemRow({ item, actionable, board, mode, canServe, editable, onRemove }: ItemRowProps) {
  const advance = useStatusChange();
  const offline = useOffline();
  const t = useStaffStrings();
  const revert = useBoardAction({
    action: ({ from }: { from: ForwardStatus; to: ActiveStatus }) =>
      revertItemStatus(item.id, from),
    // Moves at once, so a second tap reverts from the new status, not twice.
    optimistic: (current, { to }) => withItemStatus(current, [item.id], to),
    successMessage: () => `${item.name} moved back`,
  });

  const isManager = board.role === 'owner' || board.role === 'manager';
  const active = actionable && isActiveStatus(item.status);
  const status = active ? (item.status as ActiveStatus) : null;
  const following = status ? nextStatus(status) : null;
  const next = following === 'served' && !canServe ? null : following;
  const previous = status ? PREVIOUS[status] : undefined;
  const canRemove =
    item.status !== 'served' || isManager || board.settings.staffCanRemoveServedItems;
  const name = dishName(item);

  // A takeaway dish has no next step once it is ready, so its row takes the focus from the button.
  const row = useRef<HTMLLIElement>(null);
  const lastStep = useRef(false);
  useLayoutEffect(() => {
    if (next || !lastStep.current) return;
    lastStep.current = false;
    row.current?.focus();
  }, [next]);

  return (
    <li
      ref={row}
      tabIndex={canServe ? undefined : -1}
      className="flex flex-col gap-2 border-t border-line py-2 first:border-t-0 focus-visible:outline-none"
    >
      <div className="flex items-start justify-between gap-2">
        <ItemName item={item} />
        <StatusChip status={item.status} label={t.status[item.status]} className="mt-0.5" />
      </div>

      {active && (
        <div className="flex flex-wrap gap-2 empty:hidden">
          {next && (
            <Button
              size="touch"
              onClick={() => {
                lastStep.current = !canServe && next === 'ready';
                advance.mutate({ key: randomUuid(), ids: [item.id], status: next });
              }}
            >
              {t.drawer.next[next]}
              <span className="sr-only"> {name}</span>
            </Button>
          )}
          {canServe && next && next !== 'served' && (
            <Button
              size="touch"
              variant="outline"
              onClick={() =>
                advance.mutate({ key: randomUuid(), ids: [item.id], status: 'served' })
              }
            >
              {t.drawer.next.served}
              <span className="sr-only"> {name}</span>
            </Button>
          )}
          {mode === 'admin' && isManager && status && status !== 'placed' && previous && (
            <Button
              size="touch"
              variant="ghost"
              disabled={offline}
              onClick={() => revert.mutate({ from: status, to: previous })}
            >
              <Undo2 aria-hidden />
              Revert
              <span className="sr-only">
                {' '}
                {name} to {ORDER_ITEM_STATUS_LABELS[previous]}
              </span>
            </Button>
          )}
          {editable &&
            (canRemove ? (
              <Button
                size="touch"
                variant="ghost"
                className="text-status-void"
                disabled={offline}
                onClick={onRemove}
              >
                <Trash2 aria-hidden />
                {t.drawer.remove}
                <span className="sr-only"> {name}</span>
              </Button>
            ) : (
              <Button size="touch" variant="ghost" disabled>
                {t.drawer.askManager}
                <span className="sr-only"> {name}</span>
              </Button>
            ))}
        </div>
      )}
    </li>
  );
}

/** "Delete order" (spec §10.8): a whole round with a reason, for managers in the admin panel. */
export function DeleteRoundDialog({
  round,
  onClose,
}: {
  round: BoardRound | null;
  onClose: () => void;
}) {
  const remove = useBoardAction({
    action: ({ orderId, reason }: { orderId: string; reason: string }) =>
      removeOrder(orderId, reason),
  });
  return (
    <ReasonDialog
      open={round !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Delete round ${round?.roundNumber ?? ''}`}
      description="All its dishes are removed, served ones too. They stay visible, struck through with your reason."
      confirmLabel="Delete order"
      destructive
      onConfirm={async (reason) => {
        if (!round) return true;
        try {
          await remove.mutateAsync({ orderId: round.id, reason });
          toast.success(`Round ${round.roundNumber} deleted`);
          return true;
        } catch {
          return false;
        }
      }}
    />
  );
}
