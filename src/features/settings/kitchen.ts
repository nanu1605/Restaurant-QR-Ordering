import { z } from 'zod';

/**
 * Settings → Kitchen tickets (spec §13.3, docs/DECISIONS.md P11-24): the stations, and which one each
 * menu category goes to. The form changes a draft of the whole tab with the functions below and
 * saves it in one go (admin_save_kitchen_tickets), so a category never points at a station that is
 * gone. Shared by the form and the action.
 */

export const MAX_STATIONS = 10;
export const MAX_STATION_NAME = 30;
/** What a restaurant without stations starts with. */
const FIRST_STATION = 'Main kitchen';
/** A category whose dishes are on no ticket. */
export const NO_TICKET = 'none';

/** What is saved now. */
export type KitchenSetup = {
  enabled: boolean;
  /** In order. The first one also gets new categories, and those without a station. */
  stations: { id: string; name: string }[];
  /** Hidden ones last. */
  categories: {
    id: string;
    name: string;
    isActive: boolean;
    /** Null: the first station. */
    stationId: string | null;
    printsTicket: boolean;
  }[];
};

/** A station in the form. `key` names it there; a new one has no id yet. */
export type DraftStation = { key: string; id: string | null; name: string };
export type KitchenDraft = {
  enabled: boolean;
  stations: DraftStation[];
  /** By category: its station's key, or NO_TICKET. */
  choices: Record<string, string>;
};

/** The form as saved. */
export function draftOf(setup: KitchenSetup): KitchenDraft {
  const stations: DraftStation[] =
    setup.stations.length > 0
      ? setup.stations.map(({ id, name }) => ({ key: id, id, name }))
      : [{ key: 'first', id: null, name: FIRST_STATION }];
  return {
    enabled: setup.enabled,
    stations,
    choices: Object.fromEntries(
      setup.categories.map(({ id, stationId, printsTicket }) => [
        id,
        printsTicket ? (stationId ?? stations[0]!.key) : NO_TICKET,
      ]),
    ),
  };
}

export const addStation = (draft: KitchenDraft, key: string): KitchenDraft => ({
  ...draft,
  stations: [...draft.stations, { key, id: null, name: '' }],
});

export const renameStation = (draft: KitchenDraft, key: string, name: string): KitchenDraft => ({
  ...draft,
  stations: draft.stations.map((station) => (station.key === key ? { ...station, name } : station)),
});

/** Takes a station out; its categories go to the first one that is left. */
export function removeStation(draft: KitchenDraft, key: string): KitchenDraft {
  const stations = draft.stations.filter((station) => station.key !== key);
  const first = stations[0]!.key;
  return {
    ...draft,
    stations,
    choices: Object.fromEntries(
      Object.entries(draft.choices).map(([id, choice]) => [id, choice === key ? first : choice]),
    ),
  };
}

export const categoriesOf = (draft: KitchenDraft, key: string) =>
  Object.values(draft.choices).filter((choice) => choice === key).length;

const tidy = (name: string) => name.trim().replace(/\s+/g, ' ');

/** What is wrong with a station's name, by its key. */
export function stationErrors({ stations }: KitchenDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  const names = new Set<string>();
  for (const { key, name } of stations) {
    const clean = tidy(name);
    if (!clean) errors[key] = 'Give this station a name.';
    else if (names.has(clean.toLowerCase())) errors[key] = `Two stations are called “${clean}”.`;
    names.add(clean.toLowerCase());
  }
  return errors;
}

/**
 * A draft on top of what is saved now, when the page was read again: after this form's save or
 * another one's. A new station has its id by then, found by its name, so the next save doesn't add
 * it twice. Null once the draft says what is saved.
 */
export function rebase(draft: KitchenDraft, setup: KitchenSetup): KitchenDraft | null {
  const saved = draftOf(setup);
  const ids = new Set(setup.stations.map(({ id }) => id));
  const keys = new Map<string, string>();
  const stations = draft.stations.map((station): DraftStation => {
    if (station.id !== null && ids.has(station.id)) return station;
    const name = tidy(station.name).toLowerCase();
    const match = setup.stations.find((other) => other.name.toLowerCase() === name);
    // Not saved, or removed by someone else meanwhile: saving adds it.
    if (!match || draft.stations.some(({ id }) => id === match.id)) return { ...station, id: null };
    keys.set(station.key, match.id);
    return { ...station, key: match.id, id: match.id };
  });
  const choices = Object.fromEntries(
    Object.entries(saved.choices).map(([id, choice]) => {
      const mine = draft.choices[id] ?? choice;
      return [id, keys.get(mine) ?? mine];
    }),
  );
  const next = { ...draft, stations, choices };
  const text = ({ enabled, ...rest }: KitchenDraft) =>
    JSON.stringify([
      enabled,
      rest.stations.map(({ key, name }) => [key, tidy(name)]),
      rest.choices,
    ]);
  return text(next) === text(saved) ? null : next;
}

/** What the form sends. Only categories whose station changed: the others stay as they are. */
export const kitchenTabSchema = z.object({
  enabled: z.boolean(),
  stations: z
    .array(
      z.object({
        key: z.string().min(1).max(64),
        id: z.uuid().nullable(),
        name: z.string().trim().min(1, 'Give this station a name.').max(MAX_STATION_NAME),
      }),
    )
    .min(1)
    .max(MAX_STATIONS),
  categories: z
    .array(
      z.object({
        id: z.uuid(),
        /** Null: the first station. */
        stationKey: z.string().min(1).max(64).nullable(),
        prints: z.boolean(),
      }),
    )
    .max(1000),
});
export type KitchenTab = z.input<typeof kitchenTabSchema>;

/** The draft as it is sent. A category on the first station has none of its own. */
export function toKitchenTab(draft: KitchenDraft, setup: KitchenSetup): KitchenTab {
  const before = draftOf(setup).choices;
  const first = draft.stations[0]!.key;
  return {
    enabled: draft.enabled,
    stations: draft.stations.map(({ key, id, name }) => ({ key, id, name: tidy(name) })),
    categories: Object.entries(draft.choices)
      .filter(([id, choice]) => choice !== before[id])
      .map(([id, choice]) => ({
        id,
        stationKey: choice === first || choice === NO_TICKET ? null : choice,
        prints: choice !== NO_TICKET,
      })),
  };
}
