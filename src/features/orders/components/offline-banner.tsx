'use client';

import { useMutationState, useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { CloudOff } from 'lucide-react';
import { useEffect } from 'react';

import { useLive } from '@/features/live/live-provider';
import { QUEUED_MUTATION_KEY } from '@/features/live/query-client';

import { type StatusChange, savedChanges } from '../offline-queue';
import { useStaffStrings } from '../staff-lang';
import { useStatusChange } from '../use-board';

/**
 * Offline banner for the live screens (spec §19 Phase 9, docs/DECISIONS.md
 * P9-5): how many dish moves wait on this device. On load, and when the
 * network comes back, it resends the ones a reload or another closed tab left
 * behind. `onlyKept`: for a page that says itself that it is offline.
 */
export function OfflineBanner({
  className,
  onlyKept = false,
}: {
  className?: string;
  onlyKept?: boolean;
}) {
  const { memberId, connection } = useLive();
  const t = useStaffStrings();
  const queryClient = useQueryClient();
  const { mutate } = useStatusChange();
  const waiting = useMutationState({
    filters: { mutationKey: QUEUED_MUTATION_KEY, status: 'pending' },
    select: (mutation) => mutation.state.failureCount,
  });

  useEffect(() => {
    const resend = () => {
      // Moves this tab is still sending are left alone; resending is safe anyway.
      const sending = new Set(
        queryClient
          .getMutationCache()
          .findAll({ mutationKey: QUEUED_MUTATION_KEY, status: 'pending' })
          .map((mutation) => (mutation.state.variables as StatusChange).key),
      );
      for (const change of savedChanges(memberId)) {
        if (!sending.has(change.key)) mutate(change);
      }
    };
    resend();
    window.addEventListener('online', resend);
    return () => window.removeEventListener('online', resend);
  }, [memberId, mutate, queryClient]);

  const count = waiting.length;
  const kept = count === 0 ? null : t.offline.kept(count);
  let message: string | null = null;
  if (connection === 'offline') {
    message = kept ? t.offline.offlineKept(kept) : onlyKept ? null : t.offline.offline;
  } else if (kept && waiting.some((failures) => failures > 0)) {
    // Online, but the server doesn't answer: the changes keep retrying.
    message = t.offline.unreachable(kept);
  }

  return (
    // Always in the accessibility tree (sr-only while empty), so screen readers
    // announce the message when it appears.
    <div role="status" className={cn('empty:sr-only', className)}>
      {message && (
        <p className="flex items-start gap-2 rounded-lg border-2 border-attention bg-surface px-3 py-2 text-sm text-ink">
          <CloudOff aria-hidden className="mt-0.5 size-4 shrink-0 text-attention" />
          {message}
        </p>
      )}
    </div>
  );
}
