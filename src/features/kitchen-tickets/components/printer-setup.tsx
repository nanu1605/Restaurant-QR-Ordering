'use client';

import {
  Bluetooth,
  ChevronDown,
  CircleCheck,
  type LucideIcon,
  Monitor,
  PrinterX,
} from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useId, useState } from 'react';

import { EmptyState } from '@/components/shared/empty-state';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { PaperWidth } from '@/features/billing/bill';

import { testTicket } from '../paper';
import { type PrinterConfig, type PrinterMethod, savePrinterSetup } from '../printer-config';
import {
  bluetoothPrinter,
  inAppWindow,
  possiblePrinters,
  printTicket,
  shortcutLine,
} from '../printers';
import type { KitchenTicketState } from '../ticket';
import { CopyLine } from './copy-line';
import { usePrinterStrings } from './printer-status';

export type SetupStep = 'stations' | 'connection' | 'shortcut' | 'bluetooth' | 'test';

const METHOD_ICONS: Record<PrinterMethod, LucideIcon> = { system: Monitor, serial: Bluetooth };
const WIDTHS = ['80mm', '58mm'] as const satisfies readonly PaperWidth[];
const STEPS = 'flex list-decimal flex-col gap-3 pl-6 text-base text-ink marker:font-semibold';
const CHOICE =
  'flex min-h-11 items-center gap-3 rounded-lg border border-input px-3 py-2 text-base text-ink hover:bg-muted';

/** Words that appear after a tap take the focus, so they are read out and the keys go on there. */
const takeFocus = (element: HTMLElement | null) => element?.focus();

type PrinterSetupProps = {
  tickets: KitchenTicketState;
  appUrl: string;
  /** How this device was set up before. */
  config: PrinterConfig | null;
  /** Where to begin, when not at the beginning. */
  startAt?: SetupStep;
  /** Called once printing was started, and when nothing is to change. */
  onDone: () => void;
};

/**
 * Setting up this device as a kitchen printer (docs/DECISIONS.md P11-24), one thing at a time: which
 * stations, how the printer is connected, what that needs, and a test ticket before it starts. What
 * there is nothing to choose about isn't asked.
 */
export function PrinterSetup({ tickets, appUrl, config, startAt, onDone }: PrinterSetupProps) {
  const t = usePrinterStrings();
  const { setup } = t;
  const { stations } = tickets;
  const [possible] = useState(possiblePrinters);
  const [method, setMethod] = useState(
    config && possible.includes(config.method) ? config.method : possible[0],
  );
  const [paper, setPaper] = useState(config?.paper ?? tickets.paperWidth);
  // The stations that don't print here, so one that is added meanwhile does.
  const [without, setWithout] = useState<ReadonlySet<string>>(() => {
    const before = config?.stationIds;
    const others = stations.filter(({ id }) => before && !before.includes(id)).map(({ id }) => id);
    return new Set(others.length < stations.length ? others : []);
  });
  // The shortcut's own window needs no shortcut, unless someone asks how to make one.
  const [withShortcut, setWithShortcut] = useState(() => startAt === 'shortcut' || !inAppWindow());

  const steps: SetupStep[] = [
    ...(stations.length > 1 ? (['stations'] as const) : []),
    ...(possible.length > 1 ? (['connection'] as const) : []),
    ...(method === 'serial' ? (['bluetooth'] as const) : []),
    ...(method === 'system' && withShortcut ? (['shortcut'] as const) : []),
    'test',
  ];
  const [step, setStep] = useState(startAt ?? steps[0]!);
  // A step that follows a tap takes the focus to its heading; the first one on a new page doesn't.
  const [moved, setMoved] = useState(config !== null);
  const at = Math.max(0, steps.indexOf(step));
  const go = (to: SetupStep) => {
    setStep(to);
    setMoved(true);
  };
  const next = () => go(steps[at + 1] ?? 'test');

  if (!method) {
    return (
      <EmptyState
        icon={PrinterX}
        title={setup.impossible.title}
        description={setup.impossible.hint}
        className="bg-surface"
      />
    );
  }

  const here = stations.filter(({ id }) => !without.has(id));
  const start = () => {
    savePrinterSetup({
      method,
      paper,
      // All of them, those that come later too.
      stationIds: here.length === stations.length ? null : here.map(({ id }) => id),
      running: true,
    });
    onDone();
  };

  const frame: Frame = {
    count: steps.length > 1 ? setup.step(at + 1, steps.length) : null,
    takesFocus: moved,
    onBack: at > 0 ? () => go(steps[at - 1]!) : undefined,
    onCancel: config ? onDone : undefined,
  };
  let card: ReactNode;
  switch (steps[at]) {
    case 'stations':
      card = (
        <StepCard
          {...frame}
          title={setup.stations.title}
          hint={setup.stations.hint}
          action={
            <Button size="touch" disabled={here.length === 0} onClick={next}>
              {setup.next}
            </Button>
          }
        >
          <ul className="flex flex-col gap-2">
            {stations.map(({ id, name }) => (
              <li key={id}>
                <label className={CHOICE}>
                  <Checkbox
                    className="size-5"
                    checked={!without.has(id)}
                    onCheckedChange={(checked) =>
                      setWithout((before) => {
                        const after = new Set(before);
                        if (checked) after.delete(id);
                        else after.add(id);
                        return after;
                      })
                    }
                  />
                  <span className="min-w-0 wrap-anywhere">{name}</span>
                </label>
              </li>
            ))}
          </ul>
          <p role="status" className="text-base font-medium text-destructive empty:sr-only">
            {here.length === 0 && setup.stations.none}
          </p>
        </StepCard>
      );
      break;
    case 'connection':
      card = (
        <StepCard {...frame} title={setup.connection.title}>
          <ul className="grid gap-3 sm:grid-cols-2">
            {possible.map((option) => {
              const Icon = METHOD_ICONS[option];
              return (
                <li key={option}>
                  <button
                    type="button"
                    className="flex h-full min-h-24 w-full items-start gap-3 rounded-lg border border-input bg-surface p-4 text-left hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                    onClick={() => {
                      setMethod(option);
                      go(option === 'serial' ? 'bluetooth' : withShortcut ? 'shortcut' : 'test');
                    }}
                  >
                    <Icon aria-hidden className="mt-0.5 size-6 shrink-0 text-ink-muted" />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-lg leading-snug font-semibold text-ink">
                        {setup.connection[option].title}
                      </span>{' '}
                      <span className="text-base text-ink-muted">
                        {setup.connection[option].hint}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </StepCard>
      );
      break;
    case 'shortcut':
      card = (
        <StepCard
          {...frame}
          title={setup.shortcut.title}
          hint={setup.shortcut.hint}
          action={
            <Button size="touch" variant="outline" onClick={next}>
              {setup.shortcut.here}
            </Button>
          }
        >
          <ShortcutSteps appUrl={appUrl} />
          <p className="text-base text-ink">{setup.shortcut.hereHint}</p>
        </StepCard>
      );
      break;
    case 'bluetooth':
      card = <BluetoothStep frame={frame} onNext={next} onlyOne={possible.length === 1} />;
      break;
    default:
      card = (
        <TestStep
          frame={frame}
          method={method}
          paper={paper}
          onPaper={setPaper}
          station={(here[0] ?? stations[0])?.name ?? t.title}
          timezone={tickets.timezone}
          canSkip={config !== null}
          onStart={start}
          onHelp={() => {
            setWithShortcut(true);
            go(method === 'system' ? 'shortcut' : 'bluetooth');
          }}
        />
      );
  }
  return (
    <div className="flex flex-col gap-4">
      <p className="text-base text-ink-muted">{config?.running ? setup.paused : setup.intro}</p>
      {/* A step starts afresh each time. */}
      <Fragment key={steps[at]}>{card}</Fragment>
    </div>
  );
}

type Frame = {
  /** "Step 2 of 4" */
  count: string | null;
  takesFocus: boolean;
  onBack?: () => void;
  onCancel?: () => void;
};

/** One step: what it is about, and its buttons below. */
function StepCard({
  count,
  takesFocus,
  onBack,
  onCancel,
  title,
  hint,
  action,
  children,
}: Frame & { title: string; hint?: string; action?: ReactNode; children: ReactNode }) {
  const t = usePrinterStrings().setup;
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-4"
    >
      <div className="flex flex-col gap-1">
        {count && <p className="text-base text-ink-muted tabular-nums">{count}</p>}
        <h2
          ref={takesFocus ? takeFocus : undefined}
          id={id}
          tabIndex={-1}
          className="text-xl leading-snug font-bold text-ink focus-visible:outline-none"
        >
          {title}
        </h2>
        {hint && <p className="text-base text-ink">{hint}</p>}
      </div>
      {children}
      {(onBack || onCancel || action) && (
        <div className="flex flex-wrap gap-2 border-t border-line pt-4">
          {action}
          {onBack && (
            <Button size="touch" variant="outline" onClick={onBack}>
              {t.back}
            </Button>
          )}
          {onCancel && (
            <Button size="touch" variant="ghost" onClick={onCancel}>
              {t.cancel}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

const NeedsPc = () => (
  <p className="text-base text-ink-muted">{usePrinterStrings().setup.connection.needsPc}</p>
);

/** How to open this page so that Chrome prints without asking, and how to pick another printer. */
function ShortcutSteps({ appUrl }: { appUrl: string }) {
  const { shortcut, twoPrinters } = usePrinterStrings().setup;
  return (
    <>
      <ol className={STEPS}>
        <li>{shortcut.makeDefault}</li>
        <li>{shortcut.create}</li>
        <li>
          <div className="flex flex-col gap-2">
            {shortcut.paste}
            <CopyLine label={shortcut.line} line={shortcutLine(appUrl)} />
          </div>
        </li>
        <li>{shortcut.name}</li>
        <li>{shortcut.startup}</li>
        <li>{shortcut.open}</li>
      </ol>
      <details className="group rounded-lg border border-line px-3">
        <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 text-base font-medium text-ink">
          {twoPrinters.title}
          <ChevronDown
            aria-hidden
            className="size-5 shrink-0 text-ink-muted group-open:rotate-180"
          />
        </summary>
        <div className="flex flex-col gap-3 pb-3">
          <p className="text-base text-ink">{twoPrinters.hint}</p>
          <ol className={STEPS}>
            <li>{twoPrinters.close}</li>
            <li>
              <div className="flex flex-col gap-2">
                {twoPrinters.run}
                <CopyLine label={twoPrinters.line} line={shortcutLine(appUrl, false)} />
              </div>
            </li>
            <li>{twoPrinters.choose}</li>
            <li>{twoPrinters.reopen}</li>
          </ol>
        </div>
      </details>
    </>
  );
}

function BluetoothStep({
  frame,
  onNext,
  onlyOne,
}: {
  frame: Frame;
  onNext: () => void;
  /** Bluetooth is all this browser can do, so nobody was asked. */
  onlyOne: boolean;
}) {
  const t = usePrinterStrings().setup;
  const [state, setState] = useState<'none' | 'chosen' | 'missed'>('none');

  useEffect(() => {
    let left = false;
    void bluetoothPrinter()
      ?.chosen()
      .then((chosen) => {
        if (chosen && !left) setState('chosen');
      });
    return () => {
      left = true;
    };
  }, []);

  async function choose() {
    if (await bluetoothPrinter()?.choose()) onNext();
    else if (state !== 'chosen') setState('missed');
  }

  const chosen = state === 'chosen';
  return (
    <StepCard
      {...frame}
      title={t.bluetooth.title}
      action={
        chosen && (
          <Button size="touch" onClick={onNext}>
            {t.next}
          </Button>
        )
      }
    >
      <ol className={STEPS}>
        <li>{t.bluetooth.turnOn}</li>
        <li>{t.bluetooth.pair}</li>
        <li>{t.bluetooth.pick}</li>
      </ol>
      <div className="flex flex-wrap items-center gap-3">
        <Button size="touch" variant={chosen ? 'outline' : 'default'} onClick={() => void choose()}>
          <Bluetooth aria-hidden />
          {chosen ? t.bluetooth.chooseAnother : t.bluetooth.choose}
        </Button>
        {chosen && (
          <span className="inline-flex items-center gap-2 text-base text-ink">
            <CircleCheck aria-hidden className="size-5 shrink-0 text-status-served" />
            {t.bluetooth.chosen}
          </span>
        )}
      </div>
      <p role="status" className="text-base font-medium text-destructive empty:sr-only">
        {state === 'missed' && t.bluetooth.noneChosen}
      </p>
      {onlyOne && <NeedsPc />}
    </StepCard>
  );
}

function TestStep({
  frame,
  method,
  paper,
  onPaper,
  station,
  timezone,
  canSkip,
  onStart,
  onHelp,
}: {
  frame: Frame;
  method: PrinterMethod;
  paper: PaperWidth;
  onPaper: (paper: PaperWidth) => void;
  station: string;
  timezone: string;
  /** It printed here before, so a test isn't a must. */
  canSkip: boolean;
  onStart: () => void;
  /** Back to the step that puts right what went wrong. */
  onHelp: () => void;
}) {
  const t = usePrinterStrings();
  const { test } = t.setup;
  const ids = useId();
  const [state, setState] = useState<'new' | 'printing' | 'asking' | 'works' | 'wrong' | 'failed'>(
    'new',
  );

  async function print() {
    setState('printing');
    const ticket = testTicket(station, timezone);
    const printed = await printTicket(method, ticket, paper).catch(() => null);
    setState(printed?.result === 'printed' ? 'asking' : 'failed');
  }

  const help = state === 'wrong' || state === 'failed';
  return (
    <StepCard
      {...frame}
      title={test.title}
      action={
        state === 'works' ? (
          <Button size="touch" onClick={onStart}>
            {t.start}
          </Button>
        ) : (
          canSkip && (
            <Button size="touch" variant="outline" onClick={onStart}>
              {test.skip}
            </Button>
          )
        )
      }
    >
      <div className="flex flex-col gap-2">
        <p id={`${ids}-paper`} className="text-base font-medium text-ink">
          {test.paper}
        </p>
        <RadioGroup
          aria-labelledby={`${ids}-paper`}
          value={paper}
          onValueChange={(value) => {
            onPaper(value as PaperWidth);
            setState('new');
          }}
          className="flex flex-wrap gap-2"
        >
          {WIDTHS.map((width) => (
            <label key={width} className={CHOICE}>
              <RadioGroupItem value={width} /> {test.widths[width]}
            </label>
          ))}
        </RadioGroup>
      </div>
      <Button
        size="touch"
        variant={state === 'new' || state === 'printing' ? 'default' : 'outline'}
        className="self-start"
        disabled={state === 'printing'}
        focusableWhenDisabled
        onClick={() => void print()}
      >
        {state === 'printing' ? test.printing : state === 'new' ? test.print : test.again}
      </Button>

      {state === 'asking' && (
        <div
          role="group"
          aria-labelledby={`${ids}-question`}
          className="flex flex-col gap-3 rounded-lg border-2 border-brand p-4"
        >
          <p
            ref={takeFocus}
            id={`${ids}-question`}
            tabIndex={-1}
            className="text-lg font-semibold text-ink focus-visible:outline-none"
          >
            {test.question}
          </p>
          <div className="flex gap-2">
            <Button size="touch" className="min-w-20" onClick={() => setState('works')}>
              {test.yes}
            </Button>
            <Button
              size="touch"
              variant="outline"
              className="min-w-20"
              onClick={() => setState('wrong')}
            >
              {test.no}
            </Button>
          </div>
        </div>
      )}
      {state === 'works' && (
        <p
          ref={takeFocus}
          tabIndex={-1}
          className="flex items-start gap-2 text-base text-ink focus-visible:outline-none"
        >
          <CircleCheck aria-hidden className="mt-0.5 size-5 shrink-0 text-status-served" />
          {test.works}
        </p>
      )}
      {help && (
        <div className="flex flex-col gap-3 rounded-lg border-2 border-attention p-4">
          <p
            ref={takeFocus}
            tabIndex={-1}
            className="text-lg font-semibold text-ink focus-visible:outline-none"
          >
            {state === 'failed' ? test.failed : test.help}
          </p>
          <ul className="flex list-disc flex-col gap-2 pl-5 text-base text-ink">
            {method === 'system' ? (
              <>
                {state === 'wrong' && <li>{test.askedFirst}</li>}
                <li>{test.nothing}</li>
              </>
            ) : (
              <li>{test.bluetooth}</li>
            )}
            {state === 'wrong' && <li>{test.cutOff}</li>}
          </ul>
          <Button size="touch" variant="outline" className="self-start" onClick={onHelp}>
            {method === 'system' ? test.shortcutSteps : t.setup.bluetooth.chooseAnother}
          </Button>
        </div>
      )}
    </StepCard>
  );
}
