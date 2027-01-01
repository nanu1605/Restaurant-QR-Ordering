'use client';

import { cn } from 'cn';
import { type ReactNode, type Ref, useId, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { formatClockTime } from '@/features/ordering/format';
import { minutesSince } from '@/features/orders/board-view';
import { useStaffStrings } from '@/features/orders/staff-lang';
import { useServerNow } from '@/features/orders/use-server-now';
import { createClient } from '@/lib/supabase/browser';

import { setTickets } from '../queue';
import type { KitchenTicket, KitchenTicketState } from '../ticket';
import { useRefreshTickets } from '../use-tickets';
import { type Arrivals, dishesInLine, noteArrivals, splitWaiting, ticketTable } from '../view';
import { usePrinterStrings } from './printer-status';

/** Which tickets are new since the page opened, for the slide. */
function useArrivals(tickets: KitchenTicketState): Arrivals {
  const [noted, setNoted] = useState(() => ({ tickets, arrivals: noteArrivals(null, tickets) }));
  if (noted.tickets === tickets) return noted.arrivals;
  const arrivals = noteArrivals(noted.arrivals, tickets);
  setNoted({ tickets, arrivals });
  return arrivals;
}

/**
 * The tickets below the printer's status (docs/DECISIONS.md P11-24): those on their way, the older
 * ones that wait for a person, and the last ones printed, each with Print again.
 */
export function TicketLists({ tickets }: { tickets: KitchenTicketState }) {
  const t = usePrinterStrings().lists;
  const staff = useStaffStrings();
  const refresh = useRefreshTickets();
  const arrivals = useArrivals(tickets);
  const nowMs = useServerNow(tickets);
  const [busy, setBusy] = useState<string | null>(null);
  const waiting = useRef<HTMLHeadingElement>(null);
  const { coming, older } = splitWaiting(tickets);
  const manyStations = tickets.stations.length > 1;

  /** One change to the queue at a time; the lists then show what came of it. */
  async function change(what: string, ids: string[], action: 'print' | 'skip') {
    setBusy(what);
    try {
      return await setTickets(createClient(), ids, action);
    } catch (error) {
      toast.error(error instanceof TypeError ? staff.network : staff.generic);
      return null;
    } finally {
      await refresh();
      setBusy(null);
    }
  }

  async function printAgain(ticket: KitchenTicket) {
    if ((await change(ticket.id, [ticket.id], 'print')) === 0) toast(t.notNeeded);
  }

  /** The older ones are gone after this, and their buttons with them: the focus goes on above. */
  async function decide(action: 'print' | 'skip') {
    const ids = older.map(({ id }) => id);
    const count = await change('older', ids, action);
    if (!count) return;
    waiting.current?.focus();
    if (action === 'print') return;
    toast(t.cleared(count), {
      duration: 10_000,
      action: { label: t.printAfterAll, onClick: () => void change('older', ids, 'print') },
    });
  }

  const row = (
    ticket: KitchenTicket,
    list: 'waiting' | 'printed',
    state: string,
    more?: ReactNode,
  ) => (
    <TicketRow
      key={ticket.id}
      ticket={ticket}
      station={manyStations}
      state={state}
      slides={arrivals.get(ticket.id) === list}
    >
      {more}
    </TicketRow>
  );
  const since = (ticket: KitchenTicket) => staff.elapsed(minutesSince(ticket.createdAt, nowMs));

  return (
    <>
      <TicketList heading={waiting} title={t.waiting} count={coming.length} empty={t.noneWaiting}>
        {coming.map((ticket) =>
          row(
            ticket,
            'waiting',
            ticket.status === 'printing' ? t.isPrinting : `${t.isWaiting} · ${since(ticket)}`,
          ),
        )}
      </TicketList>

      {older.length > 0 && (
        <TicketList
          title={t.older}
          count={older.length}
          intro={
            <div className="flex flex-col gap-3 border-b border-line p-3">
              <p className="text-base text-ink">{t.olderHint}</p>
              <div className="flex flex-wrap gap-2">
                <Button size="touch" disabled={busy !== null} onClick={() => void decide('print')}>
                  {t.printAll}
                </Button>
                <Button
                  size="touch"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => void decide('skip')}
                >
                  {t.clear}
                </Button>
              </div>
            </div>
          }
        >
          {older.map((ticket) => row(ticket, 'waiting', since(ticket)))}
        </TicketList>
      )}

      <TicketList title={t.printed} empty={t.nonePrinted}>
        {tickets.printed.map((ticket) =>
          row(
            ticket,
            'printed',
            formatClockTime(ticket.printedAt ?? ticket.createdAt, tickets.timezone),
            <Button
              size="touch"
              variant="outline"
              disabled={busy !== null}
              focusableWhenDisabled={busy === ticket.id}
              onClick={() => void printAgain(ticket)}
            >
              {t.printAgain}
              <span className="sr-only"> {staff.tickets.number(ticket.number)}</span>
            </Button>,
          ),
        )}
      </TicketList>
    </>
  );
}

function TicketList({
  heading,
  title,
  count,
  intro,
  empty,
  children,
}: {
  heading?: Ref<HTMLHeadingElement>;
  title: string;
  count?: number;
  intro?: ReactNode;
  empty?: string;
  children: ReactNode[];
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2
        ref={heading}
        id={id}
        tabIndex={heading ? -1 : undefined}
        className="flex items-center gap-2 text-lg font-semibold text-ink focus-visible:outline-none"
      >
        {title}{' '}
        {count !== undefined && (
          <span className="rounded-full bg-surface px-2 text-base text-ink-muted tabular-nums">
            {count}
          </span>
        )}
      </h2>
      {children.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line px-4 py-4 text-base text-ink-muted">
          {empty}
        </p>
      ) : (
        <div className="rounded-lg border border-line bg-surface">
          {intro}
          <ul className="divide-y divide-line">{children}</ul>
        </div>
      )}
    </section>
  );
}

function TicketRow({
  ticket,
  station,
  state,
  slides,
  children,
}: {
  ticket: KitchenTicket;
  /** Whether to say which station it is for. */
  station: boolean;
  state: string;
  /** It is new here, so it slides out, once. */
  slides: boolean;
  children?: ReactNode;
}) {
  const t = usePrinterStrings().lists;
  const staff = useStaffStrings();
  const dishes = dishesInLine(ticket);
  const marks = [
    ...(ticket.kind === 'order' ? [] : [staff.tickets[ticket.kind]]),
    ...(ticket.again ? [t.reprint] : []),
  ];
  return (
    <li
      data-ticket={ticket.number}
      className={cn(
        'flex flex-wrap items-center gap-x-4 gap-y-2 p-3',
        slides && 'ticket-slide-out',
      )}
    >
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
        <p className="flex flex-wrap items-baseline gap-x-2 text-base text-ink">
          <span className="text-lg font-bold">{ticketTable(ticket, staff)}</span>{' '}
          <span className="font-semibold whitespace-nowrap tabular-nums">
            {staff.tickets.number(ticket.number)}
          </span>{' '}
          {marks.map((mark) => (
            <span
              key={mark}
              className="rounded-md border border-attention px-1.5 text-sm font-semibold text-attention"
            >
              {mark}
            </span>
          ))}
        </p>
        {dishes && <p className="truncate text-base text-ink">{dishes}</p>}
        <p className="text-sm text-ink-muted">
          {[...(station ? [ticket.station] : []), state].join(' · ')}
        </p>
      </div>
      {children}
    </li>
  );
}
