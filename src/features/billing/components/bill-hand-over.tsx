'use client';

import { useRouter } from 'next/navigation';

import { notReadyCount } from '@/features/orders/board-view';
import { HandOverButton } from '@/features/orders/components/hand-over-button';
import { useBoard } from '@/features/orders/use-board';

type BillHandOverProps = { sessionId: string; tokenNumber: number; paid: boolean };

/**
 * Handed over, on a takeaway order's bill page (docs/DECISIONS.md P11-22). The bill doesn't say how
 * far the kitchen is, so the live board does. For an order that left the board with its business
 * day, only the payment is left to ask about.
 */
export function BillHandOver({ sessionId, tokenNumber, paid }: BillHandOverProps) {
  const router = useRouter();
  const { data: board, isPending } = useBoard();
  const order = board?.takeaway.find((candidate) => candidate.id === sessionId);

  return (
    <HandOverButton
      sessionId={sessionId}
      tokenNumber={tokenNumber}
      // Someone may have taken the payment on another screen since this page was drawn.
      paid={paid || order?.bill?.paymentStatus === 'paid'}
      notReady={order ? notReadyCount(order) : 0}
      variant={paid ? 'default' : 'outline'}
      disabled={isPending}
      focusAfter={() => document.getElementById('bill-status')}
      onDone={() => router.refresh()}
    />
  );
}
