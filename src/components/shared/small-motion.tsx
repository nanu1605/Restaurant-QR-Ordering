'use client';

import { cn } from 'cn';
import { type ReactNode, useState } from 'react';

/**
 * The two small motions of a split bill (docs/DECISIONS.md P11-23), in CSS (globals.css) and only
 * when something changes on screen: nothing moves on first paint or under reduced motion.
 */

/** Fades its content in again each time `value` changes. */
export function FadeOnChange({
  value,
  className,
  children,
}: {
  value: string | number;
  className?: string;
  children: ReactNode;
}) {
  const [shown, setShown] = useState({ value, changes: 0 });
  if (shown.value !== value) setShown({ value, changes: shown.changes + 1 });
  return (
    <span key={shown.changes} className={cn(shown.changes > 0 && 'amount-fade', className)}>
      {children}
    </span>
  );
}

/** A tick in a circle. With `draw`, it draws itself as it appears. Always beside words. */
export function Tick({ draw, className }: { draw: boolean; className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('size-5 shrink-0 text-status-served', className)}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="m8 12.5 2.7 2.7L16 9.5" pathLength="1" className={cn(draw && 'tick-draw')} />
    </svg>
  );
}
