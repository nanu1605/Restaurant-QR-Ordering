'use client';

import { cn } from 'cn';
import {
  AppWindow,
  CircleCheck,
  CirclePause,
  CloudOff,
  LoaderCircle,
  LogIn,
  type LucideIcon,
  Printer,
  PrinterX,
  TriangleAlert,
} from 'lucide-react';
import type { ReactNode } from 'react';

import { useStaffLang } from '@/features/orders/staff-lang';

import { PRINTER_STRINGS, type PrinterStrings } from '../strings';
import type { PrinterStatus } from '../view';

/** The printer page's words, in the worker panel's language. */
export const usePrinterStrings = (): PrinterStrings => PRINTER_STRINGS[useStaffLang()];

/** The card's thick edge, as a table's on the board, and its icon. Never without the words. */
const LOOK: Record<PrinterStatus | 'stopped', { icon: LucideIcon; edge: string; tone: string }> = {
  ready: {
    icon: CircleCheck,
    edge: 'border-l-status-served',
    tone: 'text-status-served',
  },
  printing: {
    icon: Printer,
    edge: 'border-l-status-preparing',
    tone: 'text-status-preparing',
  },
  checking: { icon: LoaderCircle, edge: 'border-l-line', tone: 'text-ink-muted' },
  stopped: { icon: CirclePause, edge: 'border-l-line', tone: 'text-ink-muted' },
  off: { icon: CirclePause, edge: 'border-l-line', tone: 'text-ink-muted' },
  'printer-problem': {
    icon: PrinterX,
    edge: 'border-l-attention',
    tone: 'text-attention',
  },
  offline: { icon: CloudOff, edge: 'border-l-attention', tone: 'text-attention' },
  'signed-out': { icon: LogIn, edge: 'border-l-attention', tone: 'text-attention' },
  elsewhere: { icon: AppWindow, edge: 'border-l-attention', tone: 'text-attention' },
  'stations-gone': { icon: TriangleAlert, edge: 'border-l-attention', tone: 'text-attention' },
  asked: { icon: TriangleAlert, edge: 'border-l-attention', tone: 'text-attention' },
};

type StatusCardProps = {
  status: PrinterStatus | 'stopped';
  /** Instead of the status's own title: which ticket is printing. */
  title?: string;
  /** Below the words: how the device is set up, and its buttons. */
  children?: ReactNode;
};

/**
 * How the printer is doing, large enough to read from across the kitchen, and what to do about it
 * (docs/DECISIONS.md P11-24). Read out as it changes.
 */
export function StatusCard({ status, title, children }: StatusCardProps) {
  const t = usePrinterStrings();
  const { icon: Icon, edge, tone } = LOOK[status];
  return (
    <section
      aria-label={t.title}
      className={cn(
        'flex flex-col gap-4 rounded-lg border border-l-8 border-line bg-surface p-4',
        edge,
      )}
    >
      <div role="status" className="flex items-start gap-3">
        <Icon
          aria-hidden
          className={cn(
            'mt-0.5 size-9 shrink-0',
            tone,
            status === 'checking' && 'motion-safe:animate-spin',
          )}
        />
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-2xl leading-tight font-bold text-ink">
            {title ?? t.status[status].title}
          </p>
          <p className="text-base text-ink">{t.status[status].hint}</p>
        </div>
      </div>
      {children}
    </section>
  );
}
