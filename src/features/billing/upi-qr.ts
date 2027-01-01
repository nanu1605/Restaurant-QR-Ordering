import 'server-only';

import QRCode from 'qrcode';

import { buildUpiUrl } from '@/lib/upi';

import type { BillDocument, BillSplit, PrintSettings } from './bill';
import { isOwed, shareName } from './split';

/**
 * The UPI QR printed on a bill (spec §11.3): pays the grand total to the
 * restaurant with the invoice number as the note, or what is still due once
 * some of its shares are received (docs/DECISIONS.md P11-23). Null when the bill
 * has no QR: switched off, not in the plan, void, or nothing to pay.
 */
export async function billUpiQr(
  bill: BillDocument,
  print: PrintSettings,
  receivedPaise = 0,
): Promise<{ svg: string; payeeName: string; amountPaise: number } | null> {
  if (!print.upi || bill.status === 'void' || bill.grandTotalPaise <= 0) return null;
  const amountPaise =
    bill.paymentStatus === 'unpaid' ? bill.grandTotalPaise - receivedPaise : bill.grandTotalPaise;
  const url = buildUpiUrl({
    vpa: print.upi.vpa,
    payeeName: print.upi.payeeName,
    amountPaise,
    note: bill.invoiceNumber,
  });
  return { svg: await qrSvg(url), payeeName: print.upi.payeeName, amountPaise };
}

/**
 * A QR for each share still to be received, by its number, for its own amount (docs/DECISIONS.md
 * P11-23). The note names the bill and the share, so staff can tell the payments apart in their UPI
 * app. Empty when the restaurant prints no UPI QR.
 */
export async function shareUpiQrs(
  bill: BillDocument,
  print: PrintSettings,
  split: BillSplit | null,
): Promise<Record<number, string>> {
  const { upi } = print;
  if (!split || !upi || bill.status === 'void' || bill.paymentStatus === 'paid') return {};
  const codes = await Promise.all(
    split.shares.filter(isOwed).map(async ({ number, amountPaise }) => {
      const url = buildUpiUrl({
        vpa: upi.vpa,
        payeeName: upi.payeeName,
        amountPaise,
        note: `${bill.invoiceNumber} ${shareName(number)}`,
      });
      return [number, await qrSvg(url)] as const;
    }),
  );
  return Object.fromEntries(codes);
}

const qrSvg = (url: string) =>
  QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
