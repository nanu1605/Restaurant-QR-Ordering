'use client';

import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';

import { usePrinterStrings } from './printer-status';

const COPIED_MS = 2_000;

/** A line to paste into Windows, with a Copy button. One click on it selects the whole line. */
export function CopyLine({ label, line }: { label: string; line: string }) {
  const t = usePrinterStrings().setup.shortcut;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(line);
      setCopied(true);
    } catch {
      toast.error(t.copyFailed);
    }
  }

  return (
    <div className="flex flex-col items-start gap-2 sm:flex-row">
      <code
        lang="en"
        className="min-w-0 flex-1 rounded-md border border-line bg-paper px-3 py-2 font-mono text-sm wrap-anywhere text-ink select-all"
      >
        {line}
      </code>
      <Button
        variant="outline"
        size="touch"
        aria-live="polite"
        className="min-w-28 shrink-0"
        onClick={() => void copy()}
      >
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        {copied ? t.copied : t.copy}
        <span className="sr-only"> {label}</span>
      </Button>
    </div>
  );
}
