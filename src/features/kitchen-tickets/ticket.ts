import { z } from 'zod';

import type { PaperWidth } from '@/features/billing/bill';
import { Constants } from '@/types/database';

/**
 * Kitchen tickets as the database sends them (docs/DECISIONS.md P11-24): the printer page's lists
 * (staff_get_kitchen_tickets), the next ticket to print (staff_next_kitchen_ticket) and the
 * tickets in the board's warning. Parsed with zod, like the board, so a schema drift fails loudly
 * instead of printing nonsense. paper.ts says what a ticket looks like.
 */

export const TICKET_KINDS = ['order', 'cancelled', 'moved'] as const;
export const TICKET_STATUSES = ['waiting', 'printing', 'printed', 'skipped'] as const;

/** A new order, dishes taken off a ticket that was sent, or a table change. */
export type KitchenTicketKind = (typeof TICKET_KINDS)[number];
export type KitchenTicketStatus = (typeof TICKET_STATUSES)[number];

/**
 * How a print ended, in the database's words (staff_finish_kitchen_ticket): `printed`; `not_sent`,
 * when nothing reached the printer; `unsure`, when some of it may have, so the next copy says
 * REPRINT.
 */
export const PRINT_RESULTS = ['printed', 'not_sent', 'unsure'] as const;
export type PrintResult = (typeof PRINT_RESULTS)[number];

export type KitchenTicketLine = {
  /** What is still wanted; on a cancelled ticket, what was taken off. */
  quantity: number;
  name: string;
  variant: string | null;
  addons: string[];
  note: string | null;
};

export type KitchenTicket = {
  id: string;
  /** Counts 1, 2, 3… in the restaurant each business day. */
  number: number;
  kind: KitchenTicketKind;
  status: KitchenTicketStatus;
  /** Null once the station was removed; its name stays. */
  stationId: string | null;
  station: string;
  /** The table's label now ("5", "Terrace 2", "Takeaway 23"); for a table change, the new one. */
  table: string;
  tokenNumber: number | null;
  roundNumber: number | null;
  /** Only for a table change: the old table's label. */
  movedFrom: string | null;
  /** The tickets a cancelled or moved one is about. */
  forNumbers: number[];
  /** The order's note. */
  note: string | null;
  lines: KitchenTicketLine[];
  /** Sent to a printer before, so this copy says REPRINT. */
  again: boolean;
  /** Prints by itself now; an older one waits for a person. */
  claimable: boolean;
  createdAt: string;
  printedAt: string | null;
};

/** The printer page's lists, with the settings it needs. */
export type KitchenTicketState = {
  /** False when tickets are off or not in the plan; the lists are empty then. */
  enabled: boolean;
  /** Server clock, so elapsed times don't depend on the device's clock. */
  now: string;
  /** This device's clock when it fetched them: with `now`, the clock offset. */
  fetchedAt: number;
  timezone: string;
  /** The restaurant's paper, offered first when a device is set up. */
  paperWidth: PaperWidth;
  stations: { id: string; name: string }[];
  /** Oldest first. */
  waiting: KitchenTicket[];
  /** Newest first. */
  printed: KitchenTicket[];
};

/** The ticket this device now holds; null when there is nothing to print. */
export type NextKitchenTicket = { enabled: boolean; ticket: KitchenTicket | null };

const ticketJson = z.object({
  id: z.string(),
  number: z.number().int(),
  kind: z.enum(TICKET_KINDS),
  status: z.enum(TICKET_STATUSES),
  station_id: z.string().nullable(),
  station: z.string(),
  table: z.string(),
  token_number: z.number().int().nullable(),
  round_number: z.number().int().nullable(),
  moved_from: z.string().nullable(),
  for_numbers: z.array(z.number().int()),
  note: z.string().nullable(),
  lines: z.array(
    z.object({
      quantity: z.number().int(),
      name: z.string(),
      variant: z.string().nullable(),
      addons: z.array(z.string()),
      note: z.string().nullable(),
    }),
  ),
  again: z.boolean(),
  claimable: z.boolean(),
  created_at: z.string(),
  printed_at: z.string().nullable(),
});

function toTicket(ticket: z.infer<typeof ticketJson>): KitchenTicket {
  return {
    id: ticket.id,
    number: ticket.number,
    kind: ticket.kind,
    status: ticket.status,
    stationId: ticket.station_id,
    station: ticket.station,
    table: ticket.table,
    tokenNumber: ticket.token_number,
    roundNumber: ticket.round_number,
    movedFrom: ticket.moved_from,
    forNumbers: ticket.for_numbers,
    note: ticket.note,
    lines: ticket.lines,
    again: ticket.again,
    claimable: ticket.claimable,
    createdAt: ticket.created_at,
    printedAt: ticket.printed_at,
  };
}

/** One ticket, for other answers that carry some, as the board's does. */
export const kitchenTicketJson = ticketJson.transform(toTicket);

const stateJson = z.object({
  enabled: z.boolean(),
  now: z.string(),
  timezone: z.string(),
  paper_width: z.enum(Constants.public.Enums.paper_width),
  stations: z.array(z.object({ id: z.string(), name: z.string() })),
  waiting: z.array(kitchenTicketJson),
  printed: z.array(kitchenTicketJson),
});

export function parseKitchenTicketState(
  json: unknown,
  fetchedAt: number = Date.now(),
): KitchenTicketState {
  const data = stateJson.parse(json);
  return {
    enabled: data.enabled,
    now: data.now,
    fetchedAt,
    timezone: data.timezone,
    paperWidth: data.paper_width,
    stations: data.stations,
    waiting: data.waiting,
    printed: data.printed,
  };
}

const nextJson = z.object({ enabled: z.boolean(), ticket: kitchenTicketJson.nullable() });

export function parseNextKitchenTicket(json: unknown): NextKitchenTicket {
  return nextJson.parse(json);
}
