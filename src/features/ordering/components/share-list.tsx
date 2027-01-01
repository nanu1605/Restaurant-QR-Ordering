import { cn } from 'cn';

import { Money } from '@/components/shared/money';
import { Tick } from '@/components/shared/small-motion';

import type { SplitStrings } from '../split-strings';
import type { GuestShare } from '../types';

/**
 * Every share of a bill with its amount and how far it is (docs/DECISIONS.md P11-23), for a phone
 * without one of its own and behind the bill's link. Nothing says whose a share is.
 */
export function ShareList({ shares, words }: { shares: GuestShare[]; words: SplitStrings }) {
  return (
    <ul className="flex flex-col divide-y divide-line">
      {shares.map((share) => {
        // A share of ₹0 is only there for a dish to go to.
        const state = share.amountPaise === 0 ? null : share.state;
        return (
          <li key={share.number} className="flex items-center justify-between gap-3 py-2">
            <span className="text-base text-ink">{words.share(share.number)}</span>
            <span className="flex flex-wrap items-center justify-end gap-x-3 text-right">
              {state && (
                <span
                  className={cn(
                    'inline-flex items-center gap-1 text-sm',
                    state === 'received' ? 'font-medium text-ink' : 'text-ink-muted',
                  )}
                >
                  {state === 'received' && <Tick draw={false} className="size-4" />}
                  {words.state[state]}
                </span>
              )}
              <Money
                paise={share.amountPaise}
                fraction="auto"
                className="text-base font-semibold text-ink"
              />
            </span>
          </li>
        );
      })}
    </ul>
  );
}
