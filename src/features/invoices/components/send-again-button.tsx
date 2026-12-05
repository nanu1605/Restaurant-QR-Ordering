'use client';

import { Mail } from 'lucide-react';
import { useEffect, useRef, useTransition } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { GENERIC_ERROR } from '@/lib/db-errors';

import { sendTaxDocumentAgain } from '../actions';

/**
 * Sending a tax invoice's or credit note's email again (docs/DECISIONS.md SA-109; money.record,
 * which the action checks again): queued under a new key, so it really goes again, and the email
 * job started at once. A refusal (on its way already, not ready, no one to send it to), or a
 * request that failed on its way, is said in words.
 */
export type SendAgain = {
  pending: boolean;
  /** `onSent` runs once it is queued. */
  send: (document: { id: string; number: string }, onSent?: () => void) => void;
};

export function useSendAgain(): SendAgain {
  const [pending, startTransition] = useTransition();
  return {
    pending,
    send: (document, onSent) =>
      startTransition(async () => {
        // Thrown in a transition, a failed request would take the page down: catch it.
        const result = await sendTaxDocumentAgain(document.id).catch(() => null);
        if (result?.ok) {
          onSent?.();
          toast.success(`${document.number} will be emailed again shortly`);
        } else toast.error(result?.error ?? GENERIC_ERROR);
      }),
  };
}

/**
 * The register's button for a document whose email failed. Once sent, the page refreshes and the
 * button goes (the email no longer failed, or its row leaves the list of failed emails): the focus,
 * which went with it, moves to `fallbackFocusId`, so a keyboard user keeps their place.
 */
export function SendAgainButton({
  document,
  fallbackFocusId,
}: {
  document: { id: string; number: string };
  fallbackFocusId?: string;
}) {
  const sendAgain = useSendAgain();
  const sent = useRef(false);
  useEffect(() => {
    const wasSent = sent;
    return () => {
      if (!wasSent.current || !fallbackFocusId) return;
      if (window.document.activeElement && window.document.activeElement !== window.document.body)
        return;
      window.document.getElementById(fallbackFocusId)?.focus();
    };
  }, [fallbackFocusId]);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-11 w-fit md:h-7"
      disabled={sendAgain.pending}
      aria-label={`Send again: ${document.number}`}
      onClick={() => sendAgain.send(document, () => (sent.current = true))}
    >
      <Mail aria-hidden />
      {sendAgain.pending ? 'Sending…' : 'Send again'}
    </Button>
  );
}
