import { CustomerSkeleton } from '@/features/ordering/components/customer-skeleton';

/**
 * For the menu, the cart and the orders page alike: a loading screen covers the pages below it. One
 * of their own would leave them blank when the prefetch of their link fails while the tap is on its
 * way (Next.js 16.5, docs/DECISIONS.md P10-20).
 */
export default function Loading() {
  return <CustomerSkeleton />;
}
