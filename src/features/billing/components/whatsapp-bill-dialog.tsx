'use client';

import { Copy, MessageCircle } from 'lucide-react';
import { useId, useState } from 'react';
import { toast } from 'sonner';

import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { typedNumberHref } from '../bill-link';

type WhatsAppBillDialogProps = {
  /** The bill's own link, on its own for "Copy link". */
  link: string;
  /** What WhatsApp opens with, the link included. */
  message: string;
};

/**
 * Sends a bill from the restaurant's own WhatsApp (spec §13.3; docs/DECISIONS.md P11-20). The
 * guest's number leaves this dialog only in the wa.me address, and is forgotten when it closes.
 */
export function WhatsAppBillDialog(props: WhatsAppBillDialogProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="touch" onClick={() => setOpen(true)}>
        <MessageCircle aria-hidden /> WhatsApp
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          {open && <SendForm {...props} onDone={() => setOpen(false)} />}
        </DialogContent>
      </Dialog>
    </>
  );
}

function SendForm({ link, message, onDone }: WhatsAppBillDialogProps & { onDone: () => void }) {
  const ids = useId();
  const [mobile, setMobile] = useState('');
  const href = typedNumberHref(mobile, message);

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      toast.success('Link copied');
    } catch {
      toast.error('Couldn’t copy. Select the link in the message and copy it instead.');
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle className="text-lg font-semibold text-ink">Send bill on WhatsApp</DialogTitle>
      </DialogHeader>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-mobile`} className="text-sm font-medium text-ink">
          Guest’s mobile (optional)
        </label>
        <div className="flex items-center gap-2">
          <span className="text-base text-ink">+91</span>
          <Input
            id={`${ids}-mobile`}
            inputMode="tel"
            autoComplete="off"
            value={mobile}
            onChange={(event) => setMobile(event.target.value)}
            aria-invalid={href ? undefined : true}
            aria-describedby={`${ids}-error ${ids}-hint`}
            className="h-11 text-base tabular-nums"
          />
        </div>
        {!href && (
          <p id={`${ids}-error`} role="alert" className="text-sm font-medium text-status-void">
            Enter a 10-digit mobile number
          </p>
        )}
        <p id={`${ids}-hint`} className="text-sm text-ink-muted">
          Leave it empty to pick the chat in WhatsApp. MenuMesh doesn’t save the number.
        </p>
      </div>

      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium text-ink">Message</h3>
        <p className="rounded-lg bg-muted p-3 text-base wrap-anywhere whitespace-pre-line text-ink">
          {message}
        </p>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" size="touch" onClick={copy}>
          <Copy aria-hidden /> Copy link
        </Button>
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={onDone}
            // The address holds the guest's number: PostHog's click capture skips this class.
            className={cn(buttonVariants({ size: 'touch' }), 'ph-no-capture')}
          >
            <MessageCircle aria-hidden /> Open WhatsApp
          </a>
        ) : (
          <Button type="button" size="touch" disabled>
            <MessageCircle aria-hidden /> Open WhatsApp
          </Button>
        )}
      </DialogFooter>
    </div>
  );
}
