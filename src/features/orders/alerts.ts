import type { Board, BoardRound, ServiceRequestType } from './board';

/**
 * New-order alerts (spec §12) come from comparing each board refresh with the
 * previous one, not from Realtime payloads (docs/DECISIONS.md P4-16): a missed
 * event still alerts on the next refetch, and each role is alerted about what
 * it can see — the kitchen hears about an order once it is accepted.
 */

export type BoardSnapshot = {
  orders: Set<string>;
  sessions: Set<string>;
  requests: Set<string>;
  /** Kitchen tickets that haven't printed. */
  tickets: Set<string>;
};

export type NewOrderAlert = {
  orderId: string;
  /** What the board highlights: the table, or a takeaway order by its session. */
  tableId: string;
  tableLabel: string;
  /** Set for a takeaway order (docs/DECISIONS.md P11-22). */
  tokenNumber: number | null;
  roundNumber: number;
  waiting: boolean;
};

export type NewSessionAlert = { sessionId: string; tableId: string; tableLabel: string };

export type NewRequestAlert = { tableId: string; tableLabel: string; type: ServiceRequestType };

export type BoardAlerts = {
  orders: NewOrderAlert[];
  sessions: NewSessionAlert[];
  requests: NewRequestAlert[];
  /** Kitchen tickets that should have printed by now. They chime; the warning says the rest. */
  tickets: string[];
};

type Alerting = Pick<Board, 'tables' | 'takeaway' | 'kitchenTickets'>;

/** Orders the board shows; rejected and removed rounds never alert. */
const isVisible = (round: BoardRound) => round.status === 'accepted' || round.isWaiting;

/** What the board shows now, for its next refresh to be compared with. */
export function snapshotOf(board: Alerting): BoardSnapshot {
  const orders = new Set<string>();
  const sessions = new Set<string>();
  const requests = new Set<string>();
  for (const table of board.tables) {
    for (const request of table.requests) requests.add(request.id);
    if (!table.session) continue;
    sessions.add(table.session.id);
    for (const round of table.session.rounds) if (isVisible(round)) orders.add(round.id);
  }
  for (const order of board.takeaway) {
    for (const round of order.rounds) if (isVisible(round)) orders.add(round.id);
  }
  const tickets = new Set(board.kitchenTickets?.map((ticket) => ticket.id));
  return { orders, sessions, requests, tickets };
}

/**
 * What's new since `previous`. No previous snapshot (first load) means nothing
 * is new. Orders placed from this device are skipped: the person who placed
 * them doesn't need a chime.
 */
export function diffBoard(
  previous: BoardSnapshot | null,
  board: Alerting,
  ownOrderIds: ReadonlySet<string> = new Set(),
): BoardAlerts {
  if (!previous) return { orders: [], sessions: [], requests: [], tickets: [] };
  const orders: NewOrderAlert[] = [];
  const sessions: NewSessionAlert[] = [];
  const requests: NewRequestAlert[] = [];
  for (const table of board.tables) {
    // A call or bill request someone already acknowledged needs no chime.
    for (const request of table.requests) {
      if (request.status !== 'open' || previous.requests.has(request.id)) continue;
      requests.push({ tableId: table.id, tableLabel: table.label, type: request.type });
    }
    const session = table.session;
    if (!session) continue;
    let ownSession = false;
    for (const round of session.rounds) {
      if (!isVisible(round) || previous.orders.has(round.id)) continue;
      if (ownOrderIds.has(round.id)) {
        ownSession = true;
        continue;
      }
      orders.push({
        orderId: round.id,
        tableId: table.id,
        tableLabel: table.label,
        tokenNumber: null,
        roundNumber: round.roundNumber,
        waiting: round.isWaiting,
      });
    }
    if (!previous.sessions.has(session.id) && !ownSession) {
      sessions.push({ sessionId: session.id, tableId: table.id, tableLabel: table.label });
    }
  }
  // Only its orders: nobody is seated.
  for (const order of board.takeaway) {
    for (const round of order.rounds) {
      if (!isVisible(round) || previous.orders.has(round.id) || ownOrderIds.has(round.id)) continue;
      orders.push({
        orderId: round.id,
        tableId: order.id,
        tableLabel: order.label,
        tokenNumber: order.tokenNumber,
        roundNumber: round.roundNumber,
        waiting: round.isWaiting,
      });
    }
  }
  const tickets = (board.kitchenTickets ?? [])
    .map((ticket) => ticket.id)
    .filter((id) => !previous.tickets.has(id));
  return { orders, sessions, requests, tickets };
}
