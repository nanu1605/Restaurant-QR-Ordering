'use client';

import { Minus, MoreHorizontal, Plus, Printer, QrCode, UtensilsCrossed } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Money } from '@/components/shared/money';
import { FadeOnChange, Tick } from '@/components/shared/small-motion';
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useOffline } from '@/features/live/live-provider';
import { isUnrecognizedAction } from '@/features/new-version/stale';
import type { ActionResult } from '@/lib/action-result';

import { type BillShare, type BillSplit, PAYMENT_MODE_LABELS, type SplitMode } from '../bill';
import {
  changeWarning,
  dishesOf,
  isOwed,
  leftBehindDishes,
  rupees,
  shareContents,
  shareName,
  shareNews,
  shareStatus,
} from '../split';
import {
  closeSplit,
  moveSplitDishes,
  moveSplitShare,
  receiveShare,
  splitBill,
  undoSharePayment,
} from '../split-actions';
import { MAX_PEOPLE, MIN_PEOPLE } from '../split-limits';
import { MoveDishesForm } from './move-dishes-form';
import { focusSoon, PaymentForm } from './record-payment-dialog';

type BillSharesProps = {
  billId: string;
  invoiceNumber: string;
  grandTotalPaise: number;
  receivedPaise: number;
  paid: boolean;
  /** Null while the bill isn't split: then the section offers to split it. */
  split: BillSplit | null;
  /** UPI QR codes (SVG) of the shares still to be received, by number. */
  qrs: Record<number, string>;
  payeeName: string | null;
  timezone: string;
  /** A support session sees the shares and changes nothing (docs/DECISIONS.md SA-49). */
  readOnly: boolean;
};

/**
 * The box that is open: a share's QR code, which follows the share; receiving it, for the amount it
 * had when the box opened (the database refuses an older one); or the dishes.
 */
type Box =
  { kind: 'qr'; number: number } | { kind: 'receive'; share: BillShare } | { kind: 'dishes' };

/** Something to confirm first. */
type Question = {
  title: string;
  body: string;
  confirm: string;
  run: () => Promise<ActionResult>;
  /** Where the focus goes afterwards, as the button pressed may be gone. */
  focus: string;
};

const SECTION = 'bill-shares';
const rowId = (number: number) => `share-${number}`;

/**
 * Shares (spec §13.3; docs/DECISIONS.md P11-23): how the bill is split, one row per share with its
 * state, its QR code and Received, and what staff may still change. The database decides what that
 * is; the page is drawn again whenever a guest or another screen changes the bill (useBillChanges).
 */
export function BillShares(props: BillSharesProps) {
  const { billId, invoiceNumber, grandTotalPaise, receivedPaise, paid, split, qrs, payeeName } =
    props;
  const { timezone, readOnly } = props;
  const router = useRouter();
  const offline = useOffline();
  const [busy, setBusy] = useState(false);
  const [box, setBox] = useState<Box | null>(null);
  // Kept while its dialog closes, so the words don't vanish first.
  const [question, setQuestion] = useState<Question | null>(null);
  const [asking, setAsking] = useState(false);
  // A button can go with the change it makes ("Divide the rest equally"): the focus then stays in
  // this section rather than at the start of the page.
  const pressed = useRef(false);
  useEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    if (document.activeElement === document.body) document.getElementById(SECTION)?.focus();
  }, [split]);
  // Ticks drawn with the page stay still; one that appears while someone watches draws itself.
  const [received] = useState(
    () => new Set(split?.shares.filter((share) => share.payment).map((share) => share.number)),
  );
  const [shown, setShown] = useState(split);
  const [news, setNews] = useState('');
  if (shown !== split) {
    setShown(split);
    const latest = shareNews(shown, split);
    // A no-break space more when the words are the same, or they aren't read out again.
    if (latest) setNews((before) => (before === latest ? `${latest}\u00a0` : latest));
  }

  /** Runs a change and says what went wrong; the action itself draws the page again. */
  async function run(action: () => Promise<ActionResult>): Promise<boolean> {
    setBusy(true);
    pressed.current = true;
    try {
      const result = await action();
      if (!result.ok) toast.error(result.error);
      return result.ok;
    } catch (error) {
      // An older build: the refresh notice explains (docs/DECISIONS.md VPS-8).
      if (!isUnrecognizedAction(error)) {
        toast.error('Couldn’t reach the server. Check the connection and try again.');
      }
      return false;
    } finally {
      setBusy(false);
    }
  }

  const off = { disabled: offline || busy, focusableWhenDisabled: busy } as const;

  const choose = (mode: SplitMode, people: number | null) => () =>
    splitBill({ billId, mode, people });
  const partPaid = receivedPaise > 0;
  const due = grandTotalPaise - receivedPaise;

  if (!split) {
    if (readOnly) return null;
    return (
      <section
        aria-labelledby={SECTION}
        className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-3"
      >
        <h2 id={SECTION} tabIndex={-1} className="text-base font-semibold text-ink outline-none">
          Split the bill
        </h2>
        <p className="text-sm text-ink-muted">
          Each guest pays their own share: what they ordered, or an equal part.
        </p>
        <p role="status" className="sr-only">
          {news}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="touch"
            {...off}
            onClick={() => void run(choose('dishes', null))}
          >
            By dishes
          </Button>
          <Button
            variant="outline"
            size="touch"
            {...off}
            onClick={() => void run(choose('equal', MIN_PEOPLE))}
          >
            Equally
          </Button>
        </div>
      </section>
    );
  }

  const warning = changeWarning(split);
  // How many the bill, or what is left of it, is divided between now.
  const people = split.shares.filter((share) => !share.payment).length;
  const owed = split.shares.filter(isOwed);
  const sharedDishes = dishesOf(split, null);
  const movedDishes = leftBehindDishes(split);
  const change = !readOnly && !paid;
  const scanned =
    box?.kind === 'qr' ? owed.find((share) => share.number === box.number) : undefined;

  function ask(next: Question) {
    setQuestion(next);
    setAsking(true);
  }

  /** Changes the split at once, or after a question when a guest may have paid these amounts. */
  function changeSplit(action: () => Promise<ActionResult>) {
    if (!warning) return void run(action);
    ask({
      title: 'Change the split?',
      body: warning,
      confirm: 'Change it',
      run: action,
      focus: SECTION,
    });
  }

  const divide = (count: number) => changeSplit(choose('equal', count));

  function askToMove(share: BillShare) {
    const claim =
      share.claimedPaise === null
        ? ''
        : `${shareName(share.number)} says ${rupees(share.claimedPaise)} is paid: check that money first. `;
    ask({
      title: `Move ${shareName(share.number)} to the others?`,
      body:
        claim +
        (partPaid
          ? `Its ${rupees(share.amountPaise)} is added to the shares still to pay, in equal parts.`
          : split!.mode === 'dishes'
            ? 'Its dishes are shared by all, and the share goes.'
            : 'The bill is divided equally between the others.'),
      confirm: 'Move to the others',
      run: () => moveSplitShare({ billId, shareNumber: share.number }),
      focus: SECTION,
    });
  }

  function askToUndo(share: BillShare, payment: NonNullable<BillShare['payment']>) {
    ask({
      title: `Undo the payment of ${shareName(share.number)}?`,
      body: `${rupees(share.amountPaise)} by ${PAYMENT_MODE_LABELS[payment.mode]} comes off the bill again. The payment stays in the list, marked as undone.`,
      confirm: 'Undo payment',
      run: () => undoSharePayment({ billId, paymentId: payment.id }),
      focus: rowId(share.number),
    });
  }

  async function printShares() {
    // Opened by the press itself: a window opened after the wait counts as a pop-up.
    const page = window.open('', '_blank');
    const href = `/admin/bills/${billId}/print?shares=1`;
    if (!(await run(() => closeSplit(billId)))) page?.close();
    else if (page) page.location.href = href;
    else router.push(href);
  }

  return (
    <section
      aria-labelledby={SECTION}
      className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-3"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id={SECTION} tabIndex={-1} className="text-base font-semibold text-ink outline-none">
          Shares
        </h2>
        <p className="text-base text-ink">
          {paid ? (
            <>
              <Money paise={grandTotalPaise} fraction="auto" /> received
            </>
          ) : (
            <>
              <FadeOnChange value={due}>
                <Money paise={due} fraction="auto" className="font-semibold" />
              </FadeOnChange>{' '}
              of <Money paise={grandTotalPaise} fraction="auto" /> due
            </>
          )}
        </p>
      </div>
      <p role="status" className="sr-only">
        {news}
      </p>

      {change && (
        <div className="flex flex-col items-start gap-2">
          {partPaid ? (
            split.mode === 'dishes' && (
              <Button
                variant="outline"
                size="touch"
                {...off}
                onClick={() => divide(Math.min(MAX_PEOPLE, Math.max(MIN_PEOPLE, people)))}
              >
                Divide the rest equally
              </Button>
            )
          ) : (
            <div role="group" aria-label="How to split" className="flex flex-wrap gap-2">
              {(['dishes', 'equal'] as const).map((mode) => {
                const chosen = split.mode === mode;
                return (
                  <Button
                    key={mode}
                    size="touch"
                    variant={chosen ? 'default' : 'outline'}
                    aria-pressed={chosen}
                    {...off}
                    onClick={() => {
                      if (chosen) return;
                      if (mode === 'dishes') changeSplit(choose('dishes', null));
                      else divide(Math.min(MAX_PEOPLE, Math.max(MIN_PEOPLE, people)));
                    }}
                  >
                    {mode === 'dishes' ? 'By dishes' : 'Equally'}
                  </Button>
                );
              })}
            </div>
          )}
          {split.mode === 'equal' && (
            <div className="flex flex-wrap items-center gap-2 text-base text-ink">
              {partPaid && <span>The rest between</span>}
              <span className="inline-flex items-center rounded-lg border border-line">
                <Button
                  variant="ghost"
                  size="icon-touch"
                  aria-label="One person less"
                  disabled={offline || busy || people <= MIN_PEOPLE}
                  focusableWhenDisabled
                  onClick={() => divide(people - 1)}
                >
                  <Minus aria-hidden />
                </Button>
                <span className="min-w-20 text-center font-semibold tabular-nums">
                  {people} {people === 1 ? 'person' : 'people'}
                </span>
                <Button
                  variant="ghost"
                  size="icon-touch"
                  aria-label="One person more"
                  disabled={offline || busy || people >= MAX_PEOPLE}
                  focusableWhenDisabled
                  onClick={() => divide(people + 1)}
                >
                  <Plus aria-hidden />
                </Button>
              </span>
            </div>
          )}
        </div>
      )}

      <ul className="flex flex-col divide-y divide-line">
        {split.shares.map((share) => {
          const name = shareName(share.number);
          const unpaid = isOwed(share);
          const claimed = unpaid && !paid && share.claimedAt !== null;
          return (
            <li
              key={share.number}
              id={rowId(share.number)}
              tabIndex={-1}
              aria-label={name}
              className="flex flex-col gap-2 rounded-md py-3 outline-none first:pt-0 focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <div className="flex items-start justify-between gap-2">
                <p className="min-w-0 text-base text-ink">
                  <span className="font-semibold">{name}</span>{' '}
                  <span className="text-sm text-ink-muted">{shareContents(split, share)}</span>
                </p>
                {change && unpaid && (partPaid ? owed.length > 1 : split.shares.length > 1) && (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-touch"
                          className="-my-2 -mr-2"
                          aria-label={`More for ${name}`}
                          {...off}
                        />
                      }
                    >
                      <MoreHorizontal aria-hidden />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-56">
                      <DropdownMenuItem
                        className="min-h-11 text-base"
                        onClick={() => askToMove(share)}
                      >
                        Move to the others
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-base text-ink">
                <FadeOnChange value={share.amountPaise}>
                  <Money paise={share.amountPaise} fraction="auto" className="text-lg font-bold" />
                </FadeOnChange>
                <span className={claimed ? 'font-medium text-attention' : undefined}>
                  {shareStatus(share, paid, timezone)}
                </span>
                {share.payment && <Tick draw={!received.has(share.number)} />}
              </p>
              {share.movedPaise > 0 && (
                <p className="text-sm text-ink-muted">
                  {rupees(share.movedPaise)} of it came from a share moved to the others.
                </p>
              )}
              {change && (unpaid || share.payment) && (
                <div className="flex flex-wrap gap-2">
                  {unpaid && (
                    <>
                      {qrs[share.number] && (
                        <Button
                          variant="outline"
                          size="touch"
                          onClick={() => setBox({ kind: 'qr', number: share.number })}
                        >
                          <QrCode aria-hidden /> QR<span className="sr-only"> for {name}</span>
                        </Button>
                      )}
                      <Button
                        size="touch"
                        {...off}
                        onClick={() => setBox({ kind: 'receive', share })}
                      >
                        Received<span className="sr-only"> for {name}</span>
                      </Button>
                    </>
                  )}
                  {share.payment && (
                    <Button
                      variant="outline"
                      size="touch"
                      {...off}
                      onClick={() => askToUndo(share, share.payment!)}
                    >
                      Undo<span className="sr-only"> the payment of {name}</span>
                    </Button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {sharedDishes && (
        <p className="text-sm text-ink">
          <span className="font-medium">Shared by all:</span> {sharedDishes}
        </p>
      )}
      {movedDishes && (
        <p className="text-sm text-ink">
          <span className="font-medium">From a share moved to the others:</span> {movedDishes}
        </p>
      )}

      {change && (
        <div className="flex flex-wrap gap-2">
          {split.mode === 'dishes' && !partPaid && (
            <Button
              variant="outline"
              size="touch"
              {...off}
              onClick={() => setBox({ kind: 'dishes' })}
            >
              <UtensilsCrossed aria-hidden /> Move dishes
            </Button>
          )}
          <Button variant="outline" size="touch" {...off} onClick={() => void printShares()}>
            <Printer aria-hidden /> Print shares
          </Button>
          {!partPaid && (
            <Button
              variant="ghost"
              size="touch"
              {...off}
              onClick={() =>
                ask({
                  title: 'Stop splitting this bill?',
                  body: `${warning ? `${warning} ` : ''}It goes back to one total of ${rupees(grandTotalPaise)}.`,
                  confirm: 'Don’t split',
                  run: () => splitBill({ billId, mode: 'none' }),
                  focus: SECTION,
                })
              }
            >
              Don’t split
            </Button>
          )}
        </div>
      )}

      <Dialog open={box !== null} onOpenChange={(open) => !open && !busy && setBox(null)}>
        <DialogContent
          // Each box has a full-size Close or Cancel of its own.
          showCloseButton={false}
          className="max-h-[90dvh] overflow-y-auto sm:max-w-md"
        >
          {box?.kind === 'qr' && (
            <div className="flex flex-col gap-4">
              <DialogHeader>
                <DialogTitle className="text-lg font-semibold text-ink">
                  {shareName(box.number)}
                </DialogTitle>
                <DialogDescription>{invoiceNumber}</DialogDescription>
              </DialogHeader>
              {scanned ? (
                <figure className="flex flex-col items-center gap-2">
                  <div
                    role="img"
                    aria-label={`UPI QR code for ${shareName(box.number)}`}
                    // White in both themes, or a phone can't read it.
                    className="theme-light w-72 max-w-full rounded-lg bg-white p-2 [&_svg]:h-auto [&_svg]:w-full"
                    dangerouslySetInnerHTML={{ __html: qrs[box.number] ?? '' }}
                  />
                  <figcaption className="text-center text-base text-ink">
                    Scan to pay{' '}
                    <FadeOnChange value={scanned.amountPaise}>
                      <Money
                        paise={scanned.amountPaise}
                        fraction="auto"
                        className="text-lg font-bold"
                      />
                    </FadeOnChange>
                    {payeeName && ` to ${payeeName}`}
                  </figcaption>
                </figure>
              ) : (
                <p role="status" className="text-base text-ink">
                  This share has nothing left to pay.
                </p>
              )}
              <DialogFooter>
                <Button variant="outline" size="touch" onClick={() => setBox(null)}>
                  Close
                </Button>
                {scanned && (
                  <Button
                    size="touch"
                    {...off}
                    onClick={() => setBox({ kind: 'receive', share: scanned })}
                  >
                    Received
                  </Button>
                )}
              </DialogFooter>
            </div>
          )}
          {box?.kind === 'receive' && (
            <PaymentForm
              title={`${shareName(box.share.number)} received`}
              about={
                <>
                  {invoiceNumber} ·{' '}
                  <Money paise={box.share.amountPaise} fraction="auto" className="font-semibold" />
                </>
              }
              duePaise={box.share.amountPaise}
              share
              confirmLabel="Received"
              onSubmit={([payment]) =>
                receiveShare({ billId, shareNumber: box.share.number, ...payment! })
              }
              onDone={() => {
                toast.success(`${shareName(box.share.number)} received`);
                setBox(null);
                // Its button may be gone with the share's new state.
                focusSoon(rowId(box.share.number));
              }}
              onRefused={(code, error) => {
                // Another screen was faster, or the amount is a new one: the list shows how it is now.
                if (code !== 'SPLIT_CHANGED' && code !== 'SHARE_RECEIVED') return false;
                toast.error(error);
                setBox(null);
                focusSoon(SECTION);
                return true;
              }}
              onCancel={() => setBox(null)}
            />
          )}
          {box?.kind === 'dishes' && (
            <MoveDishesForm
              split={split}
              warning={warning}
              pending={busy}
              onSave={async (dishes) => {
                if (await run(() => moveSplitDishes({ billId, dishes }))) setBox(null);
              }}
              onCancel={() => setBox(null)}
            />
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={asking} onOpenChange={(open) => !busy && setAsking(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{question?.title}</AlertDialogTitle>
            <AlertDialogDescription className="text-base">{question?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="touch" disabled={busy}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              size="touch"
              {...off}
              onClick={async () => {
                if (!question) return;
                const done = await run(question.run);
                setAsking(false);
                if (done) focusSoon(question.focus);
              }}
            >
              {question?.confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
