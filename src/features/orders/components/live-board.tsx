'use client';

import { LayoutGrid, ShoppingBag } from 'lucide-react';
import { useId, useRef, useState } from 'react';

import { EmptyState } from '@/components/shared/empty-state';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useOffline } from '@/features/live/live-provider';
import { useWakeLock } from '@/hooks/use-wake-lock';

import type { Board } from '../board';
import { type BoardFilter, availableFilters, defaultFilter, matchesFilter } from '../board-view';
import { useStaffStrings } from '../staff-lang';
import { useBoard } from '../use-board';
import { useServerNow } from '../use-server-now';
import { AddDishesSheet } from './add-dishes-sheet';
import { BoardFilters } from './board-filters';
import { TableCard } from './table-card';
import { TableDrawer } from './table-drawer';
import { TakeawayCard } from './takeaway-card';
import { TakeawayDrawer } from './takeaway-drawer';

export type BoardMode = 'staff' | 'admin';

const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3';
const HEADING = 'flex items-center gap-2 text-lg font-semibold text-ink';

/**
 * The live board (spec §13.2 Board, §13.3 Live orders): table cards sorted by
 * table order, filter chips, and a drawer per table. Takeaway orders come
 * first, in a section of their own, while there are any (docs/DECISIONS.md
 * P11-22). Admin mode adds the manager's actions (assign waiters, delete
 * orders, revert statuses, make bills).
 */
export function LiveBoard({ mode }: { mode: BoardMode }) {
  const { data: board } = useBoard();
  const nowMs = useServerNow(board);
  useWakeLock();

  if (!board) return <BoardSkeleton />;
  return <LoadedBoard board={board} mode={mode} nowMs={nowMs} />;
}

function LoadedBoard({ board, mode, nowMs }: { board: Board; mode: BoardMode; nowMs: number }) {
  const ids = useId();
  const t = useStaffStrings();
  const offline = useOffline();
  const [chosenFilter, setChosenFilter] = useState<BoardFilter | null>(null);
  const [openTableId, setOpenTableId] = useState<string | null>(null);
  const [openOrderId, setOpenOrderId] = useState<string | null>(null);
  const [ordering, setOrdering] = useState(false);
  // The takeaway orders there at first; a card that comes later slides in.
  const [atFirst] = useState(() => new Set(board.takeaway.map((order) => order.id)));
  const newOrder = useRef<HTMLButtonElement>(null);
  const tablesSection = useRef<HTMLElement>(null);
  const openCard = useRef<HTMLButtonElement>(null);

  const openOrder = board.takeaway.find((order) => order.id === openOrderId) ?? null;
  // Handed over on another screen: if a voided bill brings it back, its drawer stays closed.
  if (openOrderId !== null && !openOrder) setOpenOrderId(null);

  /** A card leaves with its order, so the focus goes on to the next thing that is there. */
  function focusAfterOrder(): HTMLElement | null {
    if (openCard.current?.isConnected) return openCard.current;
    return newOrder.current?.disabled ? tablesSection.current : newOrder.current;
  }

  const filters = availableFilters(board);
  const filter =
    chosenFilter && filters.includes(chosenFilter) ? chosenFilter : defaultFilter(board);
  const counts = Object.fromEntries(
    filters.map((f) => [
      f,
      board.tables.filter((t) => matchesFilter(t, f, board.myWaiterId)).length,
    ]),
  ) as Record<BoardFilter, number>;
  const tables = board.tables.filter((table) => matchesFilter(table, filter, board.myWaiterId));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="min-w-0">
          <BoardFilters
            filters={filters}
            value={filter}
            counts={counts}
            onChange={setChosenFilter}
          />
        </div>
        <Button
          ref={newOrder}
          size="touch"
          variant="outline"
          aria-haspopup="dialog"
          disabled={offline || !board.canOrder}
          onClick={() => setOrdering(true)}
        >
          <ShoppingBag aria-hidden />
          {t.takeaway.new}
        </Button>
      </div>

      {board.takeaway.length > 0 && (
        <section aria-labelledby={`${ids}-takeaway`} className="flex flex-col gap-3">
          <h2 id={`${ids}-takeaway`} className={HEADING}>
            {t.takeaway.section}{' '}
            <span className="rounded-full bg-surface px-2 text-base text-ink-muted tabular-nums">
              {board.takeaway.length}
            </span>
          </h2>
          <ul className={GRID}>
            {board.takeaway.map((order) => (
              <li key={order.id}>
                <TakeawayCard
                  order={order}
                  nowMs={nowMs}
                  arrived={!atFirst.has(order.id)}
                  onOpen={(card) => {
                    openCard.current = card;
                    setOpenOrderId(order.id);
                  }}
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      <section
        ref={tablesSection}
        tabIndex={-1}
        aria-label={t.board.label}
        className="flex flex-col gap-3 focus-visible:outline-none"
      >
        {board.takeaway.length > 0 && <h2 className={HEADING}>{t.board.label}</h2>}
        {board.tables.length === 0 ? (
          <EmptyState
            icon={LayoutGrid}
            title={t.board.noTables}
            description={
              mode === 'admin'
                ? 'Add tables in Tables & QR to see them here.'
                : t.board.noTablesHint
            }
          />
        ) : tables.length === 0 ? (
          <EmptyState
            icon={LayoutGrid}
            title={t.board.noneInFilter(t.filters[filter])}
            description={t.board.chooseAll}
          />
        ) : (
          <ul className={GRID}>
            {tables.map((table) => (
              <li key={table.id}>
                <TableCard
                  table={table}
                  board={board}
                  nowMs={nowMs}
                  onOpen={() => setOpenTableId(table.id)}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      <TableDrawer
        board={board}
        mode={mode}
        tableId={openTableId}
        nowMs={nowMs}
        onClose={() => setOpenTableId(null)}
      />
      <TakeawayDrawer
        board={board}
        mode={mode}
        order={openOrder}
        nowMs={nowMs}
        onClose={() => setOpenOrderId(null)}
        onGone={() => {
          openCard.current = null;
          setOpenOrderId(null);
        }}
        finalFocus={focusAfterOrder}
      />
      <AddDishesSheet
        board={board}
        mode={mode}
        target={ordering ? { kind: 'takeaway', order: null } : null}
        onClose={() => setOrdering(false)}
        finalFocus={newOrder}
      />
    </div>
  );
}

function BoardSkeleton() {
  const t = useStaffStrings();
  return (
    <div role="status" className="flex flex-col gap-3">
      <span className="sr-only">{t.board.loading}</span>
      <div className="flex gap-2">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-11 w-28 rounded-full" />
        ))}
      </div>
      <div className={GRID}>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <Skeleton key={i} className="h-36 rounded-lg" />
        ))}
      </div>
    </div>
  );
}
