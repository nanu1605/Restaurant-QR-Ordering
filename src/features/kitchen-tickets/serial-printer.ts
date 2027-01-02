import { LONGEST_COMMAND, RESET } from './escpos';
import type { PrintResult } from './ticket';

/**
 * A Bluetooth receipt printer over Web Serial (docs/DECISIONS.md P11-24), in Chrome on a computer or
 * on Android. Make one for the page and keep it: the connection stays open between tickets.
 *
 * The browser says little about a printer that is switched off or out of reach: often only an open
 * or a write that fails tells. So the printer is checked by a write that prints nothing, every step
 * has a time limit, and a ticket counts as printed once its last byte has left this device. Whether
 * there is paper, nobody can tell.
 */

// The part of Web Serial used here: TypeScript's own types don't have it.
export type SerialPortLike = {
  /** Null while the port is closed, and a new stream once the last one has ended. */
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
  open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
  close(): Promise<void>;
  forget?(): Promise<void>;
};
export type SerialLike = {
  /** The printers this site was allowed to use. */
  getPorts(): Promise<SerialPortLike[]>;
  /** The browser's list of printers, only from a tap. */
  requestPort(): Promise<SerialPortLike>;
};

/** This browser's Web Serial, or null where it can't print over Bluetooth. */
export function browserSerial(): SerialLike | null {
  const browser = globalThis.navigator as { serial?: SerialLike } | undefined;
  return browser?.serial ?? null;
}

/** Cheap printers hold little at a time. */
const PIECE_BYTES = 256;

// Together well inside the two minutes the server leaves a ticket with this device.
const OPEN_MS = 15_000;
/** For one piece: after this the printer has stopped answering. */
const PIECE_MS = 8_000;
const TICKET_MS = 45_000;
const CLOSE_MS = 3_000;

/** Fails when a step takes too long. The step itself can't be stopped, and may still end later. */
async function within<T>(ms: number, step: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The printer took too long.')), ms);
  });
  try {
    return await Promise.race([step, late]);
  } finally {
    clearTimeout(timer);
  }
}

export class SerialPrinter {
  private port: SerialPortLike | null = null;
  private opening: Promise<void> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  /** The printer went away by itself. */
  private lost = false;
  /** How much of a command a ticket that broke off may have left the printer waiting for. */
  private owed = 0;
  private busy: Promise<unknown> = Promise.resolve();

  /** `onLost` is told when an open printer goes away, where the browser notices. */
  constructor(
    private readonly serial: SerialLike,
    private readonly onLost: () => void = () => {},
  ) {}

  /** Asks the person which printer, so only from a tap. False when they closed the list. */
  async choose(): Promise<boolean> {
    let port: SerialPortLike;
    try {
      port = await this.serial.requestPort();
    } catch {
      return false;
    }
    return this.inTurn(async () => {
      await this.drop();
      this.opening = null;
      this.owed = 0;
      // The others are forgotten, so after a reload the one this device may use is this one.
      const others = (await this.serial.getPorts()).filter((other) => other !== port);
      await Promise.allSettled(others.map((other) => other.forget?.()));
      this.port = port;
      return true;
    });
  }

  /** Whether a printer was chosen on this device before, and may still be used. */
  async chosen(): Promise<boolean> {
    if (this.port) return true;
    try {
      return (await this.serial.getPorts()).length > 0;
    } catch {
      return false;
    }
  }

  /** Whether the printer is there, opening it if need be. */
  ready(): Promise<boolean> {
    return this.inTurn(() => this.check());
  }

  /** Prints a ticket (escposTicket). `not_sent`: nothing of it left; `unsure`: some of it may have. */
  print(ticket: Uint8Array): Promise<PrintResult> {
    return this.inTurn(async () => {
      if (!(await this.check())) return 'not_sent';
      if (this.owed > 0) {
        // The printer may still take what comes for the rest of a picture, and the ticket would go
        // into it. Zeros fill it up, and are nothing to a printer that waits for a new line.
        if (!(await this.send(new Uint8Array(this.owed)))) {
          await this.drop();
          return 'not_sent';
        }
        this.owed = 0;
      }
      // Gone in the meantime: the system may have taken bytes that never reached it.
      if ((await this.send(ticket)) && !this.lost) return 'printed';
      this.owed = Math.min(ticket.length, LONGEST_COMMAND);
      await this.drop();
      return 'unsure';
    });
  }

  /** Lets go of the printer, for when the page is left. The next ready() or print() opens it. */
  close(): Promise<void> {
    return this.inTurn(() => this.drop());
  }

  /** One thing at a time: two tickets never mix. */
  private inTurn<T>(step: () => Promise<T>): Promise<T> {
    const turn = this.busy.then(step);
    this.busy = turn.catch(() => {});
    return turn;
  }

  private async check(): Promise<boolean> {
    // What was open may be gone by now: then once more, from the start.
    for (let tries = this.port?.writable ? 2 : 1; tries > 0; tries -= 1) {
      if ((await this.connect()) && (await this.send(RESET))) return true;
      await this.drop();
    }
    return false;
  }

  private async connect(): Promise<boolean> {
    if (this.lost) return false;
    try {
      this.port ??= (await this.serial.getPorts())[0] ?? null;
      const { port } = this;
      if (!port) return false;
      if (!port.writable) {
        // While a slow open goes on the browser refuses another, so that one is waited for again.
        if (!this.opening) {
          // The speed has to be there, and Bluetooth ignores it.
          const opening: Promise<void> = port
            .open({ baudRate: 9600, bufferSize: PIECE_BYTES })
            .finally(() => {
              if (this.opening === opening) this.opening = null;
            });
          this.opening = opening;
        }
        await within(OPEN_MS, this.opening);
      }
      void this.listen(port);
      return true;
    } catch {
      return false;
    }
  }

  /** Reads what the printer sends back, only to hear that it went away. */
  private async listen(port: SerialPortLike) {
    if (this.reader || !port.readable || port.readable.locked) return;
    const reader = port.readable.getReader();
    this.reader = reader;
    try {
      while (!(await reader.read()).done);
    } catch {
      // The same as an end: the connection is gone.
    }
    // drop() takes the reader away first, so an end of our own making stops here.
    if (this.reader !== reader) return;
    this.reader = null;
    reader.releaseLock();
    this.lost = true;
    this.onLost();
  }

  private async send(bytes: Uint8Array): Promise<boolean> {
    const until = Date.now() + TICKET_MS;
    try {
      const writer = this.port!.writable!.getWriter();
      this.writer = writer;
      for (let at = 0; at < bytes.length; at += PIECE_BYTES) {
        if (Date.now() > until) return false;
        await within(PIECE_MS, writer.write(bytes.subarray(at, at + PIECE_BYTES)));
      }
      // A write is done when the browser has the bytes. Closing waits until they have left it; the
      // port stays open, with a new stream for the next ticket.
      await within(PIECE_MS, writer.close());
      this.writer = null;
      return true;
    } catch {
      return false;
    }
  }

  /** Closes the port, whatever state it is in, so that the next try starts afresh. */
  private async drop() {
    const { port, reader, writer } = this;
    this.reader = null;
    this.writer = null;
    this.lost = false;
    if (!port) return;
    // A port in use refuses to close, and with the printer gone any of this can hang.
    const freed = Promise.allSettled([reader?.cancel(), writer?.abort()]);
    await within(CLOSE_MS, freed).catch(() => {});
    reader?.releaseLock();
    writer?.releaseLock();
    await within(CLOSE_MS, port.close()).catch(() => {});
  }
}
