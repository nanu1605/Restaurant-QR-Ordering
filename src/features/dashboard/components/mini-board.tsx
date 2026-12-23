'use client';

import { cn } from 'cn';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { tableHeading } from '@/features/ordering/format';
import type { Board, BoardTable, TakeawayOrder } from '@/features/orders/board';
import {
  formatElapsed,
  minutesSince,
  notReadyCount,
  statusCounts,
  tableState,
  type TableTone,
  tableTone,
  TAKEAWAY_PAYMENT_LABELS,
  takeawayPayment,
  takeawayState,
  takeawayTone,
  waiterName,
} from '@/features/orders/board-view';
import { TableStateBadge } from '@/features/orders/components/table-state-badge';
import { useBoard } from '@/features/orders/use-board';
import { useServerNow } from '@/features/orders/use-server-now';

/** Left edge in the colour of the least-advanced dish, as on the board (spec §10.4). */
const EDGE: Record<TableTone, string> = {
  attention: 'border-l-attention',
  placed: 'border-l-status-placed',
  preparing: 'border-l-status-preparing',
  ready: 'border-l-status-ready',
  served: 'border-l-status-served',
  free: 'border-l-line',
};

const GRID = 'grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4';

/**
 * Mini live board (spec §13.3 Dashboard): takeaway orders while there are any,
 * then every table at a glance, linking to Live orders for the detail.
 */
export function MiniBoard() {
  const { data: board } = useBoard();
  const nowMs = useServerNow(board);
  if (!board) return null;

  return (
    <>
      {board.takeaway.length > 0 && (
        <section aria-labelledby="mini-takeaway-heading" className="flex flex-col gap-2">
          <h2 id="mini-takeaway-heading" className="text-sm font-semibold text-ink-muted">
            Takeaway
          </h2>
          <TakeawayTiles board={board} nowMs={nowMs} href="/admin/live" />
        </section>
      )}
      <section aria-labelledby="mini-board-heading" className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="mini-board-heading" className="text-sm font-semibold text-ink-muted">
            Tables
          </h2>
          <Link
            href="/admin/live"
            className="text-sm font-medium text-brand underline underline-offset-4"
          >
            Open Live orders
          </Link>
        </div>
        <BoardTiles board={board} nowMs={nowMs} href="/admin/live" />
      </section>
    </>
  );
}

type TilesProps = { board: Board; nowMs: number; href?: string };

/**
 * Every table as a small tile: state, waiter, time seated and dishes on the
 * way. With `href`, each tile links there; without, the tiles are read-only
 * (the super-admin support view).
 */
export function BoardTiles({ board, nowMs, href }: TilesProps) {
  return (
    <ul className={GRID}>
      {board.tables.map((table) => (
        <li key={table.id}>
          <MiniTile table={table} board={board} nowMs={nowMs} href={href} />
        </li>
      ))}
    </ul>
  );
}

/** The takeaway orders as tiles like the tables' (docs/DECISIONS.md P11-22). */
export function TakeawayTiles({ board, nowMs, href }: TilesProps) {
  return (
    <ul className={GRID}>
      {board.takeaway.map((order) => (
        <li key={order.id}>
          <TakeawayTile order={order} nowMs={nowMs} href={href} />
        </li>
      ))}
    </ul>
  );
}

function TakeawayTile({
  order,
  nowMs,
  href,
}: {
  order: TakeawayOrder;
  nowMs: number;
  href?: string;
}) {
  const state = takeawayState(order);
  const payment = TAKEAWAY_PAYMENT_LABELS[takeawayPayment(order)];
  return (
    <Tile
      tone={takeawayTone(order)}
      href={href}
      data-takeaway={order.tokenNumber}
      data-state={state}
    >
      <span className="text-base font-semibold text-ink">{order.label}</span>
      <TableStateBadge state={state} className="h-7 self-start text-sm" />
      <span className="text-sm text-ink-muted">
        {payment} · {formatElapsed(minutesSince(order.openedAt, nowMs))}
      </span>
      <OnTheWay dishes={notReadyCount(order)} />
    </Tile>
  );
}

/** A small card, its left edge in the least-advanced dish's colour; a link when given an href. */
function Tile({
  tone,
  href,
  children,
  ...data
}: {
  tone: TableTone;
  href?: string;
  children: ReactNode;
  'data-table'?: string;
  'data-takeaway'?: number;
  'data-state': string;
}) {
  const className = cn(
    'flex h-full flex-col gap-1.5 rounded-lg border border-l-4 border-line bg-surface p-3',
    href &&
      'hover:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
    EDGE[tone],
  );
  return href ? (
    <Link href={href} className={className} {...data}>
      {children}
    </Link>
  ) : (
    <div className={className} {...data}>
      {children}
    </div>
  );
}

function OnTheWay({ dishes }: { dishes: number }) {
  if (dishes === 0) return null;
  return (
    <span className="text-sm text-ink">
      {dishes} {dishes === 1 ? 'dish' : 'dishes'} on the way
    </span>
  );
}

function MiniTile({
  table,
  board,
  nowMs,
  href,
}: {
  table: BoardTable;
  board: Parameters<typeof waiterName>[0];
  nowMs: number;
  href?: string;
}) {
  const state = tableState(table);
  const session = table.session;
  const counts = statusCounts(table);
  const pending = counts.placed + counts.preparing + counts.ready;
  const waiter = session ? waiterName(board, session.assignedWaiterId) : null;

  return (
    <Tile tone={tableTone(table)} href={href} data-table={table.label} data-state={state}>
      <span className="text-base font-semibold text-ink">{tableHeading(table.label)}</span>
      <TableStateBadge state={state} className="h-7 self-start text-sm" />
      <span className="text-sm text-ink-muted">
        {session
          ? `${waiter ?? 'Unassigned'} · ${formatElapsed(minutesSince(session.openedAt, nowMs))}`
          : 'Waiting for guests'}
      </span>
      <OnTheWay dishes={pending} />
    </Tile>
  );
}
