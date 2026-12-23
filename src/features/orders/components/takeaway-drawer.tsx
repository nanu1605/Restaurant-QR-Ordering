'use client';

import { Plus, ReceiptIndianRupee, XIcon } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import { Button, buttonVariants } from '@/components/ui/button';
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
import { closeSessionUnbilled } from '@/features/sessions/actions';

import type { Board, BoardItem, BoardRound, TakeawayOrder } from '../board';
import {
  activeItems,
  minutesSince,
  notReadyCount,
  takeawayPayment,
  takeawayState,
} from '../board-view';
import { useStaffStrings } from '../staff-lang';
import { useBoardAction } from '../use-board';
import { AddDishesSheet } from './add-dishes-sheet';
import { HandOverButton } from './hand-over-button';
import type { BoardMode } from './live-board';
import { OfflineBanner } from './offline-banner';
import { ReasonDialog } from './reason-dialog';
import { RemoveItemDialog } from './remove-item-dialog';
import { DeleteRoundDialog, RoundSection } from './round-section';
import { PaymentChip, TableStateBadge } from './table-state-badge';

type DrawerBodyProps = {
  board: Board;
  mode: BoardMode;
  order: TakeawayOrder;
  nowMs: number;
  /** It was handed over or cancelled here: its card is about to leave the board. */
  onGone: () => void;
};

type TakeawayDrawerProps = Omit<DrawerBodyProps, 'order'> & {
  /** Open while set. */
  order: TakeawayOrder | null;
  onClose: () => void;
  /** What takes the focus when the drawer closes. */
  finalFocus: () => HTMLElement | null;
};

/**
 * A takeaway order's rounds and dishes (docs/DECISIONS.md P11-22). Until it is billed it changes as
 * a table's does; then the kitchen only finishes it, until someone presses Handed over.
 */
export function TakeawayDrawer({ order, onClose, finalFocus, ...props }: TakeawayDrawerProps) {
  const t = useStaffStrings();
  return (
    <Sheet open={order !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        finalFocus={finalFocus}
        className="w-full gap-0 overflow-y-auto sm:max-w-lg"
      >
        {order && <DrawerBody key={order.id} order={order} {...props} />}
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

function DrawerBody({ board, mode, order, nowMs, onGone }: DrawerBodyProps) {
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<BoardRound | null>(null);
  const [removing, setRemoving] = useState<BoardItem | null>(null);
  const [cancelling, setCancelling] = useState(false);
  // Only dish moves wait for the network (docs/DECISIONS.md P9-5).
  const offline = useOffline();
  const t = useStaffStrings();
  const cancel = useBoardAction({
    action: (reason: string) => closeSessionUnbilled(order.id, reason),
  });

  const state = takeawayState(order);
  const payment = takeawayPayment(order);
  const heading = t.takeaway.heading(order.tokenNumber);
  const isManager = board.role === 'owner' || board.role === 'manager';
  // As for closing a table without a bill: waiters while nothing is accepted, managers any time.
  const canCancel =
    board.role !== 'kitchen' && (isManager || order.rounds.flatMap(activeItems).length === 0);
  const linkClass = buttonVariants({ variant: 'outline', size: 'touch' });

  return (
    <>
      <SheetHeader className="gap-2 border-b border-line pr-14">
        <SheetTitle className="flex flex-wrap items-center gap-3 text-2xl font-bold text-ink">
          {heading}
          <TableStateBadge state={state} label={t.takeaway.state[state]} />
        </SheetTitle>
        <SheetDescription className="text-sm text-ink-muted">
          {t.takeaway.orderedAgo(t.elapsed(minutesSince(order.openedAt, nowMs)))}
        </SheetDescription>
        <p>
          <PaymentChip payment={payment} label={t.takeaway.payment[payment]} />
        </p>
      </SheetHeader>

      <div className="flex flex-col gap-4 p-4">
        {/* The modal drawer hides the page's banner. */}
        <OfflineBanner />
        {order.rounds.map((round) => (
          <RoundSection
            key={round.id}
            round={round}
            board={board}
            mode={mode}
            canServe={false}
            editable={order.bill === null}
            onRemoveItem={setRemoving}
            onDelete={() => setDeleting(round)}
          />
        ))}
      </div>

      <SheetFooter className="sticky bottom-0 border-t border-line bg-surface">
        {order.bill ? (
          <>
            <HandOverButton
              sessionId={order.id}
              tokenNumber={order.tokenNumber}
              paid={payment === 'paid'}
              notReady={notReadyCount(order)}
              onDone={onGone}
            />
            {mode === 'admin' && (
              <Link href={`/admin/bills/${order.bill.id}`} className={linkClass}>
                <ReceiptIndianRupee aria-hidden /> Open bill
              </Link>
            )}
          </>
        ) : (
          <>
            <p className="text-base text-ink">
              {mode === 'admin' ? 'Make the bill first, then hand it over.' : t.takeaway.billFirst}
            </p>
            <Button
              size="touch"
              onClick={() => setAdding(true)}
              disabled={!board.canOrder || offline}
            >
              <Plus aria-hidden />
              {t.drawer.addDishes}
            </Button>
            {!board.canOrder && <p className="text-sm text-ink-muted">{t.drawer.pausedServe}</p>}
            {mode === 'admin' && (
              <Link href={`/admin/billing/${order.id}`} className={linkClass}>
                <ReceiptIndianRupee aria-hidden /> Make bill
              </Link>
            )}
            {canCancel && (
              <Button
                size="touch"
                variant="outline"
                disabled={offline}
                onClick={() => setCancelling(true)}
              >
                {t.takeaway.cancel}
              </Button>
            )}
          </>
        )}
      </SheetFooter>

      <AddDishesSheet
        board={board}
        mode={mode}
        target={adding ? { kind: 'takeaway', order } : null}
        onClose={() => setAdding(false)}
      />

      <DeleteRoundDialog round={deleting} onClose={() => setDeleting(null)} />

      <RemoveItemDialog item={removing} onClose={() => setRemoving(null)} />

      <ReasonDialog
        open={cancelling}
        onOpenChange={setCancelling}
        title={t.takeaway.cancelTitle(heading)}
        description={t.takeaway.cancelHint}
        confirmLabel={t.takeaway.cancel}
        // "Cancel" beside "Cancel order" could mean either.
        cancelLabel={t.close}
        destructive
        onConfirm={async (reason) => {
          try {
            await cancel.mutateAsync(reason);
            toast.success(t.takeaway.cancelled(heading));
            onGone();
            return true;
          } catch {
            return false;
          }
        }}
      />
    </>
  );
}
