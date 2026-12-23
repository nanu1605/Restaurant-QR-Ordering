import 'server-only';

import type { Lang } from './strings';

/**
 * The words around a bill's own link, in English and Hindi (docs/DECISIONS.md P11-20). Only the
 * server draws them, so they stay out of strings.ts, which every guest's phone downloads (P11-2).
 */
const en = {
  /** Under the bill on the orders page. */
  save: 'Save on WhatsApp',
  worksUntil: (date: string) => `This link works until ${date}.`,
  cancelled: 'The restaurant cancelled this bill. Please ask them for the new one.',
  notFound: {
    title: 'This bill link doesn’t work',
    body: 'It may have expired: bill links last 30 days. Please ask the restaurant for your bill.',
  },
};

const hi: typeof en = {
  save: 'WhatsApp पर सेव करें',
  worksUntil: (date) => `यह लिंक ${date} तक चलेगा।`,
  cancelled: 'रेस्टोरेंट ने यह बिल रद्द कर दिया है। नए बिल के लिए उनसे पूछें।',
  notFound: {
    title: 'यह बिल लिंक काम नहीं कर रहा',
    body: 'शायद इसकी अवधि ख़त्म हो गई है: बिल का लिंक 30 दिन चलता है। अपना बिल रेस्टोरेंट से माँगें।',
  },
};

export const BILL_LINK_STRINGS: Record<Lang, typeof en> = { en, hi };
