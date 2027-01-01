import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HeldTicket } from '@/features/kitchen-tickets/printer-config';
import {
  type Runner,
  type RunnerDeps,
  type RunnerState,
  SignedOutError,
  startRunner,
} from '@/features/kitchen-tickets/runner';
import type {
  KitchenTicket,
  NextKitchenTicket,
  PrintResult,
} from '@/features/kitchen-tickets/ticket';

// The loop behind the printer page (docs/DECISIONS.md P11-24): a ticket is never lost, and never
// printed twice without the second copy saying REPRINT.

const MINUTE = 60_000;

const ticket = (id: string, again = false): KitchenTicket => ({
  id,
  number: 47,
  kind: 'order',
  status: 'printing',
  stationId: 's1',
  station: 'Tandoor',
  table: '12',
  tokenNumber: null,
  roundNumber: 2,
  movedFrom: null,
  forNumbers: [],
  note: null,
  lines: [],
  again,
  claimable: false,
  createdAt: '2027-01-02T15:12:00.000Z',
  printedAt: null,
});

// ─── The server's queue, as staff_next_ and staff_finish_kitchen_ticket keep it ──────────────

type Queued = {
  id: string;
  status: 'waiting' | 'printing' | 'printed';
  attempts: number;
  device: string | null;
  lease: number;
  queuedAt: number;
};

class Queue {
  tickets: Queued[] = [];
  reports: string[] = [];
  enabled = true;

  add(...ids: string[]) {
    for (const id of ids) {
      const queuedAt = Date.now();
      this.tickets.push({ id, status: 'waiting', attempts: 0, device: null, lease: 0, queuedAt });
    }
  }

  private open(device?: string) {
    return this.tickets.find(
      (row) =>
        row.queuedAt > Date.now() - 15 * MINUTE &&
        (row.status === 'waiting' ||
          (row.status === 'printing' && (row.lease <= Date.now() || row.device === device))),
    );
  }

  /** What the page's list shows as claimable. */
  hasWork = () => this.open() !== undefined;

  take(device: string): NextKitchenTicket {
    const row = this.enabled ? this.open(device) : undefined;
    if (!row) return { enabled: this.enabled, ticket: null };
    row.status = 'printing';
    row.attempts += 1;
    row.device = device;
    row.lease = Date.now() + 2 * MINUTE;
    return { enabled: true, ticket: ticket(row.id, row.attempts > 1) };
  }

  finish(id: string, device: string, result: PrintResult) {
    this.reports.push(`${id} ${result}`);
    const row = this.tickets.find((one) => one.id === id);
    if (!row || row.status !== 'printing' || row.device !== device) return { changed: false };
    row.status = result === 'printed' ? 'printed' : 'waiting';
    if (result === 'not_sent') row.attempts -= 1;
    return { changed: true };
  }

  statusOf = (id: string) => this.tickets.find((row) => row.id === id)?.status;
}

/** The browser's locks: whoever asks first has it until its work ends; the others wait in line. */
class Locks {
  private line: { page: object; start: () => void }[] = [];

  forPage(page: object): RunnerDeps['locks'] {
    const request = (_name: string, options: LockOptions, work: () => Promise<void>) =>
      new Promise<void>((resolve, reject) => {
        const entry = {
          page,
          start: () =>
            void work()
              .then(resolve, reject)
              .finally(() => this.leave(entry)),
        };
        options.signal?.addEventListener('abort', () => {
          if (this.line.indexOf(entry) <= 0) return;
          this.leave(entry);
          reject(new DOMException('aborted', 'AbortError'));
        });
        this.line.push(entry);
        if (this.line.length === 1) queueMicrotask(entry.start);
      });
    return { request } as unknown as RunnerDeps['locks'];
  }

  private leave(entry: (typeof this.line)[number]) {
    const at = this.line.indexOf(entry);
    if (at < 0) return;
    this.line.splice(at, 1);
    if (at === 0 && this.line[0]) queueMicrotask(this.line[0].start);
  }

  /** The page is gone, with its lock. */
  close(page: object) {
    for (const entry of this.line.filter((one) => one.page === page)) this.leave(entry);
  }
}

// ─── One page with everything working, and what a test changes ───────────────────────────────

function setUp(locks: RunnerDeps['locks'] = new Locks().forPage({})) {
  const queue = new Queue();
  const states: string[] = [];
  const store: { held: HeldTicket | null } = { held: null };
  const deps = {
    ready: vi.fn<RunnerDeps['ready']>(async () => true),
    take: vi.fn<RunnerDeps['take']>(async () => queue.take('device-a')),
    print: vi.fn<RunnerDeps['print']>(async () => 'printed'),
    finish: vi.fn<RunnerDeps['finish']>(async (id, result) => queue.finish(id, 'device-a', result)),
    held: {
      get: () => store.held,
      set: (held: HeldTicket | null) => void (store.held = held),
    },
    onChange: (state: RunnerState) =>
      void states.push(state.status === 'printing' ? `printing ${state.ticket.id}` : state.status),
    locks,
  };
  /** The tickets that were printed, a second copy with a star. */
  const paper = () => deps.print.mock.calls.map(([{ id, again }]) => (again ? `${id}*` : id));
  return { queue, states, store, deps, paper, start: () => startRunner(deps) };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
const offline = async () => {
  throw new TypeError('Failed to fetch');
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-02T15:12:00.000Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('printing by itself', () => {
  it('prints what waits, oldest first, one at a time, and reports each', async () => {
    const { queue, states, store, start, paper, deps } = setUp();
    queue.add('t1', 't2');
    let printing = 0;
    deps.print.mockImplementation(async ({ id }) => {
      expect((printing += 1)).toBe(1);
      // A reload right now must not take this one for printed, nor for never sent.
      expect(store.held).toEqual({ ticketId: id, result: 'unsure' });
      await new Promise((resolve) => setTimeout(resolve, 300));
      printing -= 1;
      return 'printed';
    });
    start();
    await pass(1);
    expect(paper()).toEqual(['t1', 't2']);
    expect(queue.reports).toEqual(['t1 printed', 't2 printed']);
    expect(states).toEqual(['checking', 'printing t1', 'printing t2', 'ready']);
    expect(store.held).toBeNull();
  });

  it('then waits until it is woken', async () => {
    const { queue, states, start, paper, deps } = setUp();
    const runner = start();
    await pass(300);
    expect(states).toEqual(['checking', 'ready']);
    expect(deps.take).toHaveBeenCalledTimes(1);

    queue.add('t1');
    runner.wake();
    await settle();
    expect(paper()).toEqual(['t1']);
    expect(states.at(-1)).toBe('ready');
  });

  it('doesn’t miss a ticket that comes while it asks for one', async () => {
    const { queue, start, paper, deps } = setUp();
    const nothing = Promise.withResolvers<NextKitchenTicket>();
    deps.take.mockReturnValueOnce(nothing.promise);
    const runner = start();
    await settle();
    queue.add('t1');
    runner.wake();
    nothing.resolve({ enabled: true, ticket: null });
    await settle();
    expect(paper()).toEqual(['t1']);
  });

  it('says so when tickets are turned off, and goes on when they are back', async () => {
    const { queue, states, start, paper } = setUp();
    queue.enabled = false;
    const runner = start();
    await settle();
    expect(states.at(-1)).toBe('off');
    queue.enabled = true;
    queue.add('t1');
    runner.wake();
    await settle();
    expect(paper()).toEqual(['t1']);
  });
});

describe('a printer that doesn’t work', () => {
  it('gets no ticket while it is off, and is asked after 3, 6, 12 and then every 30 seconds', async () => {
    const { queue, states, start, paper, deps } = setUp();
    queue.add('t1');
    deps.ready.mockResolvedValue(false);
    const runner = start();
    const asked: number[] = [];
    for (let second = 0; second <= 85; second += 1) {
      const before = deps.ready.mock.calls.length;
      await pass(second === 0 ? 0 : 1);
      // News about tickets doesn't bring the printer back.
      runner.wake();
      if (deps.ready.mock.calls.length > before) asked.push(second);
    }
    expect(asked).toEqual([0, 3, 9, 21, 51, 81]);
    expect(deps.take).not.toHaveBeenCalled();
    expect(queue.statusOf('t1')).toBe('waiting');
    expect(new Set(states)).toEqual(new Set(['checking', 'printer-problem']));

    deps.ready.mockResolvedValue(true);
    await pass(30);
    expect(paper()).toEqual(['t1']);
    expect(states.at(-1)).toBe('ready');
  });

  it('is asked at once after Try now, and the waits start again at 3 seconds', async () => {
    const { queue, states, start, paper, deps } = setUp();
    queue.add('t1');
    deps.ready.mockRejectedValue(new Error('gone'));
    const runner = start();
    await pass(21);
    expect(deps.ready).toHaveBeenCalledTimes(4);
    runner.tryNow();
    await settle();
    expect(deps.ready).toHaveBeenCalledTimes(5);
    expect(states.slice(-2)).toEqual(['checking', 'printer-problem']);
    deps.ready.mockResolvedValue(true);
    await pass(3);
    expect(paper()).toEqual(['t1']);
  });

  it('stops half way: the ticket goes back and the next copy says REPRINT', async () => {
    const { queue, states, start, paper, deps } = setUp();
    queue.add('t1', 't2');
    deps.print.mockResolvedValueOnce('unsure');
    start();
    await settle();
    expect(queue.reports).toEqual(['t1 unsure']);
    expect(queue.statusOf('t1')).toBe('waiting');
    expect(states.at(-1)).toBe('printer-problem');
    await pass(2.9);
    expect(paper()).toEqual(['t1']);
    await pass(0.1);
    expect(paper()).toEqual(['t1', 't1*', 't2']);
  });

  it('never got it: the next copy is the first one', async () => {
    const { queue, start, paper, deps } = setUp();
    queue.add('t1');
    deps.print.mockResolvedValueOnce('not_sent');
    start();
    await pass(3);
    expect(queue.reports).toEqual(['t1 not_sent', 't1 printed']);
    expect(paper()).toEqual(['t1', 't1']);
  });

  it('breaks off again and again: the waits get longer', async () => {
    const { queue, start, paper, deps } = setUp();
    queue.add('t1');
    deps.print.mockImplementation(async () => {
      throw new Error('broken');
    });
    start();
    await pass(51);
    // At 0, 3, 9, 21 and 51 seconds.
    expect(paper()).toEqual(['t1', 't1*', 't1*', 't1*', 't1*']);
    deps.print.mockResolvedValue('printed');
    await pass(30);
    expect(queue.statusOf('t1')).toBe('printed');
  });
});

describe('a server that can’t be reached', () => {
  it('hears of a printed ticket before another is taken, however long that takes', async () => {
    const { queue, states, store, start, paper, deps } = setUp();
    queue.add('t1', 't2');
    deps.finish.mockImplementation(offline);
    start();
    await pass(50);
    expect(paper()).toEqual(['t1']);
    expect(states.at(-1)).toBe('offline');
    expect(store.held).toEqual({ ticketId: 't1', result: 'printed' });
    // At 0, 3, 9 and 21 seconds.
    expect(deps.finish).toHaveBeenCalledTimes(4);

    deps.finish.mockImplementation(async (id, result) => queue.finish(id, 'device-a', result));
    await pass(1);
    expect(paper()).toEqual(['t1', 't2']);
    expect(queue.reports).toEqual(['t1 printed', 't2 printed']);
  });

  it('is asked again after a while, and at once when the page hears from it', async () => {
    const { queue, states, start, paper, deps } = setUp();
    queue.add('t1');
    deps.take.mockImplementation(offline);
    const runner = start();
    await pass(21);
    expect(states.at(-1)).toBe('offline');
    expect(deps.take).toHaveBeenCalledTimes(4);
    deps.take.mockImplementation(async () => queue.take('device-a'));
    runner.wake();
    await settle();
    expect(paper()).toEqual(['t1']);
  });

  it('counts as silent after 20 seconds, and the ticket it may have given comes again', async () => {
    const { queue, states, start, paper, deps } = setUp();
    queue.add('t1');
    let signal: AbortSignal | undefined;
    deps.take.mockImplementationOnce((given) => {
      signal = given;
      queue.take('device-a');
      return new Promise(() => {});
    });
    start();
    await pass(19);
    expect(states).toEqual(['checking']);
    expect(signal!.aborted).toBe(false);
    await pass(1);
    expect(signal!.aborted).toBe(true);
    expect(states.at(-1)).toBe('offline');
    await pass(3);
    // It can't know that the first one never printed.
    expect(paper()).toEqual(['t1*']);
  });

  it('says when nobody is logged in any more', async () => {
    const { states, start, deps } = setUp();
    deps.take.mockRejectedValue(new SignedOutError());
    start();
    await settle();
    expect(states.at(-1)).toBe('signed-out');
  });
});

describe('a reload', () => {
  it.each([
    ['before the printer got the ticket', 'not_sent', ['t1', 't2']],
    ['in the middle of a print', 'unsure', ['t1*', 't2']],
    ['after the print, before the server knew', 'printed', ['t2']],
  ] as const)('%s', async (_, result, expected) => {
    const { queue, store, start, paper, deps } = setUp();
    queue.add('t1', 't2');
    // The page before this one had taken it.
    queue.take('device-a');
    store.held = { ticketId: 't1', result };
    start();
    await settle();
    expect(deps.finish.mock.calls[0]!.slice(0, 2)).toEqual(['t1', result]);
    expect(paper()).toEqual(expected);
    expect(store.held).toBeNull();
  });

  it('goes on reporting when the server was away both times', async () => {
    const { queue, store, start, paper, deps } = setUp();
    queue.add('t1');
    queue.take('device-a');
    store.held = { ticketId: 't1', result: 'printed' };
    deps.finish.mockImplementationOnce(offline).mockImplementationOnce(offline);
    start();
    await pass(9);
    expect(queue.statusOf('t1')).toBe('printed');
    expect(paper()).toEqual([]);
  });
});

describe('more than one', () => {
  it('tab: only the first prints, and the second takes over when it closes', async () => {
    const locks = new Locks();
    const [one, two] = [{}, {}];
    const [first, second] = [setUp(locks.forPage(one)), setUp(locks.forPage(two))];
    // One device to the server, so one queue.
    second.deps.take = first.deps.take;
    second.deps.finish = first.deps.finish;
    first.start();
    second.start();
    await pass(1);
    expect(first.states).toEqual(['checking', 'ready']);
    expect(second.states).toEqual(['elsewhere']);
    expect(second.deps.ready).not.toHaveBeenCalled();

    first.queue.add('t1');
    locks.close(one);
    await settle();
    expect(second.paper()).toEqual(['t1']);
    expect(second.states).toEqual(['elsewhere', 'checking', 'printing t1', 'ready']);
  });

  it('tab: a start right after a stop doesn’t say that another tab prints', async () => {
    const page = setUp();
    const runner = page.start();
    await settle();
    void runner.stop();
    page.start();
    await pass(2);
    expect(page.states).toEqual(['checking', 'ready', 'checking', 'ready']);
  });

  it('device: a ticket another one took over in the meantime is left to it', async () => {
    const { queue, start, paper, deps } = setUp();
    queue.add('t1', 't2');
    // The print window stays open for three minutes, and the other device doesn't wait.
    deps.print.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3 * MINUTE));
      return 'printed';
    });
    start();
    await pass(150);
    expect(queue.take('device-b').ticket).toMatchObject({ id: 't1', again: true });
    await pass(30);
    expect(queue.reports).toEqual(['t1 printed', 't2 printed']);
    expect(queue.statusOf('t1')).toBe('printing');
    expect(paper()).toEqual(['t1', 't2']);
  });

  it('device: a ticket that arrives after the computer slept isn’t printed here', async () => {
    const { queue, start, paper, deps } = setUp();
    queue.add('t1');
    deps.take.mockImplementationOnce(async () => {
      const taken = queue.take('device-a');
      vi.setSystemTime(Date.now() + 10 * MINUTE);
      queue.take('device-b');
      queue.finish('t1', 'device-b', 'printed');
      return taken;
    });
    start();
    await settle();
    expect(paper()).toEqual([]);
    expect(queue.reports).toEqual(['t1 printed', 't1 not_sent']);
    expect(queue.statusOf('t1')).toBe('printed');
  });
});

describe('stopping', () => {
  it('finishes the ticket in hand, tells the server, and says nothing more', async () => {
    const { queue, states, store, start, paper, deps } = setUp();
    queue.add('t1', 't2');
    deps.print.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return 'printed';
    });
    const runner = start();
    await settle();
    const stopped = vi.fn();
    void runner.stop().then(stopped);
    await settle();
    expect(stopped).not.toHaveBeenCalled();
    await pass(1);
    expect(stopped).toHaveBeenCalled();
    expect(queue.reports).toEqual(['t1 printed']);
    expect(store.held).toBeNull();
    expect(paper()).toEqual(['t1']);
    expect(states).toEqual(['checking', 'printing t1']);
  });

  it('ends a wait at once, whatever it waits for', async () => {
    for (const wait of ['work', 'the printer', 'the server']) {
      const { start, deps } = setUp();
      if (wait === 'the printer') deps.ready.mockResolvedValue(false);
      if (wait === 'the server') deps.take.mockImplementation(offline);
      const runner = start();
      await settle();
      await expect(runner.stop()).resolves.toBeUndefined();
    }
  });

  it('gives a ticket back that came while it stopped', async () => {
    const { queue, start, paper, deps } = setUp();
    queue.add('t1');
    deps.take.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return queue.take('device-a');
    });
    const runner = start();
    await settle();
    const stopped = runner.stop();
    await pass(1);
    await stopped;
    expect(paper()).toEqual([]);
    expect(queue.tickets[0]).toMatchObject({ status: 'waiting', attempts: 0 });
  });

  it('keeps the note when the server can’t be told, for the next start', async () => {
    const { queue, store, start, deps } = setUp();
    queue.add('t1');
    deps.finish.mockImplementation(offline);
    const runner = start();
    await settle();
    await runner.stop();
    expect(store.held).toEqual({ ticketId: 't1', result: 'printed' });
  });
});

it('doesn’t empty the roll when the server never takes the report', async () => {
  const { queue, start, paper, deps } = setUp();
  queue.add('t1');
  deps.finish.mockResolvedValue({ changed: false });
  const runner: Runner = start();
  for (let second = 0; second < 120; second += 1) {
    await pass(1);
    runner.wake();
  }
  // Twice at once, then after 3, 6, 12 and every 30 seconds.
  expect(paper()).toHaveLength(8);
});

it('prints a ticket again right away when a person asks for it', async () => {
  const { queue, start, paper } = setUp();
  queue.add('t1');
  const runner = start();
  await settle();
  queue.tickets[0]!.status = 'waiting';
  runner.wake();
  await settle();
  expect(paper()).toEqual(['t1', 't1*']);
});

// ─── Everything going wrong at once ─────────────────────────────────────────────────────────

/** The same random numbers for the same seed. */
function dice(seed: number) {
  let state = seed;
  return (chance: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 < chance;
  };
}

describe('with crashes, lost answers and failing printers', () => {
  it.each(Array.from({ length: 60 }, (_, seed) => seed + 1))(
    'keeps both promises (%i)',
    async (seed) => {
      const roll = dice(seed);
      const queue = new Queue();
      const copies: { id: string; again: boolean; whole: boolean }[] = [];
      let trouble = true;
      const often = (chance: number) => trouble && roll(chance);
      const pause = () => new Promise((resolve) => setTimeout(resolve, roll(0.5) ? 200 : 1500));

      /** A computer: what it stores and its locks outlive its pages. */
      const computer = (name: string) => {
        const store: { held: HeldTicket | null } = { held: null };
        const locks = new Locks();
        const pages: { close: () => void }[] = [];
        const open = () => {
          const self = {};
          let alive = true;
          /** A closed page hears nothing and does nothing any more. */
          const here = <T>(work: () => Promise<T>) =>
            new Promise<T>((resolve, reject) => {
              if (!alive) return;
              work().then(
                (value) => alive && resolve(value),
                (error: unknown) => alive && reject(error as Error),
              );
            });
          const request = <T>(answer: () => T) =>
            here(async () => {
              await pause();
              if (often(0.15)) throw new TypeError('Failed to fetch');
              const value = answer();
              // The server did it, but this page never hears.
              if (often(0.15)) return new Promise<T>(() => {});
              return value;
            });
          const runner = startRunner({
            ready: () => here(async () => !often(0.2)),
            take: () => request(() => queue.take(name)),
            finish: (id, result) => request(() => queue.finish(id, name, result)),
            print: ({ id, again }) =>
              here(async () => {
                if (often(0.1)) return 'not_sent';
                const copy = { id, again, whole: false };
                copies.push(copy);
                await pause();
                if (often(0.1)) return 'unsure';
                copy.whole = alive || roll(0.5);
                return often(0.1) ? 'unsure' : 'printed';
              }),
            held: {
              get: () => store.held,
              set: (held) => {
                if (alive) store.held = held;
              },
            },
            onChange: () => {},
            locks: locks.forPage(self),
          });
          const list = setInterval(() => {
            if (alive && queue.hasWork()) runner.wake();
          }, 30_000);
          pages.push({
            close: () => {
              alive = false;
              clearInterval(list);
              locks.close(self);
            },
          });
        };
        return { open, pages };
      };

      const [kitchen, bar] = [computer('device-a'), computer('device-b')];
      kitchen.open();
      // Another tab of the same computer.
      kitchen.open();
      if (roll(0.5)) bar.open();
      for (let second = 0; second < 5 * 60; second += 5) {
        if (second < 120 && roll(0.3)) queue.add(`t${second}`);
        if (roll(0.1)) {
          // The page that prints reloads, or crashes, at any moment.
          kitchen.pages.shift()!.close();
          kitchen.open();
        }
        await pass(5);
      }
      trouble = false;
      await pass(6 * 60);

      for (const { id, status } of queue.tickets) {
        const own = copies.filter((copy) => copy.id === id);
        expect(status, id).toBe('printed');
        expect(
          own.some((copy) => copy.whole),
          `${id} is whole on paper`,
        ).toBe(true);
        for (const copy of own.slice(1)) expect(copy.again, `${id} says REPRINT`).toBe(true);
      }
      for (const page of [...kitchen.pages, ...bar.pages]) page.close();
    },
  );
});
