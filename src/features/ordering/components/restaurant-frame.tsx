import Image from 'next/image';
import type { ReactNode } from 'react';

import { accentColors, customerThemeCss } from '../accent';

type RestaurantFrameProps = {
  restaurant: { name: string; logoUrl: string | null; accentColor: string };
  /** Under the name: the table and the language switch. */
  detail?: ReactNode;
  /** At the end of the header: Call waiter. */
  action?: ReactNode;
  children: ReactNode;
};

/**
 * What a guest's page sits in (spec §13.1, §16.1): the restaurant's logo, name and accent colour
 * lead; one column, max 560 px. Around the table's pages and a bill opened by its own link.
 */
export function RestaurantFrame({ restaurant, detail, action, children }: RestaurantFrameProps) {
  return (
    <div className="flex flex-1 flex-col bg-paper">
      <style>{customerThemeCss(accentColors(restaurant.accentColor))}</style>
      <div className="mx-auto flex w-full max-w-[560px] flex-1 flex-col bg-surface min-[561px]:border-x min-[561px]:border-line">
        <header className="flex items-center gap-3 border-b border-line px-4 py-3">
          {restaurant.logoUrl ? (
            <Image
              src={restaurant.logoUrl}
              alt=""
              width={40}
              height={40}
              sizes="40px"
              loading="eager"
              className="size-10 shrink-0 rounded-md object-cover"
            />
          ) : (
            <span
              aria-hidden
              className="grid size-10 shrink-0 place-items-center rounded-md bg-primary text-lg font-semibold text-primary-foreground"
            >
              {restaurant.name.trim().charAt(0).toUpperCase()}
            </span>
          )}
          <div className="min-w-0">
            <p className="truncate text-base font-semibold text-ink">{restaurant.name}</p>
            {detail}
          </div>
          {action}
        </header>
        {children}
      </div>
    </div>
  );
}
