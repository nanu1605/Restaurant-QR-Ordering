'use client';

import { cn } from 'cn';
import { Clock3, Minus, Plus, Split, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Money } from '@/components/shared/money';
import { FadeOnChange, Tick } from '@/components/shared/small-motion';
import { Button } from '@/components/ui/button';
import { MAX_PEOPLE, MIN_PEOPLE } from '@/features/billing/split-limits';
import { isUnrecognizedAction } from '@/features/new-version/stale';
import type { ActionResult } from '@/lib/action-result';
import { formatINR, paiseToDecimalString } from '@/lib/money';

import { sayIPaid, shareMyDish, splitMyBill } from '../actions';
import { useCopiedShare } from '../copied-share';
import { SPLIT_STRINGS } from '../split-strings';
import type { CustomerSplit, ShareDish } from '../types';
import { CopyRow, UpiId } from './copy-row';
import { useLang, useStrings } from './lang-provider';
import { ShareList } from './share-list';

type SplitCardProps = {
  qrToken: string;
  invoiceNumber: string;
  split: CustomerSplit;
  /** The whole bill is paid. */
  paid: boolean;
  /** Asks the server how the bill stands now. */
  onChange: () => Promise<void>;
};

const rupees = (paise: number) => formatINR(paise, { fraction: 'auto' });
/** An amount as a UPI app's box takes it: "420", "420.50". */
const plainAmount = (paise: number) =>
  paise % 100 === 0 ? String(paise / 100) : paiseToDecimalString(paise);
const dishLabel = (dish: ShareDish) =>
  dish.quantity > 1 ? `${dish.name} × ${dish.quantity}` : dish.name;

/**
 * "Your share", above this phone's bill (spec §13.1; docs/DECISIONS.md P11-23): what it pays and what
 * that is made of, how the bill is split while guests may still change it, where to pay, and "I've
 * paid", which only tells the staff. A bill that isn't split has one quiet button instead. Loaded
 * with its words only once there is such a bill.
 */
export function SplitCard({ qrToken, invoiceNumber, split, paid, onChange }: SplitCardProps) {
  const words = SPLIT_STRINGS[useLang()];
  const { networkError } = useStrings();
  const headingId = useId();
  const [busy, setBusy] = useState(false);
  const [copiedPaise, noteCopied] = useCopiedShare(qrToken, invoiceNumber);
  const { mode, mine, canChange } = split;

  // Starting and stopping a split swap the button for the card and back: the focus goes along, but
  // only for the guest who pressed.
  const swapping = useRef(false);
  const start = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const isSplit = mode !== null;
  useEffect(() => {
    if (!swapping.current) return;
    swapping.current = false;
    (isSplit ? heading.current : start.current)?.focus();
  }, [isSplit]);

  // The tick draws itself only when the share is received while the guest watches.
  const [receivedAtFirst] = useState(mine?.state === 'received');

  async function run(action: () => Promise<ActionResult>, swaps = false) {
    setBusy(true);
    swapping.current = swaps;
    try {
      const result = await action();
      if (!result.ok) {
        swapping.current = false;
        toast.error(result.error);
      }
    } catch (error) {
      swapping.current = false;
      // An older build: the refresh notice explains (docs/DECISIONS.md VPS-8).
      if (!isUnrecognizedAction(error)) toast.error(networkError);
    }
    await onChange();
    setBusy(false);
  }
  // Still focusable while it waits, so the focus isn't lost.
  const waiting = { disabled: busy, focusableWhenDisabled: true } as const;

  if (mode === null) {
    return (
      <Button
        ref={start}
        variant="outline"
        size="touch"
        className="self-start"
        {...waiting}
        onClick={() =>
          void run(() => splitMyBill(qrToken, { mode: 'equal', people: MIN_PEOPLE }), true)
        }
      >
        <Split aria-hidden /> {words.start}
      </Button>
    );
  }

  const divide = (people: number) =>
    void run(() => splitMyBill(qrToken, { mode: 'equal', people }));
  const owes = !paid && mine !== null && mine.state !== 'received' && mine.amountPaise > 0;
  // The guest may have paid what they copied. The share is another amount now, so "I've paid" waits
  // until they have copied that one or asked the staff.
  const changedSinceCopy =
    owes && mine.state === 'unpaid' && copiedPaise !== null && copiedPaise !== mine.amountPaise
      ? words.changedSinceCopy(rupees(copiedPaise), rupees(mine.amountPaise))
      : null;
  const controls = canChange && (
    <div className="flex flex-wrap items-center gap-2">
      {(split.byDishes || mode === 'dishes') && (
        <div role="group" aria-label={words.how} className="flex flex-wrap gap-2">
          {(['dishes', 'equal'] as const).map((choice) => (
            <Button
              key={choice}
              size="touch"
              variant={mode === choice ? 'default' : 'outline'}
              aria-pressed={mode === choice}
              className="px-3"
              {...waiting}
              onClick={() => {
                if (mode === choice) return;
                if (choice === 'equal') {
                  divide(Math.min(MAX_PEOPLE, Math.max(MIN_PEOPLE, split.people)));
                } else void run(() => splitMyBill(qrToken, { mode: 'dishes' }));
              }}
            >
              {choice === 'dishes' ? words.byDishes : words.equally}
            </Button>
          ))}
        </div>
      )}
      {mode === 'equal' && (
        <span className="inline-flex items-center rounded-lg border border-line">
          <Button
            variant="ghost"
            size="icon-touch"
            aria-label={words.fewer}
            disabled={busy || split.people <= MIN_PEOPLE}
            focusableWhenDisabled
            onClick={() => divide(split.people - 1)}
          >
            <Minus aria-hidden />
          </Button>
          <span
            aria-live="polite"
            className="min-w-20 text-center text-base font-semibold text-ink"
          >
            {words.people(split.people)}
          </span>
          <Button
            variant="ghost"
            size="icon-touch"
            aria-label={words.more}
            disabled={busy || split.people >= MAX_PEOPLE}
            focusableWhenDisabled
            onClick={() => divide(split.people + 1)}
          >
            <Plus aria-hidden />
          </Button>
        </span>
      )}
      {split.canStop && (
        <Button
          variant="ghost"
          size="touch"
          className="px-3"
          {...waiting}
          onClick={() => void run(() => splitMyBill(qrToken, { mode: 'none' }), true)}
        >
          {words.stop}
        </Button>
      )}
    </div>
  );

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={busy}
      className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4"
    >
      <div>
        <div className="flex items-baseline justify-between gap-3">
          <h2
            ref={heading}
            id={headingId}
            tabIndex={-1}
            className="text-base font-semibold text-ink outline-none"
          >
            {mine ? words.yourShare : words.allShares}
          </h2>
          {mine && <span className="text-sm text-ink-muted">{words.share(mine.number)}</span>}
        </div>
        {mine && (
          <p className="text-2xl font-bold text-ink">
            <FadeOnChange value={mine.amountPaise}>
              <Money paise={mine.amountPaise} fraction="auto" />
            </FadeOnChange>
          </p>
        )}
        {mine && (
          <p role="status" className="sr-only">
            {words.nowYouPay(rupees(mine.amountPaise))}
          </p>
        )}
      </div>

      {controls}

      {mine ? (
        <Breakdown
          mine={mine}
          canChange={canChange}
          waiting={waiting}
          words={words}
          onShare={(dish) => void run(() => shareMyDish(qrToken, dish.id, !dish.shared))}
        />
      ) : (
        <>
          <ShareList
            // Paid in one go, the shares were never received one by one.
            shares={(split.shares ?? []).map((share) =>
              paid ? { ...share, state: 'received' } : share,
            )}
            words={words}
          />
          {!paid && <p className="text-sm text-ink-muted">{words.noShare}</p>}
        </>
      )}

      {(owes || (!mine && !paid)) &&
        (split.upiId ? (
          <div className="flex flex-col gap-2 border-t border-line pt-3">
            <CopyRow
              label={words.upiId}
              text={split.upiId}
              words={words}
              // They are about to pay the amount beside it, unless they copied one already.
              onCopy={() => {
                if (mine && copiedPaise === null) noteCopied(mine.amountPaise);
              }}
            >
              <UpiId id={split.upiId} />
            </CopyRow>
            {mine && (
              <CopyRow
                label={words.amount}
                text={plainAmount(mine.amountPaise)}
                words={words}
                onCopy={() => noteCopied(mine.amountPaise)}
              >
                <Money paise={mine.amountPaise} fraction="auto" />
              </CopyRow>
            )}
            {mine?.state === 'unpaid' && <p className="text-sm text-ink-muted">{words.payByUpi}</p>}
          </div>
        ) : (
          mine?.state !== 'claimed' && <p className="text-base text-ink">{words.payAtCounter}</p>
        ))}

      {/* Always present, so the staff's word is read out when it comes. */}
      <div role="status" className="empty:hidden">
        {changedSinceCopy && (
          <p className="flex items-start gap-2 text-base text-ink">
            <TriangleAlert aria-hidden className="mt-0.5 size-5 shrink-0 text-attention" />
            {changedSinceCopy}
          </p>
        )}
        {owes && mine.state === 'claimed' && (
          <p className="flex items-start gap-2 text-base text-ink">
            <Clock3 aria-hidden className="mt-0.5 size-5 shrink-0 text-attention" />
            {mine.claimedPaise === mine.amountPaise
              ? words.claimed
              : words.claimedOther(rupees(mine.claimedPaise ?? 0), rupees(mine.amountPaise))}
          </p>
        )}
        {mine?.state === 'received' && !paid && (
          <p className="flex items-start gap-2 text-base text-ink">
            <Tick draw={!receivedAtFirst} className="mt-0.5" />
            {words.received}
          </p>
        )}
      </div>
      {paid && (
        <p className="flex items-start gap-2 text-base text-ink">
          <Tick draw={false} className="mt-0.5" />
          {words.billPaid}
        </p>
      )}
      {mine?.amountPaise === 0 && !paid && <p className="text-base text-ink">{words.nothing}</p>}
      {owes && mine.state === 'unpaid' && !changedSinceCopy && (
        <>
          <Button
            size="touch"
            className="w-full"
            {...waiting}
            onClick={() => void run(() => sayIPaid(qrToken, mine.amountPaise))}
          >
            {words.paid(rupees(mine.amountPaise))}
          </Button>
          {!canChange && <p className="text-sm text-ink-muted">{words.closed}</p>}
        </>
      )}
    </section>
  );
}

type BreakdownProps = {
  mine: NonNullable<CustomerSplit['mine']>;
  canChange: boolean;
  waiting: { disabled: boolean; focusableWhenDisabled: boolean };
  words: (typeof SPLIT_STRINGS)['en'];
  onShare: (dish: ShareDish) => void;
};

/**
 * What the share is made of, adding up to it: the phone's dishes, its part of the shared ones, and
 * one line for the rest. A dish this phone ordered stays in its place once shared, so its button
 * keeps the focus.
 */
function Breakdown({ mine, canChange, waiting, words, onShare }: BreakdownProps) {
  const listed = mine.dishes.filter((dish) => dish.orderedHere || !dish.shared);
  const shared = mine.dishes.filter((dish) => dish.shared);
  const own = mine.dishes.reduce((sum, dish) => sum + (dish.shared ? 0 : dish.totalPaise), 0);
  const byDishes = mine.dishes.length > 0;
  const rest = byDishes ? mine.amountPaise - own - mine.sharedPaise - mine.movedPaise : 0;
  const lines = [
    { label: words.partOfShared, paise: mine.sharedPaise, note: shared.map(dishLabel).join(', ') },
    { label: words.moved, paise: mine.movedPaise, note: '' },
    { label: words.rest, paise: rest, note: '' },
  ].filter((line) => line.paise !== 0);
  if (listed.length === 0 && lines.length === 0) return null;

  return (
    <div className="flex flex-col gap-1">
      {listed.length > 0 && (
        <ul className="flex flex-col">
          {listed.map((dish) => (
            <li key={dish.id} className="flex min-h-11 items-center gap-3 py-0.5">
              <span className="min-w-0 flex-1 text-base text-ink">{dishLabel(dish)}</span>
              {dish.shared ? (
                <span className="text-sm text-ink-muted">{words.sharedByAll}</span>
              ) : (
                <Money paise={dish.totalPaise} fraction="auto" className="text-base text-ink" />
              )}
              {canChange && dish.orderedHere && (
                <Button
                  variant="outline"
                  size="touch"
                  className="shrink-0 px-3 text-sm"
                  {...waiting}
                  onClick={() => onShare(dish)}
                >
                  {dish.shared ? words.takeBack : words.shareDish}
                  <span className="sr-only">
                    {' '}
                    {dish.shared ? dishLabel(dish) : words.shareDishFor(dishLabel(dish))}
                  </span>
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <dl className={cn('flex flex-col gap-1', listed.length > 0 && 'border-t border-line pt-2')}>
        {lines.map((line) => (
          <div key={line.label} className="flex items-baseline justify-between gap-3">
            <dt className="min-w-0 text-base text-ink">
              {line.label}
              {line.note && <span className="block text-sm text-ink-muted">{line.note}</span>}
            </dt>
            <dd>
              <Money paise={line.paise} fraction="auto" className="text-base text-ink" />
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
