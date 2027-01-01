'use client';

import { cn } from 'cn';
import { PrinterX, XIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { useLive, useOffline } from '@/features/live/live-provider';
import { dishName } from '@/features/ordering/format';
import { minutesSince } from '@/features/orders/board-view';
import { useStaffStrings } from '@/features/orders/staff-lang';
import { useBoard, useBoardAction } from '@/features/orders/use-board';
import { useServerNow } from '@/features/orders/use-server-now';
import { createClient } from '@/lib/supabase/browser';

import { printedTicket } from '../paper';
import { newDeviceId, readPrinterConfig } from '../printer-config';
import { fetchPaperWidth, finishTicket, setTickets, takeTicket } from '../queue';
import { answer } from '../runner';
import { systemPrint } from '../system-print';
import type { KitchenTicket } from '../ticket';
import { ticketTable } from '../view';

/** Print here takes tickets under a name of its own: see newDeviceId. One for this tab. */
let deviceId: string | null = null;
const thisTab = () => (deviceId ??= newDeviceId());

const OK = { ok: true } as const;

type TicketWarningProps = {
  /** A support session sees the tickets and can't do anything about them (docs/DECISIONS.md SA-49). */
  canAct?: boolean;
  className?: string;
};

/**
 * Kitchen tickets that should be on paper by now (docs/DECISIONS.md P11-24), above the board: how many,
 * the one waiting longest, and each of them to print on this device or to drop because the kitchen
 * knows. They come with the board and leave it once they are printed.
 */
export function TicketWarning({ canAct = true, className }: TicketWarningProps) {
  const { data: board } = useBoard();
  const nowMs = useServerNow(board);
  const t = useStaffStrings();
  const [open, setOpen] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const tickets = board?.kitchenTickets ?? [];
  const oldest = tickets[0];
  // All of them are dealt with: the next one to get stuck doesn't open this by itself.
  if (open && !oldest) setOpen(false);

  /** "Tandoor · 4 min" */
  const waiting = (ticket: KitchenTicket) =>
    `${ticket.station} · ${t.elapsed(minutesSince(ticket.createdAt, nowMs))}`;
  const about = oldest && `${ticketTable(oldest, t)} · ${waiting(oldest)}`;

  return (
    <>
      {/* Only how many: read out again when that changes, not every minute. */}
      <p role="status" className="sr-only">
        {oldest && t.tickets.notPrinted(tickets.length)}
      </p>
      {oldest && (
        <section
          aria-label={t.tickets.title}
          className={cn(
            'flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border-2 border-attention bg-surface p-3',
            className,
          )}
        >
          <PrinterX aria-hidden className="size-6 shrink-0 text-attention" />
          <p className="flex min-w-0 flex-1 basis-52 flex-col text-base text-ink">
            <span className="font-semibold">{t.tickets.notPrinted(tickets.length)}</span>{' '}
            <span className="tabular-nums">
              {about && tickets.length > 1 ? t.tickets.oldest(about) : about}
            </span>
          </p>
          <Button
            size="touch"
            variant="outline"
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
          >
            {t.tickets.see}
          </Button>
        </section>
      )}

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="right"
          showCloseButton={false}
          className="gap-0 overflow-y-auto data-[side=right]:w-full sm:max-w-lg"
        >
          <SheetHeader className="gap-2 border-b border-line pr-14">
            <SheetTitle
              ref={title}
              tabIndex={-1}
              className="text-xl font-bold text-ink focus-visible:outline-none"
            >
              {t.tickets.title}
            </SheetTitle>
            <SheetDescription className="text-base text-ink">{t.tickets.hint}</SheetDescription>
          </SheetHeader>
          <ul className="flex flex-col gap-3 p-4">
            {tickets.map((ticket) => (
              <li key={ticket.id}>
                <UnprintedTicket
                  ticket={ticket}
                  waiting={waiting(ticket)}
                  timezone={board!.timezone}
                  canAct={canAct}
                  // The ticket goes, and its buttons with it: the focus stays in here.
                  onPress={() => title.current?.focus()}
                />
              </li>
            ))}
          </ul>
          <SheetClose
            render={<Button variant="ghost" size="icon-touch" className="absolute top-2 right-2" />}
          >
            <XIcon aria-hidden />
            <span className="sr-only">{t.close}</span>
          </SheetClose>
        </SheetContent>
      </Sheet>
    </>
  );
}

function UnprintedTicket({
  ticket,
  waiting,
  timezone,
  canAct,
  onPress,
}: {
  ticket: KitchenTicket;
  waiting: string;
  timezone: string;
  canAct: boolean;
  onPress: () => void;
}) {
  const { restaurantId } = useLive();
  const offline = useOffline();
  const t = useStaffStrings();
  const kot = t.tickets.number(ticket.number);
  const table = ticketTable(ticket, t);

  const queueAgain = useBoardAction({
    action: async () => {
      await setTickets(createClient(), [ticket.id], 'print');
      return OK;
    },
    successMessage: () => t.tickets.waitsAgain(kot),
  });
  /** The browser can't tell whether a person pressed Print or Cancel; only they can. */
  const printHere = useBoardAction({
    action: async () => {
      const client = createClient();
      const paper = readPrinterConfig()?.paper ?? (await fetchPaperWidth(client, restaurantId));
      const { ticket: taken } = await answer((signal) =>
        takeTicket(client, thisTab(), { ticketId: ticket.id }, signal),
      );
      if (!taken) {
        toast(t.tickets.busy);
        return OK;
      }
      const { result } = await systemPrint(printedTicket(taken, timezone), paper);
      await answer((signal) => finishTicket(client, thisTab(), taken.id, result, signal));
      if (result !== 'printed') throw new Error('This browser did not print.');
      toast.success(t.tickets.printedHere(kot), {
        duration: 10_000,
        action: { label: t.tickets.didNotPrint, onClick: () => queueAgain.mutate(undefined) },
      });
      return OK;
    },
  });
  const drop = useBoardAction({
    action: async () => {
      // None: a printer has it at this moment, so it stays until that is done with it.
      if ((await setTickets(createClient(), [ticket.id], 'skip')) === 0) toast(t.tickets.busy);
      return OK;
    },
    optimistic: (board) => ({
      ...board,
      kitchenTickets: board.kitchenTickets?.filter(({ id }) => id !== ticket.id) ?? null,
    }),
  });
  const busy = offline || printHere.isPending || drop.isPending;

  return (
    <article
      aria-label={`${table}, ${kot}`}
      className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-3"
    >
      <div className="flex flex-col gap-0.5">
        <h3 className="text-lg font-bold text-ink">{table}</h3>
        <p className="text-base text-ink-muted tabular-nums">
          {kot} · {waiting}
        </p>
        {ticket.kind !== 'order' && (
          <p className="text-base font-semibold text-attention">{t.tickets[ticket.kind]}</p>
        )}
      </div>
      {ticket.lines.length > 0 && (
        <ul className="flex flex-col gap-1.5 text-base text-ink">
          {ticket.lines.map((line, index) => (
            <li key={index}>
              <span className="font-medium">
                <span className="tabular-nums">{line.quantity} ×</span>{' '}
                {dishName({ name: line.name, variant: line.variant })}
              </span>
              {line.addons.length > 0 && <span> + {line.addons.join(', ')}</span>}
              {line.note && (
                <span className="block text-ink-muted">{t.drawer.note(line.note)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {ticket.note && <p className="text-base text-ink">{t.drawer.note(ticket.note)}</p>}
      {canAct && (
        <div className="flex flex-wrap gap-2">
          <Button
            size="touch"
            disabled={busy}
            focusableWhenDisabled={printHere.isPending}
            onClick={() => printHere.mutate(undefined)}
          >
            {t.tickets.printHere}
            <span className="sr-only"> {kot}</span>
          </Button>
          <Button
            size="touch"
            variant="outline"
            disabled={busy}
            onClick={() => {
              drop.mutate(undefined);
              onPress();
            }}
          >
            {t.tickets.kitchenKnows}
            <span className="sr-only"> {kot}</span>
          </Button>
        </div>
      )}
    </article>
  );
}
