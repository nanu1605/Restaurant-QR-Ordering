import { Money } from '@/components/shared/money';

import type { BillSplit } from '../bill';
import { dishesOf, rupees, shareContents, shareName } from '../split';

type PrintedSharesProps = {
  split: BillSplit;
  /** UPI QR codes (SVG) of the shares still to be received, by number; none without a UPI QR. */
  qrs: Record<number, string>;
  payeeName: string | null;
};

/**
 * The shares on a printed bill, in place of its one QR code (spec §15; docs/DECISIONS.md P11-23):
 * each with its dishes, its amount and a code of its own, to be paid one by one from the same paper.
 * A share received already says so instead.
 */
export function PrintedShares({ split, qrs, payeeName }: PrintedSharesProps) {
  const shared = dishesOf(split, null);
  return (
    <section aria-label="Shares" className="flex flex-col gap-2">
      {shared && (
        <p className="border-t border-dashed border-black pt-2">Shared by all: {shared}</p>
      )}
      <ul className="flex flex-col gap-2">
        {split.shares.map((share) => {
          const svg = qrs[share.number];
          const contents = shareContents(split, share);
          return (
            <li
              key={share.number}
              className="flex break-inside-avoid flex-col gap-1 border-t border-dashed border-black pt-2"
            >
              <p className="flex items-baseline justify-between gap-3 text-[1.15em] font-bold">
                {shareName(share.number)}
                <Money paise={share.amountPaise} fraction="auto" />
              </p>
              {contents && <p>{contents}</p>}
              {share.movedPaise > 0 && (
                <p>{rupees(share.movedPaise)} of it came from a share moved to the others</p>
              )}
              {share.payment ? (
                <p className="font-bold">Received</p>
              ) : (
                svg && (
                  <figure className="flex flex-col items-center gap-1">
                    <div
                      aria-hidden
                      className="w-[36mm] max-w-full [&_svg]:h-auto [&_svg]:w-full"
                      dangerouslySetInnerHTML={{ __html: svg }}
                    />
                    <figcaption className="text-center">
                      Scan to pay {rupees(share.amountPaise)}
                      {payeeName && ` to ${payeeName}`}
                    </figcaption>
                  </figure>
                )
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
