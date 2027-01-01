'use client';

import { Check, Copy } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';

const COPIED_MS = 2_000;

/** A UPI ID that breaks before the bank's part when it has to, not inside it. */
export function UpiId({ id }: { id: string }) {
  const [name, bank = ''] = id.split('@');
  return (
    <>
      {name}@<wbr />
      {bank}
    </>
  );
}

type CopyRowProps = {
  label: string;
  /** As shown. */
  children: ReactNode;
  /** What is copied, ready to paste into a UPI app. */
  text: string;
  /** The guest pressed Copy, whether or not the browser lets the page copy. */
  onCopy?: () => void;
  words: { copy: string; copied: string; copyFailed: string };
};

/**
 * "UPI ID  cafe@upi  Copy" (docs/DECISIONS.md P11-23). The guest copies because a phone can't scan
 * its own screen, and UPI apps refuse payments a web page starts.
 */
export function CopyRow({ label, children, text, onCopy, words }: CopyRowProps) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    onCopy?.();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      toast.error(words.copyFailed);
    }
  }

  return (
    <div className="flex items-center gap-3">
      <span className="w-16 shrink-0 text-sm text-ink-muted">{label}</span>
      <span className="min-w-0 flex-1 text-base font-semibold wrap-anywhere text-ink">
        {children}
      </span>
      <Button
        variant="outline"
        size="touch"
        aria-live="polite"
        className="min-w-24 shrink-0 px-3 text-sm"
        onClick={() => void copy()}
      >
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        {copied ? words.copied : words.copy}
        <span className="sr-only"> {label}</span>
      </Button>
    </div>
  );
}
