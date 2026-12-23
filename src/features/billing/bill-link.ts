import { lastDay } from '@/features/subscriptions/summary';
import { normalizeIndianMobile } from '@/features/waiters/schemas';
import { formatINR } from '@/lib/money';
import { whatsappUrl } from '@/lib/whatsapp';

import type { BillDetail, BillDocument } from './bill';

/**
 * A bill's own web link and the WhatsApp messages that carry it (spec §9.2; docs/DECISIONS.md
 * P11-20). Sending is free: wa.me opens the sender's own WhatsApp with the message filled in.
 */

/** How long a link works; customer_get_bill counts the same days. */
const LINK_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The page a bill's link opens, beside the QR codes' under /t. */
function billUrl(appUrl: string, code: string): string {
  return `${appUrl.replace(/\/$/, '')}/t/${code}/bill`;
}

const total = (bill: BillDocument) => formatINR(bill.grandTotalPaise, { fraction: 'auto' });

/** What staff send a guest from the bill page; null for a void bill or once its link has ended. */
export function staffBillMessage(
  { bill, print, now }: BillDetail,
  appUrl: string,
): { link: string; message: string } | null {
  const until = Date.parse(bill.generatedAt) + LINK_DAYS * DAY_MS;
  if (!bill.shareCode || bill.status === 'void' || until <= Date.parse(now)) return null;
  const link = billUrl(appUrl, bill.shareCode);
  return {
    link,
    message: [
      `Thank you for visiting ${bill.restaurant.name}!`,
      `Your bill ${bill.invoiceNumber}: ${total(bill)}`,
      link,
      // The last whole day: the link stops at the bill's own time of day.
      `The link works until ${lastDay(new Date(until).toISOString(), print.timezone)}.`,
    ].join('\n'),
  };
}

/** Where "Save on WhatsApp" goes on the guest's own phone. */
export function guestBillHref(bill: BillDocument, appUrl: string): string | null {
  if (!bill.shareCode) return null;
  const words = `My bill from ${bill.restaurant.name}, ${bill.invoiceNumber}: ${total(bill)}`;
  return whatsappUrl(`${words}\n${billUrl(appUrl, bill.shareCode)}`);
}

/**
 * Where "Open WhatsApp" goes with what staff typed: that guest's chat, or no chat in particular
 * when they typed nothing. Null for anything but an Indian mobile, so a slip of the finger never
 * opens a stranger's chat with the bill.
 */
export function typedNumberHref(typed: string, message: string): string | null {
  const mobile = normalizeIndianMobile(typed);
  return mobile || !typed.trim() ? whatsappUrl(message, mobile) : null;
}
