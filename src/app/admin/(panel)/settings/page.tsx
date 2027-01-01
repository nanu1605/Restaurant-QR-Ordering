import { LifeBuoy } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { PageHeader } from '@/components/shared/page-header';
import { buttonVariants } from '@/components/ui/button';
import { requestOwnerExport } from '@/features/closure/actions';
import { DataExportCard } from '@/features/closure/components/data-export-card';
import { getOwnerExport } from '@/features/closure/queries';
import { hasFeature, upgradeHint } from '@/features/plans/plan-features';
import { getPlanFeatures } from '@/features/plans/queries';
import { SettingsTabs } from '@/features/settings/components/settings-tabs';
import { getKitchenSetup, getRestaurantSettings } from '@/features/settings/queries';
import { settingsTab } from '@/features/settings/schemas';
import { getSupportAccess } from '@/features/support/access-queries';
import { SupportAccessCard } from '@/features/support/components/support-access-card';
import { getRestaurantAccess } from '@/lib/auth/access';
import { requireMember } from '@/lib/auth/guards';
import { ADMIN_PANEL_ROLES } from '@/lib/auth/roles';
import { firstParam } from '@/lib/date-range';
import { getPublicEnv } from '@/lib/env';

export const metadata: Metadata = {
  title: 'Settings',
};

// Asking for a data export runs the export queue after the response (docs/DECISIONS.md SA-93,
// VPS-26).
export const maxDuration = 300;

export default async function SettingsPage({ searchParams }: PageProps<'/admin/settings'>) {
  const membership = await requireMember(ADMIN_PANEL_ROLES);
  const owner = membership.role === 'owner';
  // A link may ask for a tab, as the printer page's does.
  const tab = settingsTab(firstParam(await searchParams, 'tab'));
  const [settings, kitchen, plan, access, supportAccess, dataExport] = await Promise.all([
    getRestaurantSettings(membership.restaurant.id),
    getKitchenSetup(membership.restaurant.id),
    getPlanFeatures(membership.restaurant.id),
    getRestaurantAccess(membership.restaurant.id),
    // MenuMesh support access is the owner's to give (docs/DECISIONS.md SA-47).
    owner ? getSupportAccess(membership.restaurant.id, membership.restaurant.timezone) : null,
    owner ? getOwnerExport(membership.restaurant.slug) : null,
  ]);

  return (
    <>
      <PageHeader
        title="Settings"
        description="Restaurant details, tax, bills, ordering rules and kitchen tickets."
        actions={
          // A support session asks for help from /super, not as the restaurant.
          !membership.support && (
            <Link
              href="/admin/help?from=/admin/settings"
              className={buttonVariants({ variant: 'outline', size: 'touch' })}
            >
              <LifeBuoy aria-hidden /> Get help
            </Link>
          )
        }
      />
      <SettingsTabs
        key={tab}
        tab={tab}
        settings={settings}
        kitchen={kitchen}
        supabaseUrl={getPublicEnv().NEXT_PUBLIC_SUPABASE_URL}
        canShowUpiQr={hasFeature(plan, 'upi_qr_on_bill')}
        upgradeHint={upgradeHint('upi_qr_on_bill')}
        canPrintTickets={hasFeature(plan, 'kot_printing')}
        readOnly={access.state !== 'full'}
        support={membership.support !== null}
      />
      {supportAccess && (
        <SupportAccessCard
          open={supportAccess.open}
          history={supportAccess.history}
          truncated={supportAccess.truncated}
          timezone={membership.restaurant.timezone}
        />
      )}
      {dataExport && (
        <>
          <DataExportCard
            title="Download my data"
            dataExport={dataExport}
            request={requestOwnerExport}
          />
          <p className="text-sm text-ink-muted">
            To close your account, use Get help at the top of this page.
          </p>
        </>
      )}
    </>
  );
}
