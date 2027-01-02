'use client';

import { Plus, Printer, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useId, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Button, buttonVariants } from '@/components/ui/button';
import { FieldDescription, FieldGroup } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { upgradeHint } from '@/features/plans/plan-features';

import { saveKitchenTickets } from '../actions';
import {
  addStation,
  categoriesOf,
  draftOf,
  type KitchenDraft,
  type KitchenSetup,
  MAX_STATION_NAME,
  MAX_STATIONS,
  NO_TICKET,
  rebase,
  removeStation,
  renameStation,
  stationErrors,
  toKitchenTab,
} from '../kitchen';
import { SaveBar, SwitchField } from './settings-forms';

const SECTION = 'flex flex-col gap-3 rounded-md border border-line p-4';
const LEGEND = 'px-1 text-sm font-medium text-ink';
// The browser's own select box: ours forgets its choice when the stations in it change.
const SELECT =
  'h-11 w-full min-w-0 rounded-lg border border-input bg-surface px-2.5 text-base text-ink outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 md:h-9 md:text-sm';

/** For a box that was just added. Outside the component, so only once. */
const takeFocus = (element: HTMLElement | null) => element?.focus();

type KitchenFormProps = {
  setup: KitchenSetup;
  readOnly: boolean;
  /** In the plan: without it tickets can be turned off, never on. */
  canPrintTickets: boolean;
  /** False in a support session, which the worker panel is closed to. */
  canOpenPrinter: boolean;
};

/** Settings → Kitchen tickets (spec §13.3): the switch, the stations and who cooks what, in one save. */
export function KitchenForm({
  setup,
  readOnly,
  canPrintTickets,
  canOpenPrinter,
}: KitchenFormProps) {
  const ids = useId();
  // What was changed here; null while the form says what is saved.
  const [changed, setChanged] = useState<KitchenDraft | null>(null);
  const [read, setRead] = useState(setup);
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string>();
  const [removed, setRemoved] = useState('');
  const [added, setAdded] = useState<string | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);

  // The page was read again, after a save here or elsewhere: what was typed since stays.
  if (read !== setup) {
    setRead(setup);
    setChanged(changed && rebase(changed, setup));
  }

  const draft = changed ?? draftOf(setup);
  const { stations, choices } = draft;
  const locked = !canPrintTickets && !setup.enabled;
  const disabled = readOnly || locked;
  const errors = tried ? stationErrors(draft) : {};
  const nameOf = (index: number) => stations[index]!.name.trim() || `Station ${index + 1}`;

  function change(next: KitchenDraft) {
    setChanged(next);
    setError(undefined);
    setRemoved('');
  }

  function add() {
    const key = crypto.randomUUID();
    change(addStation(draft, key));
    setAdded(key);
  }

  function remove(index: number) {
    const { key } = stations[index]!;
    const count = categoriesOf(draft, key);
    const next = removeStation(draft, key);
    change(next);
    if (count > 0) {
      const first = next.stations[0]!.name.trim() || 'Station 1';
      setRemoved(
        `${count} ${count === 1 ? 'category goes' : 'categories go'} to ${first} now. Change that below if you like.`,
      );
    }
    addButton.current?.focus();
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (Object.keys(stationErrors(draft)).length > 0) return;
    setSaving(true);
    setError(undefined);
    try {
      const result = await saveKitchenTickets(toKitchenTab(draft, setup));
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setTried(false);
      toast.success('Settings saved');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save} noValidate className="flex flex-col gap-5">
      <FieldGroup className="gap-5">
        <SwitchField
          id={`${ids}-enabled`}
          label="Print kitchen tickets"
          description="Every accepted order prints a ticket for the kitchen: the table, the dishes and the notes, without prices."
          checked={draft.enabled}
          onChange={(enabled) => change({ ...draft, enabled })}
          disabled={disabled}
          hint={locked ? upgradeHint('kot_printing') : undefined}
        />

        {draft.enabled && (
          <>
            <fieldset className={SECTION}>
              <legend className={LEGEND}>Stations</legend>
              <FieldDescription>
                Each station gets a ticket of its own, with only its dishes. A small kitchen needs
                just one.
              </FieldDescription>
              <ul className="flex flex-col gap-3">
                {stations.map(({ key, name }, index) => {
                  const wrong = errors[key];
                  const about = `${ids}-${key}`;
                  return (
                    <li key={key} className="flex flex-col gap-1">
                      <div className="flex items-center gap-2">
                        <Input
                          ref={key === added ? takeFocus : undefined}
                          aria-label={`Name of station ${index + 1}`}
                          aria-invalid={wrong ? true : undefined}
                          aria-describedby={index === 0 || wrong ? about : undefined}
                          className="h-9 max-w-64"
                          value={name}
                          maxLength={MAX_STATION_NAME}
                          placeholder="Tandoor"
                          disabled={disabled}
                          onChange={(event) =>
                            change(renameStation(draft, key, event.target.value))
                          }
                        />
                        {stations.length > 1 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="lg"
                            disabled={disabled}
                            onClick={() => remove(index)}
                          >
                            <Trash2 aria-hidden /> Remove{' '}
                            <span className="sr-only">{nameOf(index)}</span>
                          </Button>
                        )}
                      </div>
                      {wrong ? (
                        <p id={about} role="alert" className="text-sm text-destructive">
                          {wrong}
                        </p>
                      ) : (
                        index === 0 && (
                          <p id={about} className="text-sm text-ink-muted">
                            New menu categories go here.
                          </p>
                        )
                      )}
                    </li>
                  );
                })}
              </ul>
              <Button
                ref={addButton}
                type="button"
                variant="outline"
                size="lg"
                className="self-start"
                disabled={disabled || stations.length >= MAX_STATIONS}
                onClick={add}
              >
                <Plus aria-hidden /> Add station
              </Button>
              <p role="status" className="text-sm font-medium text-ink empty:sr-only">
                {removed}
              </p>
            </fieldset>

            <fieldset className={SECTION}>
              <legend className={LEGEND}>Which station cooks what</legend>
              <FieldDescription>
                Choose No ticket for what the kitchen doesn’t make, such as bottled water.
              </FieldDescription>
              {setup.categories.length === 0 ? (
                <p className="text-sm text-ink">
                  Your menu has no categories yet. Those you add go to {nameOf(0)}.
                </p>
              ) : (
                <ul className="flex flex-col divide-y divide-line">
                  {setup.categories.map((category) => (
                    <li
                      key={category.id}
                      className="grid grid-cols-[minmax(0,1fr)_9.5rem] items-center gap-3 py-2 sm:grid-cols-[minmax(0,1fr)_14rem]"
                    >
                      <label
                        htmlFor={`${ids}-${category.id}`}
                        className="text-sm wrap-anywhere text-ink"
                      >
                        {category.name}{' '}
                        {!category.isActive && (
                          <span className="text-ink-muted">(hidden in the menu)</span>
                        )}
                      </label>
                      <select
                        id={`${ids}-${category.id}`}
                        value={choices[category.id]}
                        disabled={disabled}
                        className={SELECT}
                        onChange={(event) =>
                          change({
                            ...draft,
                            choices: { ...choices, [category.id]: event.target.value },
                          })
                        }
                      >
                        {stations.map(({ key }, index) => (
                          <option key={key} value={key}>
                            {nameOf(index)}
                          </option>
                        ))}
                        <option value={NO_TICKET}>No ticket</option>
                      </select>
                    </li>
                  ))}
                </ul>
              )}
            </fieldset>
          </>
        )}

        {setup.enabled && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line p-4">
            <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
              <p className="text-sm font-medium text-ink">Next: the printer</p>
              <p className="text-sm text-ink-muted">
                On the device beside the printer, log in to the worker panel and open Printer. It
                shows how to connect the printer and prints a test ticket.
              </p>
            </div>
            {canOpenPrinter && (
              // Not prefetched: it leads into another panel's loading screen (P10-20).
              <Link
                href="/staff/printer"
                prefetch={false}
                className={buttonVariants({ variant: 'outline', size: 'lg' })}
              >
                <Printer aria-hidden /> Open Kitchen printer
              </Link>
            )}
          </div>
        )}
      </FieldGroup>
      <SaveBar pending={saving} readOnly={disabled} error={error} />
    </form>
  );
}
