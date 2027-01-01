import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { FoodType } from '@/components/shared/food-type-mark';
import { type KitchenTicket, kitchenTicketJson } from '@/features/kitchen-tickets/ticket';
import type { MemberRole } from '@/lib/auth/roles';
import { ORDER_ITEM_STATUSES, type OrderItemStatus } from '@/lib/order-status';
import { Constants, type Database } from '@/types/database';

/**
 * The live board (staff_get_board, spec §12–§13.3): every table, its open
 * session's rounds and dishes, the takeaway orders, the waiters, the kitchen
 * tickets that should have printed by now and the settings the screens need. Shared by the server (first render) and the
 * browser (TanStack Query), and parsed with zod so a schema drift fails loudly
 * instead of rendering nonsense.
 */

export type OrderStatus = Database['public']['Enums']['order_status'];

export type BoardItem = {
  id: string;
  name: string;
  /** The dish's Hindi name, the owner's or the automatic one (docs/DECISIONS.md P11-16). */
  nameHi: string | null;
  variant: string | null;
  /** Add-on names in order (docs/DECISIONS.md P9-4). */
  addons: string[];
  foodType: FoodType;
  quantity: number;
  note: string | null;
  status: OrderItemStatus;
  removedReason: string | null;
  removedByName: string | null;
};

export type BoardRound = {
  id: string;
  roundNumber: number;
  status: OrderStatus;
  placedVia: 'customer' | 'staff';
  createdAt: string;
  /** When the kitchen could start it: approval time, or placement if accepted at once. */
  acceptedAt: string | null;
  customerNote: string | null;
  rejectReason: string | null;
  removedReason: string | null;
  removedByName: string | null;
  /** Waiting for approval with at least one dish still ordered (P3-5). */
  isWaiting: boolean;
  items: BoardItem[];
};

export type BoardSession = {
  id: string;
  openedAt: string;
  isApproved: boolean;
  assignedWaiterId: string | null;
  /** Rounds waiting for approval; kitchen users get the count but not the rounds. */
  waitingCount: number;
  rounds: BoardRound[];
};

export type ServiceRequestType = Database['public']['Enums']['service_request_type'];

/** A customer's call or bill request that staff haven't finished (P9-2). */
export type BoardRequest = {
  id: string;
  type: ServiceRequestType;
  status: 'open' | 'acknowledged';
  createdAt: string;
};

export type BoardTable = {
  id: string;
  label: string;
  sortOrder: number;
  session: BoardSession | null;
  /** Oldest first; always empty for the kitchen. */
  requests: BoardRequest[];
};

/** A counter order with a token instead of a table (docs/DECISIONS.md P11-22). */
export type TakeawayOrder = {
  /** Its session's id. */
  id: string;
  tokenNumber: number;
  /** "Takeaway 23", in English as stored; Hindi headings come from the token. */
  label: string;
  openedAt: string;
  /** Set once billed: the order stays on the board until it is handed over. */
  bill: { id: string; paymentStatus: Database['public']['Enums']['payment_status'] } | null;
  rounds: BoardRound[];
};

export type BoardWaiter = { id: string; name: string; onDuty: boolean };

export type Board = {
  /** Server clock, so elapsed times don't depend on the device's clock. */
  now: string;
  /** This device's clock when it fetched the board: with `now`, the clock offset. */
  fetchedAt: number;
  timezone: string;
  role: MemberRole;
  /** The caller's own waiter profile, for "My tables". */
  myWaiterId: string | null;
  /** False while the restaurant is read-only: no new orders (spec §10.6). */
  canOrder: boolean;
  settings: {
    requireFirstOrderApproval: boolean;
    maxTablesPerWaiter: number;
    staffCanRemoveServedItems: boolean;
  };
  tables: BoardTable[];
  /** Oldest first. */
  takeaway: TakeawayOrder[];
  waiters: BoardWaiter[];
  /**
   * Kitchen tickets still not on paper after a minute, the one waiting longest first (docs/DECISIONS.md
   * P11-24). Null while the restaurant has none: turned off, or not in its plan.
   */
  kitchenTickets: KitchenTicket[] | null;
};

const itemJson = z.object({
  id: z.string(),
  name: z.string(),
  name_hi: z.string().nullable().default(null),
  variant: z.string().nullable(),
  addons: z.array(z.string()).default([]),
  food_type: z.enum(Constants.public.Enums.food_type),
  quantity: z.number().int(),
  note: z.string().nullable(),
  status: z.enum(ORDER_ITEM_STATUSES),
  removed_reason: z.string().nullable(),
  removed_by_name: z.string().nullable(),
});

const roundJson = z.object({
  id: z.string(),
  round_number: z.number().int(),
  status: z.enum(Constants.public.Enums.order_status),
  placed_via: z.enum(Constants.public.Enums.order_placed_via),
  created_at: z.string(),
  accepted_at: z.string().nullable(),
  customer_note: z.string().nullable(),
  reject_reason: z.string().nullable(),
  removed_reason: z.string().nullable(),
  removed_by_name: z.string().nullable(),
  is_waiting: z.boolean(),
  items: z.array(itemJson),
});

const boardJson = z.object({
  now: z.string(),
  timezone: z.string(),
  role: z.enum(Constants.public.Enums.member_role),
  my_waiter_id: z.string().nullable(),
  access_state: z.enum(['full', 'read_only']),
  settings: z.object({
    require_first_order_approval: z.boolean(),
    max_tables_per_waiter: z.number().int(),
    staff_can_remove_served_items: z.boolean(),
  }),
  tables: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      sort_order: z.number().int(),
      session: z
        .object({
          id: z.string(),
          opened_at: z.string(),
          is_approved: z.boolean(),
          assigned_waiter_id: z.string().nullable(),
          waiting_count: z.number().int(),
          rounds: z.array(roundJson),
        })
        .nullable(),
    }),
  ),
  // Absent from a database that has no takeaway yet.
  takeaway: z
    .array(
      z.object({
        id: z.string(),
        token_number: z.number().int(),
        label: z.string(),
        opened_at: z.string(),
        bill: z
          .object({
            id: z.string(),
            payment_status: z.enum(Constants.public.Enums.payment_status),
          })
          .nullable(),
        rounds: z.array(roundJson),
      }),
    )
    .default([]),
  waiters: z.array(z.object({ id: z.string(), name: z.string(), on_duty: z.boolean() })),
  // Absent from the support view, which shows the board without requests.
  requests: z
    .array(
      z.object({
        id: z.string(),
        table_id: z.string(),
        type: z.enum(Constants.public.Enums.service_request_type),
        status: z.enum(['open', 'acknowledged']),
        created_at: z.string(),
      }),
    )
    .default([]),
  // Absent from the support view, and from a database that has no kitchen tickets yet.
  kitchen_tickets: z.array(kitchenTicketJson).nullable().default(null),
});

function toRound(round: z.infer<typeof roundJson>): BoardRound {
  return {
    id: round.id,
    roundNumber: round.round_number,
    status: round.status,
    placedVia: round.placed_via,
    createdAt: round.created_at,
    acceptedAt: round.accepted_at,
    customerNote: round.customer_note,
    rejectReason: round.reject_reason,
    removedReason: round.removed_reason,
    removedByName: round.removed_by_name,
    isWaiting: round.is_waiting,
    items: round.items.map((item) => ({
      id: item.id,
      name: item.name,
      nameHi: item.name_hi,
      variant: item.variant,
      addons: item.addons,
      foodType: item.food_type,
      quantity: item.quantity,
      note: item.note,
      status: item.status,
      removedReason: item.removed_reason,
      removedByName: item.removed_by_name,
    })),
  };
}

export function parseBoard(json: unknown, fetchedAt: number = Date.now()): Board {
  const data = boardJson.parse(json);
  return {
    now: data.now,
    fetchedAt,
    timezone: data.timezone,
    role: data.role,
    myWaiterId: data.my_waiter_id,
    canOrder: data.access_state === 'full',
    settings: {
      requireFirstOrderApproval: data.settings.require_first_order_approval,
      maxTablesPerWaiter: data.settings.max_tables_per_waiter,
      staffCanRemoveServedItems: data.settings.staff_can_remove_served_items,
    },
    tables: data.tables.map((table) => ({
      id: table.id,
      label: table.label,
      sortOrder: table.sort_order,
      requests: data.requests
        .filter((request) => request.table_id === table.id)
        .map((request) => ({
          id: request.id,
          type: request.type,
          status: request.status,
          createdAt: request.created_at,
        })),
      session: table.session && {
        id: table.session.id,
        openedAt: table.session.opened_at,
        isApproved: table.session.is_approved,
        assignedWaiterId: table.session.assigned_waiter_id,
        waitingCount: table.session.waiting_count,
        rounds: table.session.rounds.map(toRound),
      },
    })),
    takeaway: data.takeaway.map((order) => ({
      id: order.id,
      tokenNumber: order.token_number,
      label: order.label,
      openedAt: order.opened_at,
      bill: order.bill && { id: order.bill.id, paymentStatus: order.bill.payment_status },
      rounds: order.rounds.map(toRound),
    })),
    waiters: data.waiters.map((waiter) => ({
      id: waiter.id,
      name: waiter.name,
      onDuty: waiter.on_duty,
    })),
    kitchenTickets: data.kitchen_tickets,
  };
}

/** One board read; the caller's session and RLS decide what comes back. */
export async function fetchBoard(client: SupabaseClient<Database>): Promise<Board> {
  const { data, error } = await client.rpc('staff_get_board');
  if (error) throw new Error(`staff_get_board failed: ${error.code} ${error.message}`);
  return parseBoard(data);
}
