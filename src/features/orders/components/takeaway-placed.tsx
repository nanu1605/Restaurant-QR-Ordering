'use client';

import { CircleCheck, ReceiptIndianRupee } from 'lucide-react';
import Link from 'next/link';
import { useId, useLayoutEffect, useRef } from 'react';

import { Button, buttonVariants } from '@/components/ui/button';
import { SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';

import type { PlacedTakeaway } from '../actions';
import { useStaffStrings } from '../staff-lang';
import type { BoardMode } from './live-board';

type TakeawayPlacedProps = {
  placed: PlacedTakeaway;
  mode: BoardMode;
  onAnother: () => void;
  onDone: () => void;
};

/**
 * What the New takeaway sheet shows once the order is placed (docs/DECISIONS.md P11-22): the token
 * to tell the guest, large enough to read across a counter, and what comes next.
 */
export function TakeawayPlaced({ placed, mode, onAnother, onDone }: TakeawayPlacedProps) {
  const ids = useId();
  const t = useStaffStrings();
  const result = useRef<HTMLDivElement>(null);
  // The button that placed the order went with the picker; focus here reads the token out. Before
  // paint, or the sheet would take the lost focus itself.
  useLayoutEffect(() => result.current?.focus(), []);

  return (
    <>
      <SheetHeader className="border-b border-line pr-14">
        <SheetTitle
          id={`${ids}-placed`}
          className="flex min-h-11 items-center gap-2 text-xl font-bold text-ink"
        >
          <CircleCheck aria-hidden className="size-6 shrink-0 text-status-served" />
          {t.takeaway.placed}
        </SheetTitle>
      </SheetHeader>

      <div
        ref={result}
        tabIndex={-1}
        role="group"
        aria-labelledby={`${ids}-placed ${ids}-token ${ids}-tell`}
        className="flex flex-1 flex-col items-center justify-center gap-4 p-4 text-center focus-visible:outline-none"
      >
        <p id={`${ids}-token`} className="text-xl font-semibold text-ink-muted">
          {t.takeaway.token}{' '}
          <span className="token-pop text-9xl block leading-none font-bold text-ink tabular-nums">
            {placed.tokenNumber}
          </span>
        </p>
        <SheetDescription id={`${ids}-tell`} className="text-lg text-ink">
          {t.takeaway.tellGuest}
        </SheetDescription>
      </div>

      <SheetFooter className="border-t border-line bg-surface">
        {mode === 'admin' && (
          <Link
            href={`/admin/billing/${placed.sessionId}`}
            className={buttonVariants({ size: 'touch' })}
          >
            <ReceiptIndianRupee aria-hidden /> Make bill
          </Link>
        )}
        <Button size="touch" variant="outline" onClick={onAnother}>
          {t.takeaway.another}
        </Button>
        <Button size="touch" variant={mode === 'admin' ? 'outline' : 'default'} onClick={onDone}>
          {t.takeaway.done}
        </Button>
      </SheetFooter>
    </>
  );
}
