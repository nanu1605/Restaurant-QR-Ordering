'use client';

import { CirclePause, Settings } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { toast } from 'sonner';

import { EmptyState } from '@/components/shared/empty-state';
import { Button, buttonVariants } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useOffline } from '@/features/live/live-provider';
import { useVersionCheck } from '@/features/new-version/use-version-check';
import { useStaffStrings } from '@/features/orders/staff-lang';
import { useHydrated } from '@/hooks/use-hydrated';
import { useWakeLock } from '@/hooks/use-wake-lock';

import {
  type PrinterConfig,
  readPrinterConfig,
  savePrinterSetup,
  subscribePrinterConfig,
} from '../printer-config';
import { releasePrinter } from '../printers';
import { SignedOutError } from '../runner';
import { NO_SESSION, type PrinterSession, printerSession } from '../session';
import type { KitchenTicketState } from '../ticket';
import { useKitchenTickets, useRefreshTickets, useTicketEvents } from '../use-tickets';
import { printerStatus, stationNames } from '../view';
import { PrinterSetup, type SetupStep } from './printer-setup';
import { StatusCard, usePrinterStrings } from './printer-status';
import { TicketLists } from './ticket-lists';

type PrinterScreenProps = {
  /** The restaurant's, for the times on the tickets. */
  timezone: string;
  /** This app's address, for the shortcut. */
  appUrl: string;
  /** An owner or manager, who may turn kitchen tickets on. */
  canSetUp: boolean;
};

/**
 * The page on the device beside the kitchen's printer (spec §13.2, docs/DECISIONS.md P11-24). Once the
 * device is set up it prints by itself for as long as the page is open, and starts again by itself
 * after a reload, a power cut or a new version.
 */
export function PrinterScreen({ timezone, appUrl, canSetUp }: PrinterScreenProps) {
  const t = usePrinterStrings();
  const hydrated = useHydrated();
  const config = useSyncExternalStore(subscribePrinterConfig, readPrinterConfig, () => null);
  const { data: tickets, error } = useKitchenTickets(config?.stationIds ?? null);
  const [changing, setChanging] = useState<{ startAt?: SetupStep } | null>(null);
  const session = useMemo(
    () => (config?.running && !changing ? printerSession(config, timezone) : NO_SESSION),
    [config, changing, timezone],
  );
  // Every change may be one that a claim passed over a moment ago, so each one wakes the runner.
  useTicketEvents(() => session.wake());
  useVersionCheck(() => !error && session.get().state.status !== 'printing');
  useWakeLock();
  useEffect(() => () => void releasePrinter(), []);

  const stations = config && tickets ? stationNames(config.stationIds, tickets.stations) : null;
  let body: ReactNode;
  if (!hydrated) {
    body = <Loading />;
  } else if (tickets && !tickets.enabled) {
    body = <TicketsOff canSetUp={canSetUp} />;
  } else if (config && !changing) {
    body = (
      <PrinterPanel
        session={session}
        config={config}
        tickets={tickets}
        listError={error}
        stations={stations}
        onChange={(startAt) => setChanging({ startAt })}
      />
    );
  } else if (tickets) {
    body = (
      <PrinterSetup
        tickets={tickets}
        appUrl={appUrl}
        config={config}
        startAt={changing?.startAt}
        onDone={() => setChanging(null)}
      />
    );
  } else if (error) {
    const signedOut = error instanceof SignedOutError;
    body = (
      <StatusCard status={signedOut ? 'signed-out' : 'offline'}>
        {signedOut && <LogInLink />}
      </StatusCard>
    );
  } else {
    body = <Loading />;
  }

  return (
    <div className="flex w-full max-w-3xl flex-col gap-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h1 className="text-xl font-bold text-ink">{t.title}</h1>
        {stations && tickets?.enabled && !changing && (
          <p className="text-lg font-semibold text-ink">
            {config?.stationIds === null && stations.length > 1
              ? t.allStations
              : stations.join(', ')}
          </p>
        )}
      </div>
      {body}
    </div>
  );
}

type PrinterPanelProps = {
  session: PrinterSession;
  config: PrinterConfig;
  tickets: KitchenTicketState | undefined;
  listError: Error | null;
  /** The names of the stations it prints for; null when they are gone, or not known yet. */
  stations: string[] | null;
  onChange: (startAt?: SetupStep) => void;
};

/** How printing goes, its buttons, and the tickets. */
function PrinterPanel({
  session,
  config,
  tickets,
  listError,
  stations,
  onChange,
}: PrinterPanelProps) {
  const t = usePrinterStrings();
  const staff = useStaffStrings();
  const offline = useOffline();
  const refresh = useRefreshTickets();
  const printing = useSyncExternalStore(session.subscribe, session.get, NO_SESSION.get);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    if (!tickets) return;
    // The server answers again, or there is something to print: no need to wait any longer.
    const idle = session.get().state.status === 'ready';
    if (!idle || tickets.waiting.some(({ claimable }) => claimable)) session.wake();
  }, [tickets, session]);
  useEffect(() => {
    window.addEventListener('online', session.tryNow);
    return () => window.removeEventListener('online', session.tryNow);
  }, [session]);

  const status = config.running
    ? printerStatus({
        printing,
        listError,
        offline,
        stationsGone: tickets !== undefined && stations === null,
      })
    : 'stopped';

  async function test() {
    setTesting(true);
    const result = await session.test(stations?.[0] ?? t.title).catch(() => null);
    setTesting(false);
    if (result === 'printed') {
      toast.success(t.testSent);
      session.tryNow();
    } else {
      toast.error(t.testFailed);
    }
  }

  const canTest = !['stopped', 'elsewhere', 'signed-out', 'off'].includes(status);
  // One button all along, so it keeps the focus when Stop turns into Start.
  const toggle = (
    <Button
      key="toggle"
      size="touch"
      variant={config.running ? 'outline' : 'default'}
      onClick={() => savePrinterSetup({ ...config, running: !config.running })}
    >
      {config.running ? t.stop : t.start}
    </Button>
  );
  return (
    <>
      <StatusCard
        status={status}
        title={
          status === 'printing' && printing.state.status === 'printing'
            ? t.printingTicket(staff.tickets.number(printing.state.ticket.number))
            : undefined
        }
      >
        <div className="flex flex-col gap-1 text-base text-ink-muted">
          <p>
            {t.paper[config.paper]} · {t.method[config.method]}
          </p>
          {config.running && <p>{t.keepOpen}</p>}
          {(status === 'ready' || status === 'printing') && <p>{t.nothingComes[config.method]}</p>}
        </div>
        <div className="flex flex-wrap gap-1.5 sm:gap-2">
          {!config.running && toggle}
          {(status === 'printer-problem' || status === 'offline') && (
            <Button
              key="again"
              size="touch"
              onClick={() => {
                session.tryNow();
                void refresh();
              }}
            >
              {t.tryNow}
            </Button>
          )}
          {status === 'signed-out' && <LogInLink key="log-in" />}
          {status === 'asked' && (
            <Button key="how" size="touch" onClick={() => onChange('shortcut')}>
              {t.showHow}
            </Button>
          )}
          {canTest && (
            <Button
              key="test"
              size="touch"
              variant="outline"
              disabled={testing}
              focusableWhenDisabled
              onClick={() => void test()}
            >
              {t.testTicket}
            </Button>
          )}
          <Button
            key="change"
            size="touch"
            variant={status === 'stations-gone' ? 'default' : 'outline'}
            onClick={() => onChange()}
          >
            {t.change}
          </Button>
          {config.running && toggle}
        </div>
      </StatusCard>
      {tickets ? <TicketLists tickets={tickets} /> : !listError && <Loading />}
    </>
  );
}

function TicketsOff({ canSetUp }: { canSetUp: boolean }) {
  const t = usePrinterStrings();
  return (
    <EmptyState
      icon={CirclePause}
      title={t.status.off.title}
      description={t.off.hint}
      className="bg-surface"
      action={
        canSetUp && (
          <Link
            href="/admin/settings?tab=kitchen"
            prefetch={false}
            className={buttonVariants({ size: 'touch' })}
          >
            <Settings aria-hidden />
            {t.off.settings}
          </Link>
        )
      }
    />
  );
}

/** Back to this page after logging in, where printing goes on by itself. */
function LogInLink() {
  const t = usePrinterStrings();
  return (
    <Link
      href="/login?next=/staff/printer"
      prefetch={false}
      className={buttonVariants({ size: 'touch' })}
    >
      {t.logIn}
    </Link>
  );
}

function Loading() {
  const t = usePrinterStrings();
  return (
    <div role="status" className="flex flex-col gap-3">
      <span className="sr-only">{t.loading}</span>
      <Skeleton className="h-36 rounded-lg" />
      <Skeleton className="h-20 rounded-lg" />
    </div>
  );
}
