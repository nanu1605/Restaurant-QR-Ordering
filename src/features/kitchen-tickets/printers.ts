import type { PaperWidth } from '@/features/billing/bill';
import { APP_NAME } from '@/lib/config';

import { escposTicket } from './escpos';
import type { PrintedTicket } from './paper';
import type { PrinterMethod } from './printer-config';
import { browserSerial, type SerialLike, SerialPrinter } from './serial-printer';
import { systemPrint, systemPrintReady } from './system-print';
import type { PrintResult } from './ticket';

/**
 * The two kinds of printer behind one door (docs/DECISIONS.md P11-24): what this browser can print
 * on by itself, whether that printer is there, and a ticket printed on it.
 */

/** Chrome's and Edge's own word on what they run on. Other browsers don't have it. */
const platform = () =>
  (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? null;

/**
 * The printers this browser can use without asking each time. Chrome prints silently on a Windows
 * printer once it is started for that (shortcutLine); on Android it never does.
 */
export function possiblePrinters(): PrinterMethod[] {
  return [
    ...(platform() === 'Windows' ? (['system'] as const) : []),
    ...(browserSerial() ? (['serial'] as const) : []),
  ];
}

/** Whether this window has no address bar, as the one the shortcut opens. */
export const inAppWindow = () => window.matchMedia('(display-mode: standalone)').matches;

/**
 * What the shortcut on a Windows desktop runs: Chrome with a profile of its own, since it takes
 * --kiosk-printing, the switch for silent printing, only as a profile's first window opens. Without
 * the switch the same profile asks, and remembers the printer that is chosen then.
 */
export function shortcutLine(appUrl: string, silent = true): string {
  const switches = silent ? '--kiosk-printing ' : '';
  const profile = `"%LOCALAPPDATA%\\${APP_NAME} Printer"`;
  return `cmd /c start "" chrome ${switches}--user-data-dir=${profile} --app=${appUrl}/staff/printer`;
}

/**
 * This tab's Bluetooth printer, the same one on every visit to the page: while its port still
 * closes from the last visit, the next one waits instead of failing.
 */
let bluetooth: { serial: SerialLike; printer: SerialPrinter } | null = null;
let onLost = () => {};

/** Null where this browser has no Bluetooth printers. */
export function bluetoothPrinter(): SerialPrinter | null {
  const serial = browserSerial();
  if (!serial) return null;
  if (bluetooth?.serial !== serial) {
    bluetooth = { serial, printer: new SerialPrinter(serial, () => onLost()) };
  }
  return bluetooth.printer;
}

/** Who hears that the Bluetooth printer went away by itself. */
export function whenPrinterIsLost(listener: () => void) {
  onLost = listener;
}

export async function isPrinterReady(method: PrinterMethod): Promise<boolean> {
  if (method === 'system') return systemPrintReady();
  return (await bluetoothPrinter()?.ready()) ?? false;
}

export type Printed = {
  result: PrintResult;
  /** Chrome's print window probably opened first, so tickets here wait for someone to press Print. */
  asked: boolean;
};

export async function printTicket(
  method: PrinterMethod,
  ticket: PrintedTicket,
  paper: PaperWidth,
): Promise<Printed> {
  if (method === 'system') return systemPrint(ticket, paper);
  const printer = bluetoothPrinter();
  const result = printer ? await printer.print(escposTicket(ticket, paper)) : 'not_sent';
  return { result, asked: false };
}

/** Lets go of the Bluetooth printer, so another page or device can have it. Never fails. */
export async function releasePrinter(): Promise<void> {
  await bluetooth?.printer.close().catch(() => {});
}
