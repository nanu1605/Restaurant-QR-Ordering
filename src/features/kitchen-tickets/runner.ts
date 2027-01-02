import type { HeldTicket } from './printer-config';
import type { KitchenTicket, NextKitchenTicket, PrintResult } from './ticket';

/**
 * Prints kitchen tickets by themselves, one at a time (docs/DECISIONS.md P11-24): take the next one
 * from the server, print it, tell the server how it ended. The page hands in those steps, so there
 * is no browser in here but the lock.
 *
 * A ticket is never lost, and never printed twice without the second copy saying REPRINT:
 * - What to report about the ticket in hand is noted on the device before each step, and reported
 *   before another one is taken, also after a reload. Until the server answers it is tried again.
 * - The printer is checked first, so no ticket is taken and given back while it is off.
 * - Only one tab runs at a time. To the server two tabs are one device, and it would give both of
 *   them the same ticket.
 * - A ticket that took long to arrive, because the computer slept, goes back unprinted: its time on
 *   this device may be over, and another may be printing it.
 */

/** What the page shows. */
export type RunnerState =
  /** Looking for the printer, after the start or Try now. */
  | { status: 'checking' }
  /** Nothing to print right now. */
  | { status: 'ready' }
  | { status: 'printing'; ticket: KitchenTicket }
  /** The printer is off, out of reach or stopped half way. Tickets wait on the server. */
  | { status: 'printer-problem' }
  /** The server can't be reached. */
  | { status: 'offline' }
  | { status: 'signed-out' }
  /** Tickets were turned off, or left the plan. */
  | { status: 'off' }
  /** Another tab prints; this one takes over when that one closes. */
  | { status: 'elsewhere' };

/** To be thrown by `take` and `finish` when nobody is logged in any more. */
export class SignedOutError extends Error {}

export type RunnerDeps = {
  /** Whether the printer is there. */
  ready: () => Promise<boolean>;
  /** The next ticket for this device (staff_next_kitchen_ticket). Throws when there is no answer. */
  take: (signal: AbortSignal) => Promise<NextKitchenTicket>;
  print: (ticket: KitchenTicket) => Promise<PrintResult>;
  /**
   * Tells the server how it ended (staff_finish_kitchen_ticket). Throws only when there is no
   * answer. Any answer is one, also that the ticket is someone else's by now or gone: a refusal
   * that was thrown would be sent again and again, and nothing else would print.
   */
  finish: (ticketId: string, result: PrintResult, signal: AbortSignal) => Promise<unknown>;
  /** Keeps the ticket in hand through a reload (printer-config.ts). */
  held: { get: () => HeldTicket | null; set: (held: HeldTicket | null) => void };
  onChange: (state: RunnerState) => void;
  /** The browser's locks, where it has them. */
  locks?: Pick<LockManager, 'request'>;
};

export type Runner = {
  /** There may be something to print: call it whenever the list shows a ticket that is claimable. */
  wake: () => void;
  /** Ends any waiting: for the Try now button, and when the network is back. */
  tryNow: () => void;
  /** Ends after the ticket in hand, when another runner may start. It reports nothing more. */
  stop: () => Promise<void>;
};

const LOCK = 'tableorder:kitchen-printer';
const LOCK_MS = 500;
/** Between tries: 3, 6, 12, then every 30 seconds. */
const WAITS_MS = [3_000, 6_000, 12_000, 30_000];
const ANSWER_MS = 20_000;
/** A ticket older than this isn't started: the server leaves it with a device for two minutes. */
const FRESH_MS = 30_000;

const waitAfter = (tries: number) => WAITS_MS[Math.min(tries, WAITS_MS.length - 1)];

/** An answer that takes too long counts as none: a connection that died in the night never ends. */
export async function answer<T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('No answer in time.'));
      abort.abort();
    }, ANSWER_MS);
  });
  try {
    return await Promise.race([ask(abort.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

export function startRunner(deps: RunnerDeps): Runner {
  const stopping = new AbortController();
  const fails = { server: 0, printer: 0 };
  /** What the loop waits for, and what ends that. */
  let pausing: { on: 'work' | 'server' | 'printer'; end: () => void } | null = null;
  /** Something came up since the last look at the queue. */
  let news = false;
  let checking = false;
  let broke = false;
  let held: HeldTicket | null = null;
  /** The ticket printed last, and how many times in a row. */
  let printed = { id: '', times: 0 };

  const show = (state: RunnerState) => {
    if (!stopping.signal.aborted) deps.onChange(state);
  };

  function pause(on: 'work' | 'server' | 'printer', ms?: number): Promise<void> {
    if (stopping.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        pausing = null;
        resolve();
      };
      const timer = ms === undefined ? undefined : setTimeout(end, ms);
      pausing = { on, end };
    });
  }

  async function failed(what: 'server' | 'printer', state: RunnerState) {
    show(state);
    const wait = waitAfter(fails[what]);
    fails[what] += 1;
    await pause(what, wait);
  }

  function hold(next: HeldTicket | null) {
    held = next;
    deps.held.set(next);
  }

  async function isReady(): Promise<boolean> {
    try {
      return await deps.ready();
    } catch {
      return false;
    }
  }

  async function print(ticket: KitchenTicket): Promise<PrintResult> {
    try {
      return await deps.print(ticket);
    } catch {
      return 'unsure';
    }
  }

  /** One round; whatever it throws is a server that didn't answer. */
  async function round() {
    if (held) {
      const { ticketId, result } = held;
      await answer((signal) => deps.finish(ticketId, result, signal));
      fails.server = 0;
      hold(null);
    }
    if (stopping.signal.aborted) return;
    if (broke) {
      broke = false;
      await failed('printer', { status: 'printer-problem' });
      return;
    }

    if (checking) show({ status: 'checking' });
    checking = false;
    if (!(await isReady())) {
      await failed('printer', { status: 'printer-problem' });
      return;
    }
    if (stopping.signal.aborted) return;

    news = false;
    const asked = Date.now();
    const { enabled, ticket } = await answer(deps.take);
    fails.server = 0;
    if (!ticket) {
      fails.printer = 0;
      show({ status: enabled ? 'ready' : 'off' });
      if (!news) await pause('work');
      return;
    }

    hold({ ticketId: ticket.id, result: 'not_sent' });
    if (Date.now() - asked > FRESH_MS) return;
    const again = ticket.id === printed.id ? printed.times : 0;
    // Print again brings a ticket straight back once. More is a server that doesn't take the
    // report, and without a wait that would print until the roll is empty.
    if (again > 1) await pause('printer', waitAfter(again - 2));
    if (stopping.signal.aborted) return;
    show({ status: 'printing', ticket });
    hold({ ticketId: ticket.id, result: 'unsure' });
    const result = await print(ticket);
    hold({ ticketId: ticket.id, result });
    if (result === 'printed') {
      fails.printer = 0;
      printed = { id: ticket.id, times: again + 1 };
    } else {
      broke = true;
      show({ status: 'printer-problem' });
    }
  }

  async function run() {
    held = deps.held.get();
    checking = true;
    while (!stopping.signal.aborted || held) {
      try {
        await round();
      } catch (error) {
        // Stopped without an answer: the note stays on the device for the next start.
        if (stopping.signal.aborted) return;
        const signedOut = error instanceof SignedOutError;
        await failed('server', { status: signedOut ? 'signed-out' : 'offline' });
      }
    }
  }

  /** Runs once no other tab does. Without locks (a page that isn't https) there is no telling. */
  async function alone() {
    const locks = deps.locks ?? globalThis.navigator?.locks;
    if (!locks) return run();
    const notice = setTimeout(() => show({ status: 'elsewhere' }), LOCK_MS);
    try {
      await locks.request(LOCK, { signal: stopping.signal }, () => {
        clearTimeout(notice);
        return run();
      });
    } catch (error) {
      // Stopped while it waited for the other tab.
      if (!stopping.signal.aborted) throw error;
    } finally {
      clearTimeout(notice);
    }
  }

  const done = alone();
  return {
    wake() {
      news = true;
      if (pausing?.on !== 'printer') pausing?.end();
    },
    tryNow() {
      news = true;
      checking = true;
      broke = false;
      fails.server = 0;
      fails.printer = 0;
      pausing?.end();
    },
    stop() {
      stopping.abort();
      pausing?.end();
      return done;
    },
  };
}
