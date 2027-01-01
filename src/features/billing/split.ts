import { formatClockTime } from '@/features/ordering/format';
import { formatINR, type Paise } from '@/lib/money';

import {
  type BillShare,
  type BillSplit,
  lineName,
  PAYMENT_MODE_LABELS,
  type SplitDish,
} from './bill';

/**
 * A split bill on the staff's screens and on paper (docs/DECISIONS.md P11-23): what each share is
 * called, holds and says. The database works out every amount (private.allocate_paise).
 */

/** As the lists, the payments, the history, the printed shares and the UPI note name it. */
export const shareName = (number: number) => `Share ${number}`;

/** Still to be received. A share of ₹0 never is: there is nothing to receive. */
export const isOwed = (share: BillShare) => share.payment === null && share.amountPaise > 0;

const dishText = (dish: SplitDish) =>
  dish.quantity > 1 ? `${dish.quantity} × ${lineName(dish)}` : lineName(dish);

/** The dishes of one share, or those shared by all (null): "Dal Makhani, 2 × Butter Naan". */
export function dishesOf(split: BillSplit, shareNumber: number | null): string {
  return split.dishes
    .filter((dish) => dish.shareNumber === shareNumber)
    .map(dishText)
    .join(', ');
}

/** The dishes whose share went to the others after something was received, when no dish moves. */
export function leftBehindDishes(split: BillSplit): string {
  const numbers = new Set(split.shares.map((share) => share.number));
  return split.dishes
    .filter((dish) => dish.shareNumber !== null && !numbers.has(dish.shareNumber))
    .map(dishText)
    .join(', ');
}

/**
 * What a share is made of, beside its name. One received before the rest was divided equally may
 * have been for dishes, so it says nothing.
 */
export function shareContents(split: BillSplit, share: BillShare): string {
  if (split.mode === 'equal') return share.payment ? '' : 'Equal part';
  return dishesOf(split, share.number) || 'Only what is shared';
}

/** What its guest said, e.g. "Says paid 8:42 pm", with the amount when it has changed since. */
export function claimText(share: BillShare, timezone: string): string | null {
  if (share.claimedAt === null) return null;
  const at = formatClockTime(share.claimedAt, timezone);
  return share.claimedPaise === share.amountPaise
    ? `Says paid ${at}`
    : `Says paid ${rupees(share.claimedPaise ?? 0)} at ${at}`;
}

/** How far a share is. */
export function shareStatus(share: BillShare, billPaid: boolean, timezone: string): string {
  if (share.payment) return `Received · ${PAYMENT_MODE_LABELS[share.payment.mode]}`;
  if (share.amountPaise === 0) return 'Nothing to pay';
  if (billPaid) return 'Paid with the rest';
  return claimText(share, timezone) ?? 'Not paid';
}

/** "₹420", or "₹420.50" should there be paise. */
export const rupees = (paise: Paise) => formatINR(paise, { fraction: 'auto' });

/**
 * What to check before staff change amounts a guest may have paid already, or that may be on paper:
 * the split closes for guests when one says they paid, and when the shares are printed. Null while
 * nothing is at stake.
 */
export function changeWarning(split: BillSplit): string | null {
  const claimed = split.shares.filter((share) => isOwed(share) && share.claimedPaise !== null);
  if (claimed.length > 0) {
    const who = claimed
      .map((share) => `${shareName(share.number)} says ${rupees(share.claimedPaise!)} is paid.`)
      .join(' ');
    return `${who} Check that money first: the amounts change if you go on.`;
  }
  return split.closedAt === null
    ? null
    : 'If the shares were printed, the amounts on that paper won’t be right any more.';
}

/** What changed between two looks at the shares, read out to whoever can't see it happen. */
export function shareNews(before: BillSplit | null, after: BillSplit | null): string {
  if (!after) return before ? 'The bill isn’t split any more.' : '';
  if (!before) return `The bill is split into ${after.shares.length} shares.`;
  const old = new Map(before.shares.map((share) => [share.number, share]));
  const news = after.shares.flatMap((share) => {
    const was = old.get(share.number);
    if (share.payment && !was?.payment) return [`${shareName(share.number)} received.`];
    if (!share.payment && was?.payment) return [`${shareName(share.number)} isn’t paid any more.`];
    if (share.claimedAt !== (was?.claimedAt ?? null) && share.claimedAt !== null) {
      return [`${shareName(share.number)} says it is paid.`];
    }
    return [];
  });
  const moved =
    before.shares.length !== after.shares.length ||
    after.shares.some((share) => old.get(share.number)?.amountPaise !== share.amountPaise);
  return [...news, ...(moved ? ['The amounts of the shares changed.'] : [])].join(' ');
}
