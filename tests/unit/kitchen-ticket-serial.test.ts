import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { escposTicket, LONGEST_COMMAND, RESET } from '@/features/kitchen-tickets/escpos';
import { testTicket } from '@/features/kitchen-tickets/paper';
import {
  browserSerial,
  type SerialLike,
  type SerialPortLike,
  SerialPrinter,
} from '@/features/kitchen-tickets/serial-printer';

// A Bluetooth printer over Web Serial (docs/DECISIONS.md P11-24), against a port that behaves as
// Chrome's does: a new stream after each one that ends, none once a write failed, and no closing
// while a stream is in use.

class FakePort implements SerialPortLike {
  /** What reached the printer. */
  received: number[] = [];
  pieces: number[] = [];
  opens = 0;
  closes = 0;
  isOpen = false;

  switchedOn = true;
  /** open() waits for this. */
  opening: Promise<void> = Promise.resolve();
  /** From this many bytes on, a write fails, or is never answered. */
  failsAt = Infinity;
  hangsAt = Infinity;
  /** From this many bytes on, they were taken but never leave, so the stream doesn't end. */
  stuckAt = Infinity;
  /** How long the printer takes for one piece. */
  pieceMs = 0;

  private pending = false;
  private broken = false;
  private out: WritableStream<Uint8Array> | null = null;
  private in: ReadableStream<Uint8Array> | null = null;
  private answers: ReadableStreamDefaultController<Uint8Array> | null = null;

  async open() {
    if (this.isOpen || this.pending) throw new DOMException('in use', 'InvalidStateError');
    this.opens += 1;
    this.pending = true;
    await this.opening.finally(() => (this.pending = false));
    if (!this.switchedOn) throw new DOMException('Failed to open serial port.', 'NetworkError');
    this.isOpen = true;
  }

  async close() {
    if (!this.isOpen) throw new DOMException('The port is already closed.', 'InvalidStateError');
    if (this.out?.locked || this.in?.locked) throw new TypeError('Cannot cancel a locked stream');
    this.closes += 1;
    this.isOpen = false;
    this.broken = false;
    this.out = this.in = this.answers = null;
  }

  forget = vi.fn(async () => {});

  get writable() {
    if (!this.isOpen || this.broken) return null;
    this.out ??= new WritableStream({
      write: async (piece) => {
        if (this.pieceMs > 0) await new Promise((resolve) => setTimeout(resolve, this.pieceMs));
        if (!this.switchedOn || this.received.length + piece.length > this.failsAt) {
          this.broken = true;
          this.out = null;
          throw new DOMException('The device has been lost.', 'NetworkError');
        }
        if (this.received.length + piece.length > this.hangsAt) return new Promise(() => {});
        this.pieces.push(piece.length);
        this.received.push(...piece);
      },
      close: async () => {
        if (this.received.length >= this.stuckAt) return new Promise(() => {});
        this.out = null;
      },
      abort: () => {
        this.out = null;
      },
    });
    return this.out;
  }

  get readable() {
    if (!this.isOpen) return null;
    this.in ??= new ReadableStream({ start: (controller) => void (this.answers = controller) });
    return this.in;
  }

  /** The connection drops and the browser notices. */
  vanish() {
    this.switchedOn = false;
    this.answers!.error(new DOMException('The device has been lost.', 'NetworkError'));
  }
}

const serialWith = (...ports: FakePort[]) => ({
  getPorts: vi.fn(async (): Promise<SerialPortLike[]> => ports),
  requestPort: vi.fn(async (): Promise<SerialPortLike> => ports.at(-1)!),
});

/** Only a ticket's own bytes: every check before one starts with a reset. */
const reset = Array.from(RESET);
const ticket = (length = 600, first = 65) =>
  Uint8Array.from({ length }, (_, at) => first + (at % 20));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a printer that works', () => {
  it('is opened once and prints ticket after ticket', async () => {
    const port = new FakePort();
    const printer = new SerialPrinter(serialWith(port));
    await expect(printer.ready()).resolves.toBe(true);
    await expect(printer.print(ticket())).resolves.toBe('printed');
    await expect(printer.print(ticket(10, 97))).resolves.toBe('printed');
    expect(port.received).toEqual([...reset, ...reset, ...ticket(), ...reset, ...ticket(10, 97)]);
    expect([port.opens, port.closes]).toEqual([1, 0]);
  });

  it('gets small pieces', async () => {
    const port = new FakePort();
    const bytes = escposTicket(testTicket('Tandoor', 'Asia/Kolkata'), '80mm', {
      measure: (text, size) => text.length * size * 0.5,
      paint: (width, height) => new Uint8Array((width / 8) * height).fill(0xff),
    });
    await new SerialPrinter(serialWith(port)).print(bytes);
    expect(bytes.length).toBeGreaterThan(2000);
    expect(port.received.slice(reset.length)).toEqual(Array.from(bytes));
    expect(Math.max(...port.pieces)).toBeLessThanOrEqual(256);
  });

  it('never mixes two tickets', async () => {
    const port = new FakePort();
    port.pieceMs = 10;
    const printer = new SerialPrinter(serialWith(port));
    const both = Promise.all([printer.print(ticket(600, 65)), printer.print(ticket(600, 97))]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(both).resolves.toEqual(['printed', 'printed']);
    expect(port.received).toEqual([...reset, ...ticket(600, 65), ...reset, ...ticket(600, 97)]);
  });

  it('is let go when the page is left, and opened again after', async () => {
    const port = new FakePort();
    const printer = new SerialPrinter(serialWith(port));
    await printer.ready();
    await printer.close();
    expect(port.isOpen).toBe(false);
    await expect(printer.ready()).resolves.toBe(true);
    expect(port.opens).toBe(2);
  });
});

describe('a printer that is off or out of reach', () => {
  it('isn’t ready, and gets no ticket, until it is back', async () => {
    const port = new FakePort();
    port.switchedOn = false;
    const printer = new SerialPrinter(serialWith(port));
    await expect(printer.ready()).resolves.toBe(false);
    await expect(printer.print(ticket())).resolves.toBe('not_sent');
    expect(port.received).toEqual([]);

    port.switchedOn = true;
    await expect(printer.print(ticket())).resolves.toBe('printed');
  });

  it('doesn’t hold the page up when it never answers, and is used once it does', async () => {
    const port = new FakePort();
    let answer = () => {};
    port.opening = new Promise((resolve) => (answer = resolve));
    const printer = new SerialPrinter(serialWith(port));
    for (let tries = 0; tries < 2; tries += 1) {
      const ready = printer.ready();
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(ready).resolves.toBe(false);
    }
    // The browser refuses a second open() while the first goes on.
    expect(port.opens).toBe(1);

    answer();
    await vi.advanceTimersByTimeAsync(0);
    await expect(printer.print(ticket())).resolves.toBe('printed');
    expect(port.opens).toBe(1);
  });

  it('is noticed while nothing prints, where the browser notices', async () => {
    const port = new FakePort();
    const lost = vi.fn();
    const printer = new SerialPrinter(serialWith(port), lost);
    await printer.ready();
    expect(lost).not.toHaveBeenCalled();
    port.vanish();
    await vi.advanceTimersByTimeAsync(0);
    expect(lost).toHaveBeenCalledTimes(1);
    await expect(printer.ready()).resolves.toBe(false);

    port.switchedOn = true;
    await expect(printer.ready()).resolves.toBe(true);
    expect(port.opens).toBe(3);
    // Closing it ourselves is no loss.
    await printer.close();
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it('is opened afresh when an open connection turns out to be dead', async () => {
    const port = new FakePort();
    const printer = new SerialPrinter(serialWith(port));
    await printer.print(ticket(10));
    // Off and on again in the meantime: the old connection takes nothing any more.
    port.failsAt = port.received.length;
    const opened = port.open.bind(port);
    port.open = async () => {
      port.failsAt = Infinity;
      return opened();
    };
    await expect(printer.ready()).resolves.toBe(true);
    expect([port.opens, port.closes]).toEqual([2, 1]);
  });
});

describe('a ticket that breaks off', () => {
  it('may be on paper in part, and the next one starts on a fresh connection', async () => {
    const port = new FakePort();
    port.failsAt = 300;
    const printer = new SerialPrinter(serialWith(port));
    await expect(printer.print(ticket(600))).resolves.toBe('unsure');
    expect(port.isOpen).toBe(false);

    port.failsAt = Infinity;
    port.received = [];
    await expect(printer.print(ticket(600))).resolves.toBe('printed');
    // Zeros first: had the rest of a picture been missing, they would be taken for it.
    const zeros = Array<number>(600).fill(0);
    expect(port.received).toEqual([...reset, ...zeros, ...ticket(600)]);
    expect(port.opens).toBe(2);

    // Only once.
    port.received = [];
    await printer.print(ticket(10));
    expect(port.received).toEqual([...reset, ...ticket(10)]);
  });

  it('is made up for with as much as the longest picture strip, and not more', async () => {
    const port = new FakePort();
    port.failsAt = 9_000;
    const printer = new SerialPrinter(serialWith(port));
    await expect(printer.print(ticket(20_000))).resolves.toBe('unsure');
    port.failsAt = Infinity;
    port.received = [];
    await printer.print(ticket(10));
    expect(port.received.filter((byte) => byte === 0)).toHaveLength(LONGEST_COMMAND);
  });

  it.each([
    ['half way', 'hangsAt'],
    ['with the last bytes', 'stuckAt'],
  ] as const)('ends the wait for a printer that stopped answering %s', async (_, where) => {
    const port = new FakePort();
    const printer = new SerialPrinter(serialWith(port));
    await printer.ready();
    port[where] = 300;
    const ended = vi.fn();
    const result = printer.print(ticket(600)).finally(ended);
    await vi.advanceTimersByTimeAsync(7_900);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toBe('unsure');
    expect(port.isOpen).toBe(false);

    port[where] = Infinity;
    await expect(printer.print(ticket(600))).resolves.toBe('printed');
  });

  it('gives up on a printer that takes minutes', async () => {
    const port = new FakePort();
    port.pieceMs = 5_000;
    const printer = new SerialPrinter(serialWith(port));
    const result = printer.print(ticket(5_000));
    await vi.advanceTimersByTimeAsync(70_000);
    await expect(result).resolves.toBe('unsure');
  });

  it('isn’t sure of a ticket whose printer went away while the bytes were taken', async () => {
    const port = new FakePort();
    const printer = new SerialPrinter(serialWith(port));
    await printer.ready();
    port.pieceMs = 10;
    const result = printer.print(ticket(600));
    await vi.advanceTimersByTimeAsync(25);
    port.vanish();
    port.switchedOn = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe('unsure');
  });
});

describe('choosing a printer', () => {
  it('asks the browser, and forgets the others so that a reload finds this one', async () => {
    const [old, chosen] = [new FakePort(), new FakePort()];
    const serial = serialWith(old, chosen);
    const printer = new SerialPrinter(serial);
    await printer.ready();
    expect(old.isOpen).toBe(true);
    await expect(printer.choose()).resolves.toBe(true);
    expect(old.isOpen).toBe(false);
    expect(old.forget).toHaveBeenCalledTimes(1);
    expect(chosen.forget).not.toHaveBeenCalled();
    await expect(printer.print(ticket(10))).resolves.toBe('printed');
    expect(chosen.received).toEqual([...reset, ...ticket(10)]);
  });

  it('changes nothing when the person closes the list', async () => {
    const port = new FakePort();
    const serial = serialWith(port);
    serial.requestPort.mockRejectedValue(new DOMException('No port selected', 'NotFoundError'));
    const printer = new SerialPrinter(serial);
    await printer.ready();
    await expect(printer.choose()).resolves.toBe(false);
    expect(port.isOpen).toBe(true);
  });

  it('knows whether one was chosen before', async () => {
    const none = new SerialPrinter(serialWith());
    await expect(none.chosen()).resolves.toBe(false);
    await expect(none.ready()).resolves.toBe(false);
    await expect(none.print(ticket())).resolves.toBe('not_sent');
    await expect(new SerialPrinter(serialWith(new FakePort())).chosen()).resolves.toBe(true);

    const forbidden = serialWith(new FakePort());
    forbidden.getPorts.mockRejectedValue(new DOMException('not allowed', 'SecurityError'));
    await expect(new SerialPrinter(forbidden).chosen()).resolves.toBe(false);
    await expect(new SerialPrinter(forbidden).ready()).resolves.toBe(false);
  });
});

it('finds this browser’s Web Serial, or none', () => {
  expect(browserSerial()).toBeNull();
  const serial: SerialLike = serialWith();
  vi.stubGlobal('navigator', { serial });
  expect(browserSerial()).toBe(serial);
  vi.unstubAllGlobals();
});
