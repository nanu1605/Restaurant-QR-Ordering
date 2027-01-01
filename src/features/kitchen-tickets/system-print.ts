import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import type { PaperWidth } from '@/features/billing/bill';

import { TicketPaper } from './components/ticket-paper';
import type { PrintedTicket } from './paper';
import type { PrintResult } from './ticket';

/**
 * Prints a kitchen ticket with the browser, on the printer it is set to (docs/DECISIONS.md P11-24).
 * Chrome started with --kiosk-printing prints at once. Without that it opens its print window and
 * waits, and the page can't tell Print from Cancel, so both count as printed.
 *
 * The ticket is on the page only while it prints, and takes the place of everything else on paper:
 * the page's own Ctrl+P stays as it was. Like bills, it leaves the page's size to the printer's
 * driver (`size: 80mm auto` isn't valid CSS) and has no page margins.
 */

const PRINT_CSS = `
@page { margin: 0; }
@media screen { [data-kitchen-ticket] { display: none; } }
@media print {
  html, body {
    display: block !important; height: auto !important; min-height: 0 !important;
    margin: 0 !important; padding: 0 !important; overflow: visible !important;
    background: #fff !important;
  }
  body > :not([data-kitchen-ticket]) { display: none !important; }
}`;

/** Longer than this, and Chrome probably asked first. By itself its first print took up to 5.2 s. */
const ASKED_MS = 10_000;
/** Sooner than this nothing can have printed yet. */
const BLOCKED_MS = 100;
const PHONE_MS = 60_000;
/** How long the browser gets to begin after print() came back. */
const BEGIN_MS = 1_500;
const LOAD_MS = 10_000;

export type SystemPrint = {
  /** `not_sent` when the browser never began to print. */
  result: PrintResult;
  tookMs: number;
  /** The print window probably opened, so this browser doesn't print by itself. */
  asked: boolean;
};

/**
 * Whether the browser can print now. While a page loads it can't: it would put the print off, and
 * then print whatever the page shows by that time.
 */
export async function systemPrintReady(): Promise<boolean> {
  if (document.readyState !== 'complete') {
    await new Promise<void>((resolve) => {
      window.addEventListener('load', () => setTimeout(resolve), { once: true });
      setTimeout(resolve, LOAD_MS);
    });
  }
  return document.readyState === 'complete';
}

/** Puts the ticket on the page, drawn by the time this returns. Gives back what removes it. */
function mount(ticket: PrintedTicket, paper: PaperWidth): () => void {
  const host = document.createElement('div');
  host.dataset.kitchenTicket = '';
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render([
      createElement('style', { key: 'style' }, PRINT_CSS),
      createElement(TicketPaper, { key: 'ticket', ticket, paper }),
    ]),
  );
  return () => {
    if (!host.isConnected) return;
    root.unmount();
    host.remove();
  };
}

/** Removes the ticket before, if it still stands: two never share a paper. */
let removeLast = () => {};

export async function systemPrint(ticket: PrintedTicket, paper: PaperWidth): Promise<SystemPrint> {
  if (!(await systemPrintReady())) return { result: 'not_sent', tookMs: 0, asked: false };
  removeLast();

  let begun = () => {};
  const beginning = new Promise<boolean>((resolve) => {
    begun = () => resolve(true);
  });
  window.addEventListener('beforeprint', begun, { once: true });

  const remove = mount(ticket, paper);
  removeLast = remove;
  const before = performance.now();
  try {
    window.print();
  } catch {
    // This browser can't print: it never begins.
  }
  const tookMs = performance.now() - before;
  // Chrome holds the page until the printer has the ticket. A phone's browser goes on at once and
  // draws the ticket later, so there it stays for a while.
  if (tookMs < BLOCKED_MS) setTimeout(remove, PHONE_MS);
  else remove();

  // A print the browser drops, as it does for a page that asks too often, never begins.
  const gaveUp = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), BEGIN_MS));
  const began = await Promise.race([beginning, gaveUp]);
  window.removeEventListener('beforeprint', begun);
  if (!began) remove();
  return { result: began ? 'printed' : 'not_sent', tookMs, asked: tookMs > ASKED_MS };
}
