'use client';

import { ArrowRightLeft, Plus, Trash2, XIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { StatusChip } from '@/components/shared/status-chip';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { useOffline } from '@/features/live/live-provider';
import { WaiterAssignment } from '@/features/sessions/components/waiter-assignment';
import { closeSessionUnbilled } from '@/features/sessions/actions';
import { isVoidStatus } from '@/lib/order-status';

import { approveOrder, rejectOrder } from '../actions';
import type { Board, BoardItem, BoardRound, BoardTable } from '../board';
import { activeItems, minutesSince, tableState, waiterName } from '../board-view';
import { REJECT_REASONS } from '../schemas';
import { useStaffStrings } from '../staff-lang';
import { useBoardAction } from '../use-board';
import { AddDishesSheet } from './add-dishes-sheet';
import type { BoardMode } from './live-board';
import { MoveTableDialog } from './move-table-dialog';
import { OfflineBanner } from './offline-banner';
import { ReasonDialog } from './reason-dialog';
import { RemoveItemDialog } from './remove-item-dialog';
import { DeleteRoundDialog, ItemName, RoundHeading, RoundSection } from './round-section';
import { RequestBadges, RequestsSection } from './table-requests';
import { TableStateBadge } from './table-state-badge';

type TableDrawerProps = {
  board: Board;
  mode: BoardMode;
  tableId: string | null;
  nowMs: number;
  onClose: () => void;
};

/**
 * A table's rounds and dishes (spec §13.2): waiting orders first with Approve
 * / Reject, then every round with one-tap status buttons, Remove dish, Add
 * dishes and Close without bill. Reads the live board, so it updates in place.
 */
export function TableDrawer({ board, mode, tableId, nowMs, onClose }: TableDrawerProps) {
  const table = board.tables.find((t) => t.id === tableId) ?? null;
  const t = useStaffStrings();

  return (
    <Sheet open={table !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="w-full gap-0 overflow-y-auto sm:max-w-lg"
      >
        {table && (
          <DrawerBody
            key={table.id}
            board={board}
            mode={mode}
            table={table}
            nowMs={nowMs}
            onClose={onClose}
          />
        )}
        <SheetClose
          render={<Button variant="ghost" size="icon-touch" className="absolute top-2 right-2" />}
        >
          <XIcon aria-hidden />
          <span className="sr-only">{t.close}</span>
        </SheetClose>
      </SheetContent>
    </Sheet>
  );
}

type DrawerBodyProps = {
  board: Board;
  mode: BoardMode;
  table: BoardTable;
  nowMs: number;
  onClose: () => void;
};

function DrawerBody({ board, mode, table, nowMs, onClose }: DrawerBodyProps) {
  const [adding, setAdding] = useState(false);
  const [rejecting, setRejecting] = useState<BoardRound | null>(null);
  const [deleting, setDeleting] = useState<BoardRound | null>(null);
  const [removing, setRemoving] = useState<BoardItem | null>(null);
  const [closing, setClosing] = useState(false);
  // The session the Move dialog was opened for.
  const [moving, setMoving] = useState<string | null>(null);
  // Only dish status moves wait for the network (docs/DECISIONS.md P9-5).
  const offline = useOffline();
  const t = useStaffStrings();

  const approve = useBoardAction({
    action: (orderId: string) => approveOrder(orderId),
    successMessage: () => t.drawer.approved,
  });
  const reject = useBoardAction({
    action: ({ orderId, reason }: { orderId: string; reason: string }) =>
      rejectOrder(orderId, reason),
  });
  const close = useBoardAction({
    action: ({ sessionId, reason }: { sessionId: string; reason: string }) =>
      closeSessionUnbilled(sessionId, reason),
  });

  const session = table.session;
  const state = tableState(table);
  const role = board.role;
  const isManager = role === 'owner' || role === 'manager';
  const heading = t.table(table.label);
  const waiting = session?.rounds.filter((round) => round.isWaiting) ?? [];
  const rounds = session?.rounds.filter((round) => !round.isWaiting) ?? [];
  const accepted = rounds.flatMap(activeItems);
  const onTheWay = accepted.filter((item) => item.status !== 'served');
  // Waiters close tables with nothing accepted; managers close any (spec §9.3, §13.2).
  const canClose = session !== null && role !== 'kitchen' && (isManager || accepted.length === 0);
  const waiter = session ? waiterName(board, session.assignedWaiterId) : null;

  return (
    <>
      <SheetHeader className="gap-2 border-b border-line pr-14">
        <SheetTitle className="flex flex-wrap items-center gap-3 text-2xl font-bold text-ink">
          {heading}
          <TableStateBadge state={state} label={t.tableState[state]} />
          <RequestBadges requests={table.requests} />
        </SheetTitle>
        <SheetDescription className="text-sm text-ink-muted">
          {session
            ? t.drawer.seatedAgo(t.elapsed(minutesSince(session.openedAt, nowMs)))
            : t.drawer.free}
        </SheetDescription>
        {session &&
          (mode === 'admin' && isManager ? (
            <WaiterAssignment board={board} table={table} />
          ) : (
            <p className="text-sm text-ink">
              {t.drawer.waiter}{' '}
              {waiter ? (
                <span className="font-semibold">{waiter}</span>
              ) : (
                <span className="font-semibold text-attention">{t.drawer.unassigned}</span>
              )}
            </p>
          ))}
      </SheetHeader>

      <div className="flex flex-col gap-4 p-4">
        {/* The modal drawer hides the page's banner. */}
        <OfflineBanner />
        <RequestsSection table={table} nowMs={nowMs} />

        {session && session.waitingCount > 0 && waiting.length === 0 && (
          <p className="rounded-lg border border-attention px-3 py-2 text-sm text-ink">
            {t.drawer.waitingElsewhere(session.waitingCount)}
          </p>
        )}

        {waiting.map((round) => (
          <section
            key={round.id}
            aria-label={t.drawer.waitingRound(round.roundNumber)}
            className="flex flex-col gap-3 rounded-lg border-2 border-attention bg-surface p-3"
          >
            <RoundHeading
              round={round}
              timezone={board.timezone}
              label={t.drawer.waitingForApproval}
            />
            {round.customerNote && (
              <p className="text-sm text-ink">{t.drawer.note(round.customerNote)}</p>
            )}
            <ul className="flex flex-col">
              {round.items.map((item) => (
                <li key={item.id} className="flex items-start justify-between gap-2 py-1">
                  <ItemName item={item} />
                  {isVoidStatus(item.status) && (
                    <StatusChip status={item.status} label={t.status[item.status]} />
                  )}
                </li>
              ))}
            </ul>
            {role !== 'kitchen' && (
              <div className="flex flex-wrap gap-2">
                <Button size="touch" disabled={offline} onClick={() => approve.mutate(round.id)}>
                  {t.drawer.approve}
                  <span className="sr-only">{t.drawer.roundSuffix(round.roundNumber)}</span>
                </Button>
                <Button
                  size="touch"
                  variant="outline"
                  disabled={offline}
                  onClick={() => setRejecting(round)}
                >
                  {t.drawer.reject}
                  <span className="sr-only">{t.drawer.roundSuffix(round.roundNumber)}</span>
                </Button>
                {mode === 'admin' && isManager && (
                  <Button
                    size="touch"
                    variant="ghost"
                    className="text-status-void"
                    disabled={offline}
                    onClick={() => setDeleting(round)}
                  >
                    <Trash2 aria-hidden />
                    Delete order<span className="sr-only"> round {round.roundNumber}</span>
                  </Button>
                )}
              </div>
            )}
          </section>
        ))}

        {rounds.map((round) => (
          <RoundSection
            key={round.id}
            round={round}
            board={board}
            mode={mode}
            onRemoveItem={setRemoving}
            onDelete={() => setDeleting(round)}
          />
        ))}

        {!session && (
          <p className="text-base text-ink">
            {board.canOrder ? t.drawer.openToOrder : t.drawer.paused}
          </p>
        )}
      </div>

      <SheetFooter className="sticky bottom-0 border-t border-line bg-surface">
        <Button size="touch" onClick={() => setAdding(true)} disabled={!board.canOrder || offline}>
          <Plus aria-hidden />
          {session ? t.drawer.addDishes : t.drawer.addOrder}
        </Button>
        {!board.canOrder && session && (
          <p className="text-sm text-ink-muted">{t.drawer.pausedServe}</p>
        )}
        {session && role !== 'kitchen' && (
          <Button
            size="touch"
            variant="outline"
            disabled={offline}
            onClick={() => setMoving(session.id)}
          >
            <ArrowRightLeft aria-hidden />
            {t.drawer.moveTable}
          </Button>
        )}
        {canClose && (
          <Button
            size="touch"
            variant="outline"
            disabled={offline}
            onClick={() => setClosing(true)}
          >
            {t.drawer.closeWithoutBill}
          </Button>
        )}
      </SheetFooter>

      {session && (
        <MoveTableDialog
          board={board}
          table={table}
          sessionId={session.id}
          open={moving === session.id}
          onOpenChange={(open) => setMoving(open ? session.id : null)}
          onMoved={onClose}
        />
      )}

      <AddDishesSheet
        board={board}
        mode={mode}
        target={adding ? { kind: 'table', table } : null}
        onClose={() => setAdding(false)}
      />

      <ReasonDialog
        open={rejecting !== null}
        onOpenChange={(open) => !open && setRejecting(null)}
        title={t.drawer.rejectTitle(rejecting?.roundNumber ?? 0)}
        description={t.drawer.rejectDescription}
        presets={REJECT_REASONS}
        confirmLabel={t.drawer.rejectConfirm}
        destructive
        onConfirm={async (reason) => {
          if (!rejecting) return true;
          try {
            await reject.mutateAsync({ orderId: rejecting.id, reason });
            toast.success(t.drawer.rejected);
            return true;
          } catch {
            return false;
          }
        }}
      />

      <DeleteRoundDialog round={deleting} onClose={() => setDeleting(null)} />

      <RemoveItemDialog item={removing} onClose={() => setRemoving(null)} />

      <ReasonDialog
        open={closing}
        onOpenChange={setClosing}
        title={t.drawer.closeTitle(heading)}
        description={
          onTheWay.length > 0 ? t.drawer.closeOnTheWay(onTheWay.length) : t.drawer.closeEmpty
        }
        confirmLabel={t.drawer.closeConfirm}
        destructive
        onConfirm={async (reason) => {
          if (!session) return true;
          try {
            await close.mutateAsync({ sessionId: session.id, reason });
            toast.success(t.drawer.closed(heading));
            onClose();
            return true;
          } catch {
            return false;
          }
        }}
      />
    </>
  );
}
