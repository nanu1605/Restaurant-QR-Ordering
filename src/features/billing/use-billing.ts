'use client';

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { useLive } from '@/features/live/live-provider';
import { BOARD_REFETCH_MS, billingKey } from '@/features/live/query-client';
import { createClient } from '@/lib/supabase/browser';

import { type BillChoice, fetchBillDraft, fetchBillingSessions } from './bill';

/** What is open to bill and what still has to be paid, hydrated and refreshed by Realtime events. */
export function useBillingSessions() {
  const { memberId } = useLive();
  return useQuery({
    queryKey: [...billingKey(memberId), 'sessions'],
    queryFn: () => fetchBillingSessions(createClient()),
    refetchInterval: BOARD_REFETCH_MS,
  });
}

/**
 * The bill preview for the chosen discount and charges (docs/DECISIONS.md
 * P5-14). The previous preview stays on screen while the next one loads.
 */
export function useBillDraft(sessionId: string, choice: BillChoice) {
  const { memberId } = useLive();
  return useQuery({
    queryKey: [...billingKey(memberId), 'draft', sessionId, choice],
    queryFn: () => fetchBillDraft(createClient(), sessionId, choice),
    placeholderData: keepPreviousData,
    refetchInterval: BOARD_REFETCH_MS,
    retry: false,
  });
}

/**
 * Draws the bill page again once its bill has changed somewhere else: a guest's phone, another
 * counter (docs/DECISIONS.md P11-23). Every change to a split or a payment writes the bill, which is
 * on the Realtime channel, so asking when it last changed is enough. `updatedAt` is that time for
 * the page on screen. The two are compared for being the same, not for which is later: a change that
 * had to wait for another one's lock carries the earlier time.
 */
export function useBillChanges(billId: string, updatedAt: string) {
  const { memberId } = useLive();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: latest, dataUpdatedAt: askedAt } = useQuery({
    queryKey: [...billingKey(memberId), 'bill', billId],
    queryFn: async () => {
      const { data, error } = await createClient()
        .from('bills')
        .select('updated_at')
        .eq('id', billId)
        .maybeSingle();
      if (error) throw error;
      return data?.updated_at ?? null;
    },
    refetchInterval: BOARD_REFETCH_MS,
  });
  const drawn = useRef(updatedAt);
  useEffect(() => {
    if (drawn.current !== updatedAt) {
      // Just drawn: the last answer may be from before that, or about a change after it. Ask again.
      drawn.current = updatedAt;
      void queryClient.invalidateQueries({ queryKey: [...billingKey(memberId), 'bill', billId] });
    } else if (latest != null && latest !== updatedAt) {
      router.refresh();
    }
    // Every answer counts, also one that says the same as the last: the page may still be behind it.
  }, [latest, askedAt, updatedAt, queryClient, memberId, billId, router]);
}

/** `value`, once it has stopped changing for `delayMs`. */
export function useDebounced<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}
