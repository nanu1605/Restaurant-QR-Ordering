import { dishName } from '@/features/ordering/format';
import type { StaffStrings } from '@/features/orders/strings';

import { type RunnerState, SignedOutError } from './runner';
import type { Printing } from './session';
import type { KitchenTicket, KitchenTicketState } from './ticket';

/**
 * What the printer page shows, worked out from the lists and the runner (docs/DECISIONS.md P11-24).
 * No browser and no React in here.
 */

/** A ticket prints by itself for 15 minutes, and a device keeps one for 2 at most. */
const OLD_MS = 17 * 60_000;

/**
 * The tickets on their way to a printer, and the older ones, which wait for a person to say whether
 * they are still worth printing. One that another device took and never printed is among those once
 * that device's time is over.
 */
export function splitWaiting({ waiting, now }: Pick<KitchenTicketState, 'waiting' | 'now'>) {
  const isOlder = ({ claimable, status, createdAt }: KitchenTicket) =>
    !claimable && (status === 'waiting' || Date.parse(now) - Date.parse(createdAt) > OLD_MS);
  return {
    coming: waiting.filter((ticket) => !isOlder(ticket)),
    older: waiting.filter(isOlder),
  };
}

/** Where a ticket goes: "Table 5", "Takeaway 23", or "Table 5 to Table 12" for a table change. */
export function ticketTable(ticket: KitchenTicket, t: StaffStrings): string {
  if (ticket.movedFrom !== null) {
    return t.tickets.move(t.table(ticket.movedFrom), t.table(ticket.table));
  }
  return ticket.tokenNumber === null
    ? t.table(ticket.table)
    : t.takeaway.heading(ticket.tokenNumber);
}

/** "2 × Paneer Tikka (Half), 4 × Tandoori Roti" */
export const dishesInLine = (ticket: KitchenTicket) =>
  ticket.lines
    .map(({ quantity, name, variant }) => `${quantity} × ${dishName({ name, variant })}`)
    .join(', ');

/** The names of the stations a device prints for; null when none of them is left. */
export function stationNames(
  stationIds: string[] | null,
  stations: KitchenTicketState['stations'],
): string[] | null {
  if (stationIds === null) return stations.map(({ name }) => name);
  const names = stations.filter(({ id }) => stationIds.includes(id)).map(({ name }) => name);
  return names.length > 0 ? names : null;
}

/** The runner's states, and two more that only the page can tell. */
export type PrinterStatus = RunnerState['status'] | 'stations-gone' | 'asked';

/**
 * The one thing to say about the printer now. What a person has to do here comes before what may
 * pass by itself, and a ticket that is printing before everything.
 */
export function printerStatus({
  printing: { state, asked },
  listError,
  offline,
  stationsGone,
}: {
  printing: Printing;
  /** Why the lists couldn't be read the last time. */
  listError: Error | null;
  /** This device has no network. */
  offline: boolean;
  stationsGone: boolean;
}): PrinterStatus {
  if (state.status === 'printing') return 'printing';
  if (state.status === 'signed-out' || listError instanceof SignedOutError) return 'signed-out';
  if (state.status === 'elsewhere' || state.status === 'printer-problem') return state.status;
  if (state.status === 'offline' || offline || listError) return 'offline';
  if (state.status === 'off') return 'off';
  if (stationsGone) return 'stations-gone';
  return asked ? 'asked' : state.status;
}

/** The list in which each ticket slides out, or `still` for one that doesn't. */
export type Arrivals = ReadonlyMap<string, 'waiting' | 'printed' | 'still'>;

/**
 * Notes the tickets that are new, and forgets those that left. A ticket slides out once: in the list
 * it first shows up in, not again when it moves to the other. Those there when the page opens lie
 * still.
 */
export function noteArrivals(
  before: Arrivals | null,
  { waiting, printed }: Pick<KitchenTicketState, 'waiting' | 'printed'>,
): Arrivals {
  const note = (tickets: KitchenTicket[], list: 'waiting' | 'printed') =>
    tickets.map(({ id }) => {
      const isNew = before !== null && !before.has(id);
      return [id, isNew || before?.get(id) === list ? list : 'still'] as const;
    });
  return new Map([...note(waiting, 'waiting'), ...note(printed, 'printed')]);
}
