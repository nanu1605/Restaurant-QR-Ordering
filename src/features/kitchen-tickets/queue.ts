import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';

import type { PaperWidth } from '@/features/billing/bill';
import type { Database } from '@/types/database';

import { SignedOutError } from './runner';
import {
  type KitchenTicketState,
  type NextKitchenTicket,
  parseKitchenTicketState,
  parseNextKitchenTicket,
  type PrintResult,
} from './ticket';

/**
 * The ticket queue, as the printer page and the board's warning use it (docs/DECISIONS.md P11-24).
 * The browser calls the database's functions itself, as it does for the board, and no server action:
 * the printer page stays open for days, so after the next release it is from an older build, whose
 * actions are gone. These calls go on working. The functions check the login on every call.
 */

type Client = SupabaseClient<Database>;

/**
 * What a failed call means. Nobody is logged in any more (401), or the login was turned off
 * (FORBIDDEN). Or there was no answer: then a TypeError, as fetch throws and the board's actions
 * expect. Else the database said no.
 */
function failure(call: string, error: PostgrestError, status: number): Error {
  const message = `${call} failed: ${status} ${error.code} ${error.message}`;
  if (status === 401 || error.message === 'FORBIDDEN') return new SignedOutError(message);
  const noAnswer = status === 0 || status === 429 || status >= 500;
  return noAnswer ? new TypeError(message) : new Error(message);
}

/** The printer page's lists. Without station ids: every station. */
export async function fetchKitchenTickets(
  client: Client,
  stationIds: string[] | null,
  signal: AbortSignal,
): Promise<KitchenTicketState> {
  const { data, error, status } = await client
    .rpc('staff_get_kitchen_tickets', { p_station_ids: stationIds ?? undefined })
    .abortSignal(signal);
  if (error) throw failure('staff_get_kitchen_tickets', error, status);
  return parseKitchenTicketState(data);
}

/** Takes the next ticket for a device, or the one named. Null: nothing to print, or it is taken. */
export async function takeTicket(
  client: Client,
  deviceId: string,
  which: { stationIds: string[] | null } | { ticketId: string },
  signal: AbortSignal,
): Promise<NextKitchenTicket> {
  const { data, error, status } = await client
    .rpc('staff_next_kitchen_ticket', {
      p_device: deviceId,
      ...('ticketId' in which
        ? { p_ticket_id: which.ticketId }
        : { p_station_ids: which.stationIds ?? undefined }),
    })
    .abortSignal(signal);
  if (error) throw failure('staff_next_kitchen_ticket', error, status);
  return parseNextKitchenTicket(data);
}

/**
 * Tells the server how a print ended. Throws only without an answer. A refusal is one: the ticket is
 * gone, or belongs to another restaurant's login, and asking again would never change that.
 */
export async function finishTicket(
  client: Client,
  deviceId: string,
  ticketId: string,
  result: PrintResult,
  signal: AbortSignal,
): Promise<void> {
  const { error, status } = await client
    .rpc('staff_finish_kitchen_ticket', {
      p_ticket_id: ticketId,
      p_device: deviceId,
      p_result: result,
    })
    .abortSignal(signal);
  if (!error) return;
  const failed = failure('staff_finish_kitchen_ticket', error, status);
  if (failed instanceof SignedOutError || failed instanceof TypeError) throw failed;
}

/**
 * `print` puts tickets back in the queue, `skip` takes them out of it. Gives how many changed: one
 * that is printing stays, and so does one with nothing left to make.
 */
export async function setTickets(
  client: Client,
  ticketIds: string[],
  action: 'print' | 'skip',
): Promise<number> {
  const { data, error, status } = await client.rpc('staff_set_kitchen_tickets', {
    p_ticket_ids: ticketIds,
    p_action: action,
  });
  if (error) throw failure('staff_set_kitchen_tickets', error, status);
  return data;
}

/** The restaurant's receipt paper, for a device that isn't set up as a printer. */
export async function fetchPaperWidth(client: Client, restaurantId: string): Promise<PaperWidth> {
  const { data, error, status } = await client
    .from('restaurants')
    .select('paper_width')
    .eq('id', restaurantId)
    .single();
  if (error) throw failure('restaurants', error, status);
  return data.paper_width;
}
