'use client';

import { Mail } from 'lucide-react';
import { useTransition } from 'react';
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
  send: (document: { id: string; number: string }) => void;
};

export function useSendAgain(): SendAgain {
  const [pending, startTransition] = useTransition();
  return {
    pending,
    send: (document) =>
      startTransition(async () => {
        // Thrown in a transition, a failed request would take the page down: catch it.
        const result = await sendTaxDocumentAgain(document.id).catch(() => null);
        if (result?.ok) toast.success(`${document.number} will be emailed again shortly`);
        else toast.error(result?.error ?? GENERIC_ERROR);
      }),
  };
}

/** The register's button for a document whose email failed. */
export function SendAgainButton({ document }: { document: { id: string; number: string } }) {
  const sendAgain = useSendAgain();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-11 w-fit md:h-7"
      disabled={sendAgain.pending}
      aria-label={`Send the email of ${document.number} again`}
      onClick={() => sendAgain.send(document)}
    >
      <Mail aria-hidden />
      {sendAgain.pending ? 'Sending…' : 'Send again'}
    </Button>
  );
}
