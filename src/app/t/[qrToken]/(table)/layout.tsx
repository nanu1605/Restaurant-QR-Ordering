import type { Metadata, Viewport } from 'next';
import { notFound } from 'next/navigation';

import { setLanguage } from '@/features/ordering/actions';
import { accentColors } from '@/features/ordering/accent';
import { LangProvider } from '@/features/ordering/components/lang-provider';
import { RestaurantFrame } from '@/features/ordering/components/restaurant-frame';
import { ServiceRequestButton } from '@/features/ordering/components/service-request-button';
import { getLang } from '@/features/ordering/lang';
import { getCustomerTable } from '@/features/ordering/queries';
import { LANG_NAMES, STRINGS } from '@/features/ordering/strings';

type Params = Pick<LayoutProps<'/t/[qrToken]'>, 'params'>;

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const table = await getCustomerTable((await params).qrToken);
  const t = STRINGS[await getLang()];
  return {
    title: {
      absolute: table ? `${table.restaurant.name} · ${t.table(table.tableLabel)}` : t.qrNotWorking,
    },
    robots: { index: false, follow: false },
  };
}

export async function generateViewport({ params }: Params): Promise<Viewport> {
  const table = await getCustomerTable((await params).qrToken);
  return table ? { themeColor: accentColors(table.restaurant.accentColor).accent } : {};
}

/**
 * Customer panel shell (spec §13.1): the restaurant's header with the table, the language switch
 * and Call waiter, around the menu, the cart and the orders. A bill's own link shares only the
 * frame, so these pages have a route group of their own (docs/DECISIONS.md P11-20). A QR code that
 * doesn't work (unknown, switched off or regenerated) gets the not-found page.
 */
export default async function CustomerLayout({ children, params }: LayoutProps<'/t/[qrToken]'>) {
  const { qrToken } = await params;
  const table = await getCustomerTable(qrToken);
  if (!table) notFound();
  const lang = await getLang();
  const other = lang === 'hi' ? 'en' : 'hi';

  return (
    <LangProvider lang={lang}>
      <RestaurantFrame
        restaurant={table.restaurant}
        detail={
          <div className="flex items-center gap-1 text-sm text-ink-muted">
            <span>{STRINGS[lang].table(table.tableLabel)}</span>
            <span aria-hidden>·</span>
            {/* A plain form: it switches even before the page's JavaScript has loaded. */}
            <form action={setLanguage}>
              <input type="hidden" name="lang" value={other} />
              <button
                type="submit"
                lang={other}
                className="-my-2.5 min-h-11 min-w-11 px-1 font-medium text-ink underline underline-offset-4"
              >
                {LANG_NAMES[other]}
              </button>
            </form>
          </div>
        }
        action={
          <ServiceRequestButton
            qrToken={qrToken}
            type="call_waiter"
            className="ml-auto shrink-0 gap-1.5 px-2.5 text-sm"
          />
        }
      >
        {children}
      </RestaurantFrame>
    </LangProvider>
  );
}
