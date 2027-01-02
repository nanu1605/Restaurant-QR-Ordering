'use client';

import { usePathname } from 'next/navigation';

import { TicketWarning } from '@/features/kitchen-tickets/components/ticket-warning';
import { BoardAlerts } from '@/features/orders/components/board-alerts';
import { OfflineBanner } from '@/features/orders/components/offline-banner';

/**
 * What the board has to say on every worker panel page: new orders, kitchen tickets that didn't
 * print, and dish moves that wait for the network. The printer page says how its tickets are doing
 * itself. It stays open for days, so there the board isn't read at all (docs/DECISIONS.md P11-24).
 */
export function BoardNotices() {
  const onPrinterPage = usePathname() === '/staff/printer';
  return (
    <>
      {!onPrinterPage && (
        <>
          <BoardAlerts />
          <TicketWarning className="mx-4 mt-4" />
        </>
      )}
      <OfflineBanner onlyKept={onPrinterPage} className="mx-4 mt-4" />
    </>
  );
}
