import { getPublicEnv } from '@/lib/env';
import { publicImageUrl } from '@/features/menu/images';

import type { BillSplit, PrintableBill } from '../bill';
import { billUpiQr, shareUpiQrs } from '../upi-qr';
import { BillDocument, type BillCopy } from './bill-document';
import { PrintControls } from './print-controls';
import { PrintedShares } from './printed-shares';

const PRINTABLE_WIDTH = { '80mm': '72mm', '58mm': '48mm' } as const;

type PrintableBillPageProps = PrintableBill & {
  copy: BillCopy;
  /** What was received on it so far, which its QR leaves out. */
  receivedPaise?: number;
  /** Prints its shares, each with its own QR, in place of the bill's one. */
  split?: BillSplit | null;
  backHref: string;
  backLabel: string;
  /** Without one there is no other copy to switch to. */
  selfHref?: string;
};

/**
 * A bill laid out for a thermal printer (spec §15): the printable width for
 * the paper in Bill settings, no page margins, 12 px system font, black only.
 * The page size itself comes from the printer driver: CSS `size: 80mm auto`
 * isn't valid, and a fixed height would cut long bills into pages.
 */
export async function PrintableBillPage({
  bill,
  print,
  copy,
  receivedPaise,
  split = null,
  backHref,
  backLabel,
  selfHref,
}: PrintableBillPageProps) {
  const upi = split ? null : await billUpiQr(bill, print, receivedPaise);
  const qrs = await shareUpiQrs(bill, print, split);
  const logoUrl = bill.restaurant.logoPath
    ? publicImageUrl(getPublicEnv().NEXT_PUBLIC_SUPABASE_URL, 'logos', bill.restaurant.logoPath)
    : null;
  const width = PRINTABLE_WIDTH[print.paperWidth];

  return (
    <>
      <style>{`
        @page { margin: 0; }
        @media print {
          html, body { background: #fff !important; }
          .print-toolbar { display: none !important; }
          .bill-sheet { margin: 0 auto !important; padding: 2mm 0 !important; box-shadow: none !important; border: 0 !important; }
        }
      `}</style>
      <PrintControls
        billId={bill.isSample ? null : bill.id}
        copy={copy}
        backHref={backHref}
        backLabel={backLabel}
        selfHref={selfHref}
      />
      <div className="bill-sheet theme-light mx-auto my-6 border border-line bg-white px-[3mm] py-[4mm] shadow-sm">
        <BillDocument
          bill={bill}
          print={print}
          copy={copy}
          logoUrl={logoUrl}
          upi={upi}
          shares={
            split && (
              <PrintedShares split={split} qrs={qrs} payeeName={print.upi?.payeeName ?? null} />
            )
          }
          className="[font-family:system-ui,sans-serif] text-[12px] leading-snug"
          style={{ width }}
        />
      </div>
    </>
  );
}
