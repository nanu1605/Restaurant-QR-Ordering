'use client';

import { type FormEvent, useId, useState } from 'react';

import { Money } from '@/components/shared/money';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

import { type BillSplit, lineName, type SplitDish } from '../bill';
import { shareName } from '../split';
import { MAX_SHARES } from '../split-limits';

const SELECT_CLASS =
  'h-11 w-full rounded-lg border border-input bg-surface px-2.5 text-base text-ink outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50';

const SHARED = 'all';

type MoveDishesFormProps = {
  split: BillSplit;
  /** What to check before the amounts change; null when nothing is at stake. */
  warning: string | null;
  pending: boolean;
  onSave: (dishes: { id: string; shareNumber: number | null }[]) => void;
  onCancel: () => void;
};

/**
 * Move dishes (docs/DECISIONS.md P11-23): each dish to a share, to a new one, or shared by all, saved
 * together. Only the dishes changed here are sent, so what a guest does to another one meanwhile
 * stays.
 */
export function MoveDishesForm({ split, warning, pending, onSave, onCancel }: MoveDishesFormProps) {
  const ids = useId();
  const [chosen, setChosen] = useState<Record<string, number | null>>({});
  const numbers = new Set(split.shares.map((share) => share.number));
  // A dish whose share went to the others is everyone's once a dish moves.
  const current = (dish: SplitDish) =>
    dish.shareNumber !== null && numbers.has(dish.shareNumber) ? dish.shareNumber : null;
  const holder = (dish: SplitDish) => (dish.id in chosen ? chosen[dish.id]! : current(dish));

  const offered = new Set(numbers);
  for (const number of Object.values(chosen)) if (number !== null) offered.add(number);
  const options = [...offered].sort((a, b) => a - b);
  let next = 1;
  while (offered.has(next)) next += 1;

  const moved = split.dishes
    .filter((dish) => holder(dish) !== current(dish))
    .map((dish) => ({ id: dish.id, shareNumber: holder(dish) }));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (moved.length === 0) onCancel();
    else onSave(moved);
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle className="text-lg font-semibold text-ink">Move dishes</DialogTitle>
        <DialogDescription>Choose whose share each dish is on.</DialogDescription>
      </DialogHeader>
      {warning && (
        <p className="rounded-lg border-2 border-attention p-3 text-base text-ink">{warning}</p>
      )}
      <ul className="flex flex-col divide-y divide-line">
        {split.dishes.map((dish) => {
          const holding = holder(dish);
          return (
            <li key={dish.id} className="grid gap-1 py-2 sm:grid-cols-2 sm:items-center sm:gap-3">
              <label htmlFor={`${ids}-${dish.id}`} className="text-base text-ink">
                {dish.quantity > 1 && <span className="tabular-nums">{dish.quantity} × </span>}
                {lineName(dish)} <Money paise={dish.totalPaise} fraction="auto" />
              </label>
              <select
                id={`${ids}-${dish.id}`}
                value={holding ?? SHARED}
                onChange={(event) =>
                  setChosen((before) => ({
                    ...before,
                    [dish.id]: event.target.value === SHARED ? null : Number(event.target.value),
                  }))
                }
                className={SELECT_CLASS}
              >
                <option value={SHARED}>Shared by all</option>
                {options.map((number) => (
                  <option key={number} value={number}>
                    {shareName(number)}
                  </option>
                ))}
                {next <= MAX_SHARES && <option value={next}>New share ({shareName(next)})</option>}
              </select>
            </li>
          );
        })}
      </ul>
      <DialogFooter>
        <Button type="button" variant="outline" size="touch" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" size="touch" disabled={pending} focusableWhenDisabled>
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}
