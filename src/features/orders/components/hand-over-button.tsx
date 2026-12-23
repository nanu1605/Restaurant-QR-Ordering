'use client';

import { useRef, useState, type ComponentProps } from 'react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useOffline } from '@/features/live/live-provider';

import { handOverTakeaway } from '../actions';
import { useStaffStrings } from '../staff-lang';
import { useBoardAction } from '../use-board';

type HandOverButtonProps = {
  sessionId: string;
  tokenNumber: number;
  /** Paid and nothing left to get ready: one tap is enough. */
  paid: boolean;
  /** Dishes the kitchen hasn't marked ready. */
  notReady: number;
  /** Read after the button's words, e.g. which ticket it is on. */
  suffix?: string;
  /** What takes the focus once the order is gone, and this button with it. */
  focusAfter?: () => HTMLElement | null;
  onDone?: () => void;
} & Pick<ComponentProps<typeof Button>, 'variant' | 'disabled'>;

/**
 * "Handed over" for a billed takeaway order (docs/DECISIONS.md P11-22), in its drawer, on a kitchen
 * ticket and on the bill page. It asks first when the bill isn't paid or a dish isn't ready.
 */
export function HandOverButton({
  sessionId,
  tokenNumber,
  paid,
  notReady,
  suffix,
  focusAfter,
  onDone,
  variant,
  disabled,
}: HandOverButtonProps) {
  const [asking, setAsking] = useState(false);
  const done = useRef(false);
  const offline = useOffline();
  const t = useStaffStrings();
  const heading = t.takeaway.heading(tokenNumber);
  const handOver = useBoardAction({
    action: (id: string) => handOverTakeaway(id),
    successMessage: () => t.takeaway.handedOver(heading),
  });
  // The order stays on screen until the board has refetched: a second tap does nothing.
  const busy = handOver.isPending || handOver.isSuccess;

  async function run() {
    try {
      await handOver.mutateAsync(sessionId);
    } catch {
      return;
    }
    done.current = true;
    // From the dialog the focus moves as it closes (finalFocus below).
    if (asking) setAsking(false);
    else focusAfter?.()?.focus();
    onDone?.();
  }

  return (
    <>
      <Button
        size="touch"
        variant={variant}
        disabled={disabled || offline || busy}
        // Keeps the focus while it waits.
        focusableWhenDisabled={busy}
        onClick={() => (paid && notReady === 0 ? void run() : setAsking(true))}
      >
        {t.takeaway.handOver}
        {suffix && <span className="sr-only">{suffix}</span>}
      </Button>
      <AlertDialog open={asking} onOpenChange={(open) => !handOver.isPending && setAsking(open)}>
        <AlertDialogContent finalFocus={() => (done.current ? focusAfter?.() : null) ?? true}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t.takeaway.confirmTitle(heading)}</AlertDialogTitle>
            <AlertDialogDescription render={<div />} className="text-base">
              {!paid && <p>{t.takeaway.notPaid}</p>}
              {notReady > 0 && <p>{t.takeaway.notReady(notReady)}</p>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="touch" disabled={handOver.isPending}>
              {t.reason.cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              size="touch"
              disabled={busy}
              focusableWhenDisabled
              onClick={() => void run()}
            >
              {t.takeaway.confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
