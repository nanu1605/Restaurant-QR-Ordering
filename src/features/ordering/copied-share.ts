import { useSyncExternalStore } from 'react';

/**
 * What a phone's share was when its guest pressed Copy (docs/DECISIONS.md P11-23). If the split has
 * changed since, "I've paid" would tell the staff an amount the guest never sent, so the card asks
 * first. In sessionStorage, as a phone may drop the page while the UPI app is open; in memory where
 * site data is blocked.
 */
const storageKey = (qrToken: string, invoiceNumber: string) =>
  `tableorder:copied-share:${qrToken}:${invoiceNumber}`;

const listeners = new Set<() => void>();
const memory = new Map<string, number>();

function read(key: string): number | null {
  let stored: string | null = null;
  try {
    stored = window.sessionStorage.getItem(key);
  } catch {
    // Site data blocked.
  }
  return stored === null ? (memory.get(key) ?? null) : Number(stored);
}

function write(key: string, paise: number) {
  try {
    window.sessionStorage.setItem(key, String(paise));
  } catch {
    memory.set(key, paise);
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** That amount in paise, null before anything was copied, and what notes a new one. */
export function useCopiedShare(qrToken: string, invoiceNumber: string) {
  const key = storageKey(qrToken, invoiceNumber);
  const copied = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null,
  );
  return [copied, (amountPaise: number) => write(key, amountPaise)] as const;
}
