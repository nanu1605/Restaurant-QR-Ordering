'use client';

import { useEffect, useRef } from 'react';

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

import type { KitchenSetup } from '../kitchen';
import type { RestaurantSettings } from '../queries';
import type { SettingsTab } from '../schemas';

import { KitchenForm } from './kitchen-form';
import { BillForm, OrderingForm, RestaurantForm, TaxForm } from './settings-forms';

type SettingsTabsProps = {
  settings: RestaurantSettings;
  kitchen: KitchenSetup;
  supabaseUrl: string;
  canShowUpiQr: boolean;
  upgradeHint: string;
  canPrintTickets: boolean;
  readOnly: boolean;
  /** A MenuMesh support session (docs/DECISIONS.md SA-46). */
  support: boolean;
  /** The one that is open at first. */
  tab: SettingsTab;
};

/** Settings tabs (spec §13.3): each tab saves on its own. */
export function SettingsTabs({
  settings,
  kitchen,
  supabaseUrl,
  canShowUpiQr,
  upgradeHint,
  canPrintTickets,
  readOnly,
  support,
  tab,
}: SettingsTabsProps) {
  const list = useRef<HTMLDivElement>(null);
  // On a phone the five tabs scroll sideways, and a link may open the last one.
  useEffect(() => {
    const open = list.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (open) list.current!.scrollLeft = open.offsetLeft - list.current!.offsetLeft;
  }, []);

  return (
    <Tabs defaultValue={tab} className="gap-4">
      <TabsList
        ref={list}
        // A tab tapped at the edge comes into sight whole.
        onClick={({ target }) =>
          (target as Element)
            .closest('[role="tab"]')
            ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
        className="h-10 w-full max-w-2xl [scrollbar-width:none] justify-start overflow-x-auto"
      >
        <TabsTrigger value="restaurant">Restaurant</TabsTrigger>
        <TabsTrigger value="tax">Tax &amp; charges</TabsTrigger>
        <TabsTrigger value="bill">Bill</TabsTrigger>
        <TabsTrigger value="ordering">Ordering</TabsTrigger>
        <TabsTrigger value="kitchen">Kitchen tickets</TabsTrigger>
      </TabsList>
      <div className="rounded-lg border border-line bg-surface p-4 *:max-w-3xl md:p-6">
        <TabsContent value="restaurant">
          <RestaurantForm settings={settings} readOnly={readOnly} supabaseUrl={supabaseUrl} />
        </TabsContent>
        <TabsContent value="tax">
          <TaxForm settings={settings} readOnly={readOnly} />
        </TabsContent>
        <TabsContent value="bill">
          <BillForm
            settings={settings}
            readOnly={readOnly}
            canShowUpiQr={canShowUpiQr}
            upgradeHint={upgradeHint}
          />
        </TabsContent>
        <TabsContent value="ordering">
          <OrderingForm settings={settings} readOnly={readOnly} />
        </TabsContent>
        <TabsContent value="kitchen">
          <KitchenForm
            setup={kitchen}
            readOnly={readOnly}
            canPrintTickets={canPrintTickets}
            canOpenPrinter={!support}
          />
        </TabsContent>
      </div>
    </Tabs>
  );
}
