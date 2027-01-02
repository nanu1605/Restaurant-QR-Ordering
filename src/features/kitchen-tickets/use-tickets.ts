'use client';

import type { RealtimeChannel } from '@supabase/supabase-js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useEffectEvent } from 'react';

import { EVENT_DEBOUNCE_MS } from '@/features/live/connection';
import { useLive } from '@/features/live/live-provider';
import { BOARD_REFETCH_MS } from '@/features/live/query-client';
import { createClient } from '@/lib/supabase/browser';

import { fetchKitchenTickets } from './queue';
import { answer, SignedOutError } from './runner';
import type { KitchenTicketState } from './ticket';

/** After a try without an answer: one lost packet is no reason to say Offline. */
const AGAIN_MS = 2_000;

/** The lists, asked for twice before giving up. */
async function readTickets(stationIds: string[] | null): Promise<KitchenTicketState> {
  const read = () => answer((signal) => fetchKitchenTickets(createClient(), stationIds, signal));
  try {
    return await read();
  } catch (error) {
    if (error instanceof SignedOutError) throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
  return read();
}

const KEY = 'kitchen-tickets';

/**
 * The printer page's lists, for the stations it prints for (docs/DECISIONS.md P11-24). Every 30
 * seconds also while another window covers this one, as it does on a counter's only computer. So
 * the second try is made here: the query library would put it off until the window shows again.
 */
export function useKitchenTickets(stationIds: string[] | null) {
  const { memberId } = useLive();
  return useQuery<KitchenTicketState>({
    queryKey: [KEY, memberId, stationIds],
    queryFn: () => readTickets(stationIds),
    refetchInterval: BOARD_REFETCH_MS,
    refetchIntervalInBackground: true,
    networkMode: 'always',
    refetchOnReconnect: true,
    retry: false,
    staleTime: 0,
  });
}

/** Reads the lists again, now. */
export function useRefreshTickets() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: [KEY] });
}

let channelCount = 0;

/**
 * Calls back on every change to one of the restaurant's tickets, and whenever it is listening again
 * after a break; the lists are read again a moment later. A channel of its own, only on the printer
 * page: on the board's, each ticket would make every open screen read the whole board three times.
 */
export function useTicketEvents(onChange: () => void) {
  const { restaurantId } = useLive();
  const refresh = useRefreshTickets();
  const changed = useEffectEvent(onChange);
  const readAgain = useEffectEvent(() => void refresh());

  useEffect(() => {
    const supabase = createClient();
    let left = false;
    let channel: RealtimeChannel | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onEvent = () => {
      changed();
      clearTimeout(timer);
      timer = setTimeout(() => readAgain(), EVENT_DEBOUNCE_MS);
    };

    void (async () => {
      // As the board's channel joins (live-provider.tsx): with the login, so its events come.
      await supabase.realtime.setAuth();
      if (left) return;
      channelCount += 1;
      channel = supabase
        .channel(`kitchen-tickets:${restaurantId}:${channelCount}`, {
          config: { postgres_changes_options: { wait: true } },
        })
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'kitchen_tickets',
            filter: `restaurant_id=eq.${restaurantId}`,
          },
          onEvent,
        )
        .subscribe((status) => {
          if (!left && status === 'SUBSCRIBED') onEvent();
        });
    })();

    return () => {
      left = true;
      clearTimeout(timer);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [restaurantId]);
}
