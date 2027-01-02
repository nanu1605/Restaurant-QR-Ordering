'use client';

import { cn } from 'cn';
import { ChefHat, LayoutGrid, PackageCheck, Printer, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { useStaffStrings } from '@/features/orders/staff-lang';
import { useTicketsOn } from '@/features/orders/use-board';

type NavItem = { href: string; label: string; icon: LucideIcon };

/**
 * Worker panel sections (spec §13.2). The kitchen view needs the `kds` plan feature, and the
 * kitchen printer shows while the restaurant has kitchen tickets (docs/DECISIONS.md P11-24).
 */
export function StaffNav({ kitchenView }: { kitchenView: boolean }) {
  const pathname = usePathname();
  const t = useStaffStrings();
  const printer = useTicketsOn();
  const items: NavItem[] = [
    { href: '/staff', label: t.nav.board, icon: LayoutGrid },
    ...(kitchenView ? [{ href: '/staff/kitchen', label: t.nav.kitchen, icon: ChefHat }] : []),
    { href: '/staff/availability', label: t.nav.availability, icon: PackageCheck },
    ...(printer ? [{ href: '/staff/printer', label: t.nav.printer, icon: Printer }] : []),
  ];

  return (
    <nav aria-label={t.nav.label} className="border-b border-line bg-surface px-2 print:hidden">
      <ul className="flex gap-1 overflow-x-auto">
        {items.map(({ href, label, icon: Icon }) => {
          const active = href === '/staff' ? pathname === '/staff' : pathname.startsWith(href);
          return (
            <li key={href}>
              <Link
                href={href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex h-12 items-center gap-1.5 border-b-2 border-transparent px-2.5 text-base font-medium text-ink-muted hover:text-ink focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none sm:gap-2 sm:px-4',
                  active && 'border-brand text-brand hover:text-brand',
                )}
              >
                {/* Four names just fit a small phone, without their icons. */}
                <Icon aria-hidden className={cn('size-5', items.length > 3 && 'max-sm:hidden')} />
                {label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
