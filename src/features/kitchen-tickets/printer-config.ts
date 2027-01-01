import { z } from 'zod';

import { Constants } from '@/types/database';

import { PRINT_RESULTS } from './ticket';

/**
 * How this device prints kitchen tickets (docs/DECISIONS.md P11-24), in its localStorage: the
 * printer belongs to the device, not to a login. Beside it stands the ticket in hand, so that a
 * reload in the middle of a print neither loses it nor prints it again unmarked (runner.ts).
 *
 * In a component: useSyncExternalStore(subscribePrinterConfig, readPrinterConfig, () => null). The
 * config stays the same object until the set-up changes; the ticket in hand doesn't change it.
 */

const STORAGE_KEY = 'tableorder:kitchen-printer';

const storedJson = z.object({
  v: z.literal(1),
  /** What the database knows this device by. */
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  /** A printer installed on this computer, or a Bluetooth printer. */
  method: z.enum(['system', 'serial']),
  paper: z.enum(Constants.public.Enums.paper_width),
  /** The stations it prints for; null for all of them. */
  stationIds: z.array(z.string()).min(1).nullable(),
  /** Prints by itself as soon as the page is open. */
  running: z.boolean(),
  held: z.object({ ticketId: z.string(), result: z.enum(PRINT_RESULTS) }).nullable(),
});

export type PrinterConfig = Omit<z.infer<typeof storedJson>, 'v' | 'held'>;
export type PrinterMethod = PrinterConfig['method'];
/** What a person chooses. */
export type PrinterSetup = Omit<PrinterConfig, 'deviceId'>;

/**
 * A ticket taken from the server and not yet reported back, with what to report if the page went
 * away now: `not_sent` until the printer gets it, `unsure` while it prints, then how it ended.
 */
export type HeldTicket = NonNullable<z.infer<typeof storedJson>['held']>;

/**
 * A random name for a device. Printing one ticket outside the printer page (Print here) needs its
 * own: the database gives a device back any ticket it holds already, so under one name the two
 * would print each other's.
 */
export function newDeviceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

type Value = { config: PrinterConfig; held: HeldTicket | null };

/** A damaged value, or one of another version, counts as none: the device is set up again. */
function parse(raw: string | null): Value | null {
  if (raw === null) return null;
  try {
    const parsed = storedJson.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const { deviceId, method, paper, stationIds, running, held } = parsed.data;
    return { config: { deviceId, method, paper, stationIds, running }, held };
  } catch {
    return null;
  }
}

/** What is stored; undefined where site data is blocked. */
function stored(): string | null | undefined {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return undefined;
  }
}

// The last value read. Where nothing can be stored it is all there is, until the page closes.
let last: { raw: string | null; value: Value | null } = { raw: null, value: null };

function read(): Value | null {
  const raw = stored();
  if (raw !== undefined && raw !== last.raw) {
    const value = parse(raw);
    const before = last.value?.config;
    if (value && JSON.stringify(value.config) === JSON.stringify(before)) value.config = before!;
    last = { raw, value };
  }
  return last.value;
}

function write(value: Value) {
  const raw = JSON.stringify({ v: 1, ...value.config, held: value.held });
  try {
    window.localStorage.setItem(STORAGE_KEY, raw);
  } catch {
    // Storage full or blocked: it works until the page closes.
  }
  last = { raw: stored() ?? raw, value };
}

const listeners = new Set<() => void>();

/** This device's set-up, or null before it has one. */
export const readPrinterConfig = (): PrinterConfig | null => read()?.config ?? null;

/** Saves what was chosen. The device keeps its name, and a ticket it still has to report. */
export function savePrinterSetup(setup: PrinterSetup): PrinterConfig {
  const before = read();
  const { method, paper, stationIds, running } = setup;
  const deviceId = before?.config.deviceId ?? newDeviceId();
  const config: PrinterConfig = { deviceId, method, paper, stationIds, running };
  write({ config, held: before?.held ?? null });
  for (const listener of listeners) listener();
  return config;
}

/** Calls back when the set-up changes, also from another tab. Returns what stops it. */
export function subscribePrinterConfig(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    // A null key: the whole storage was cleared.
    if (event.key === null || event.key === STORAGE_KEY) listener();
  };
  listeners.add(listener);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** The ticket in hand, as the runner keeps it. */
export const heldTicket = {
  get: (): HeldTicket | null => read()?.held ?? null,
  set(held: HeldTicket | null) {
    const value = read();
    if (value) write({ ...value, held });
  },
};
