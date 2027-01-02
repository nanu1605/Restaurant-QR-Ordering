import type { Metadata } from 'next';

import { PrinterScreen } from '@/features/kitchen-tickets/components/printer-screen';
import { PRINTER_STRINGS } from '@/features/kitchen-tickets/strings';
import { FEATURE_PLAN, hasFeature } from '@/features/plans/plan-features';
import { getPlanFeatures } from '@/features/plans/queries';
import { requireMember } from '@/lib/auth/guards';
import { ADMIN_PANEL_ROLES, STAFF_PANEL_ROLES } from '@/lib/auth/roles';
import { getCurrentMembership } from '@/lib/auth/session';
import { getPublicEnv } from '@/lib/env';

import { PrinterNotInPlan } from '../_components/kitchen-not-in-plan';

export async function generateMetadata(): Promise<Metadata> {
  const membership = await getCurrentMembership();
  return { title: PRINTER_STRINGS[membership?.uiLang ?? 'en'].title };
}

/** Kitchen printer (spec §13.2, docs/DECISIONS.md P11-24): plan feature `kot_printing`. */
export default async function PrinterPage() {
  const { role, restaurant } = await requireMember(STAFF_PANEL_ROLES);
  const plan = await getPlanFeatures(restaurant.id);

  if (!hasFeature(plan, 'kot_printing')) {
    return <PrinterNotInPlan plan={FEATURE_PLAN.kot_printing} />;
  }
  return (
    <PrinterScreen
      timezone={restaurant.timezone}
      appUrl={getPublicEnv().NEXT_PUBLIC_APP_URL}
      canSetUp={(ADMIN_PANEL_ROLES as readonly string[]).includes(role)}
    />
  );
}
