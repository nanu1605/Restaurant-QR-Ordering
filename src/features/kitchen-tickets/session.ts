import { createClient } from '@/lib/supabase/browser';

import { printedTicket, type PrintedTicket, testTicket } from './paper';
import { heldTicket, type PrinterConfig } from './printer-config';
import { isPrinterReady, printTicket, releasePrinter, whenPrinterIsLost } from './printers';
import { finishTicket, takeTicket } from './queue';
import { type Runner, type RunnerState, startRunner } from './runner';
import type { PrintResult } from './ticket';

/**
 * Printing in this tab, as long as the page shows it (docs/DECISIONS.md P11-24): the runner with this
 * device's printer and the server's queue. A component reads it with useSyncExternalStore; the
 * first one to look starts the printing, and when the last one is gone it stops after the ticket in
 * hand.
 */

export type Printing = {
  state: RunnerState;
  /** The last ticket waited for someone to press Print (printers.ts). */
  asked: boolean;
};

export type PrinterSession = {
  subscribe: (listener: () => void) => () => void;
  /** The same object until something changes. */
  get: () => Printing;
  /** There may be something to print. */
  wake: () => void;
  /** Look for the printer and the server right now. */
  tryNow: () => void;
  /** Prints a sample, for a station's name. */
  test: (station: string) => Promise<PrintResult>;
};

const NOT_STARTED: Printing = { state: { status: 'checking' }, asked: false };

/** In place of a session while nothing is to print here. */
export const NO_SESSION: PrinterSession = {
  subscribe: () => () => {},
  get: () => NOT_STARTED,
  wake: () => {},
  tryNow: () => {},
  test: async () => 'not_sent',
};

/**
 * Ends once this tab's last runner has, with its printer let go. The next one waits for it, so that
 * leaving the page and coming straight back never leaves two.
 */
let ended: Promise<unknown> = Promise.resolve();

export function printerSession(config: PrinterConfig, timezone: string): PrinterSession {
  const { deviceId, method, paper, stationIds } = config;
  const listeners = new Set<() => void>();
  let printing = NOT_STARTED;
  let runner: Runner | null = null;
  let stop = () => {};

  function change(next: Partial<Printing>) {
    printing = { ...printing, ...next };
    for (const listener of listeners) listener();
  }

  async function print(ticket: PrintedTicket): Promise<PrintResult> {
    const { result, asked } = await printTicket(method, ticket, paper);
    change({ asked });
    return result;
  }

  function start() {
    let over = false;
    const begun = ended.then(() => {
      if (over) return;
      whenPrinterIsLost(() => runner?.wake());
      runner = startRunner({
        ready: () => isPrinterReady(method),
        take: (signal) => takeTicket(createClient(), deviceId, { stationIds }, signal),
        print: (ticket) => print(printedTicket(ticket, timezone)),
        finish: (ticketId, result, signal) =>
          finishTicket(createClient(), deviceId, ticketId, result, signal),
        held: heldTicket,
        onChange: (state) => change({ state }),
      });
    });
    return () => {
      over = true;
      // Whatever goes wrong here must not keep the next runner from starting.
      ended = begun
        .then(() => {
          const last = runner;
          runner = null;
          return last?.stop();
        })
        .catch(() => {})
        .then(releasePrinter);
    };
  }

  return {
    subscribe(listener) {
      if (listeners.size === 0) stop = start();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    get: () => printing,
    wake: () => runner?.wake(),
    tryNow: () => runner?.tryNow(),
    test: (station) => print(testTicket(station, timezone)),
  };
}
