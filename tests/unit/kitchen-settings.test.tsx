// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { saveKitchenTickets } from '@/features/settings/actions';
import { KitchenForm } from '@/features/settings/components/kitchen-form';
import {
  addStation,
  draftOf,
  type KitchenSetup,
  kitchenTabSchema,
  NO_TICKET,
  rebase,
  removeStation,
  renameStation,
  stationErrors,
  toKitchenTab,
} from '@/features/settings/kitchen';
import { settingsTab } from '@/features/settings/schemas';
import { actionError, actionOk } from '@/lib/action-result';

// Settings → Kitchen tickets (docs/DECISIONS.md P11-24): stations come and go, and every menu category
// always has a station that exists, or none on purpose.

vi.mock('@/features/settings/actions', () => ({
  saveKitchenTickets: vi.fn(),
  saveSettings: vi.fn(),
  uploadLogo: vi.fn(),
  removeLogo: vi.fn(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const [STARTERS, BREADS, WATER, OLD] = [id(1), id(2), id(3), id(4)];
const [MAIN, TANDOOR, BAR] = [id(7), id(8), id(9)];

const category = (
  categoryId: string,
  name: string,
  more: Partial<KitchenSetup['categories'][number]> = {},
) => ({ id: categoryId, name, isActive: true, stationId: null, printsTicket: true, ...more });

const SAVED: KitchenSetup = {
  enabled: true,
  stations: [
    { id: MAIN, name: 'Main kitchen' },
    { id: TANDOOR, name: 'Tandoor' },
    { id: BAR, name: 'Juice counter' },
  ],
  categories: [
    category(STARTERS, 'Starters'),
    category(BREADS, 'Breads', { stationId: TANDOOR }),
    category(WATER, 'Water', { printsTicket: false }),
    category(OLD, 'Old menu', { isActive: false, stationId: TANDOOR }),
  ],
};
const NEW: KitchenSetup = {
  enabled: false,
  stations: [],
  categories: SAVED.categories.map((one) => ({ ...one, stationId: null, printsTicket: true })),
};

describe('the draft of the tab', () => {
  it('starts with Main kitchen, which makes everything', () => {
    const draft = draftOf(NEW);
    expect(draft.stations).toEqual([{ key: 'first', id: null, name: 'Main kitchen' }]);
    expect(new Set(Object.values(draft.choices))).toEqual(new Set(['first']));
    // Nothing is said about the categories: without a station of their own they go to the first.
    expect(toKitchenTab({ ...draft, enabled: true }, NEW)).toEqual({
      enabled: true,
      stations: [{ key: 'first', id: null, name: 'Main kitchen' }],
      categories: [],
    });
  });

  it('sends only the categories whose station changed', () => {
    const draft = addStation(draftOf(SAVED), 'new');
    const changed = {
      ...renameStation(draft, 'new', '  Pizza   oven '),
      choices: { ...draft.choices, [STARTERS]: 'new', [BREADS]: MAIN, [OLD]: NO_TICKET },
    };
    const sent = toKitchenTab(changed, SAVED);
    expect(sent.stations.at(-1)).toEqual({ key: 'new', id: null, name: 'Pizza oven' });
    expect(sent.categories).toEqual([
      { id: STARTERS, stationKey: 'new', prints: true },
      // The first station is a category's when it has none of its own.
      { id: BREADS, stationKey: null, prints: true },
      { id: OLD, stationKey: null, prints: false },
    ]);
    expect(kitchenTabSchema.safeParse(sent).success).toBe(true);
  });

  it('gives a removed station’s categories to the first one, also when that one goes', () => {
    const without = removeStation(draftOf(SAVED), TANDOOR);
    expect(without.stations.map(({ name }) => name)).toEqual(['Main kitchen', 'Juice counter']);
    expect(without.choices).toEqual({
      [STARTERS]: MAIN,
      [BREADS]: MAIN,
      [WATER]: NO_TICKET,
      [OLD]: MAIN,
    });

    const first = removeStation(draftOf(SAVED), MAIN);
    expect(first.choices).toMatchObject({ [STARTERS]: TANDOOR, [BREADS]: TANDOOR });
    // Starters keep no station of their own, so they follow whichever is first.
    expect(toKitchenTab(first, SAVED).categories).toEqual([
      { id: STARTERS, stationKey: null, prints: true },
    ]);
  });

  it('wants a name for each station, and each another one', () => {
    let draft = addStation(addStation(draftOf(SAVED), 'a'), 'b');
    draft = renameStation(draft, 'a', ' tandoor ');
    expect(stationErrors(draft)).toEqual({
      a: 'Two stations are called “tandoor”.',
      b: 'Give this station a name.',
    });
    // Swapped names are two different ones.
    const swapped = renameStation(
      renameStation(draftOf(SAVED), MAIN, 'Tandoor'),
      TANDOOR,
      'Main kitchen',
    );
    expect(stationErrors(swapped)).toEqual({});
  });
});

describe('a draft when the page is read again', () => {
  const first = draftOf(NEW);
  const typed = {
    ...renameStation(addStation({ ...first, enabled: true }, 'new'), 'new', 'Tandoor'),
    choices: { ...first.choices, [BREADS]: 'new' },
  };
  const saved: KitchenSetup = {
    enabled: true,
    stations: SAVED.stations.slice(0, 2),
    categories: NEW.categories.map((one) =>
      one.id === BREADS ? { ...one, stationId: TANDOOR } : one,
    ),
  };

  it('is done with once the server says the same', () => {
    expect(rebase(typed, saved)).toBeNull();
  });

  it('keeps what was typed meanwhile, and adds no saved station a second time', () => {
    const more = { ...typed, choices: { ...typed.choices, [WATER]: NO_TICKET, [STARTERS]: 'new' } };
    const next = rebase(more, saved)!;
    expect(next.stations).toEqual([
      { key: MAIN, id: MAIN, name: 'Main kitchen' },
      { key: TANDOOR, id: TANDOOR, name: 'Tandoor' },
    ]);
    expect(toKitchenTab(next, saved).categories).toEqual([
      { id: STARTERS, stationKey: TANDOOR, prints: true },
      { id: WATER, stationKey: null, prints: false },
    ]);
  });

  it('takes in what someone else changed: a category gone or new, a station gone', () => {
    const draft = renameStation(draftOf(SAVED), BAR, 'Bar');
    const now: KitchenSetup = {
      ...SAVED,
      stations: SAVED.stations.filter((station) => station.id !== BAR),
      categories: [...SAVED.categories.slice(1), category(id(5), 'Soups')],
    };
    const next = rebase(draft, now)!;
    expect(next.stations.at(-1)).toEqual({ key: BAR, id: null, name: 'Bar' });
    expect(Object.keys(next.choices)).toEqual([BREADS, WATER, OLD, id(5)]);
    expect(next.choices[id(5)]).toBe(MAIN);
  });
});

describe('the address of a settings tab', () => {
  it('opens the one it names, else the first', () => {
    expect(settingsTab('kitchen')).toBe('kitchen');
    expect(settingsTab('nothing')).toBe('restaurant');
    expect(settingsTab(undefined)).toBe('restaurant');
  });
});

describe('the form', () => {
  const form = (setup: KitchenSetup, more: object = {}) => (
    <KitchenForm setup={setup} readOnly={false} canPrintTickets canOpenPrinter {...more} />
  );
  const station = (n: number) => screen.getByRole('textbox', { name: `Name of station ${n}` });
  const choice = (name: string) => screen.getByRole('combobox', { name });
  const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
  const chosen = (name: string) => within(choice(name)).getByRole('option', { selected: true });

  beforeEach(() => {
    vi.mocked(saveKitchenTickets).mockReset().mockResolvedValue(actionOk());
  });

  it('shows the stations once tickets are on, saves it all in one go, and follows the server', async () => {
    const { rerender } = render(form(NEW));
    expect(screen.queryByRole('group', { name: 'Stations' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Print kitchen tickets' }));
    expect(station(1)).toHaveValue('Main kitchen');
    expect(station(1)).toHaveAccessibleDescription('New menu categories go here.');
    // Only one: it can't be removed.
    expect(screen.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument();

    press('Add station');
    expect(station(2)).toHaveFocus();
    fireEvent.change(station(2), { target: { value: 'Tandoor' } });
    // The focus stays where someone goes on typing.
    station(1).focus();
    fireEvent.change(station(1), { target: { value: 'Main' } });
    expect(station(1)).toHaveFocus();
    fireEvent.change(choice('Breads'), {
      target: {
        value: within(choice('Breads')).getByRole<HTMLOptionElement>('option', { name: 'Tandoor' })
          .value,
      },
    });
    expect(choice('Old menu (hidden in the menu)')).toBeInTheDocument();
    press('Save');
    await waitFor(() => expect(saveKitchenTickets).toHaveBeenCalledTimes(1));
    const [sent] = vi.mocked(saveKitchenTickets).mock.lastCall!;
    expect(sent.stations.map(({ id: was, name }) => [was, name])).toEqual([
      [null, 'Main'],
      [null, 'Tandoor'],
    ]);
    expect(sent.categories).toEqual([
      { id: BREADS, stationKey: sent.stations[1]!.key, prints: true },
    ]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    expect(screen.queryByText('Next: the printer')).not.toBeInTheDocument();

    rerender(
      form({
        enabled: true,
        stations: [
          { id: MAIN, name: 'Main' },
          { id: TANDOOR, name: 'Tandoor' },
        ],
        categories: NEW.categories.map((one) =>
          one.id === BREADS ? { ...one, stationId: TANDOOR } : one,
        ),
      }),
    );
    expect(chosen('Breads')).toHaveTextContent('Tandoor');
    expect(chosen('Starters')).toHaveTextContent('Main');
    expect(screen.getByRole('link', { name: 'Open Kitchen printer' })).toHaveAttribute(
      'href',
      '/staff/printer',
    );
    // Saved again, it names its stations by their ids: none is added twice.
    press('Save');
    await waitFor(() => expect(saveKitchenTickets).toHaveBeenCalledTimes(2));
    expect(vi.mocked(saveKitchenTickets).mock.lastCall![0]).toEqual({
      enabled: true,
      stations: [
        { key: MAIN, id: MAIN, name: 'Main' },
        { key: TANDOOR, id: TANDOOR, name: 'Tandoor' },
      ],
      categories: [],
    });
  });

  it('shows where a removed station’s categories go before anything is saved', () => {
    render(form(SAVED));
    expect(chosen('Breads')).toHaveTextContent('Tandoor');
    expect(chosen('Water')).toHaveTextContent('No ticket');
    press('Remove Tandoor');
    expect(screen.getByRole('status')).toHaveTextContent('2 categories go to Main kitchen now.');
    expect(chosen('Breads')).toHaveTextContent('Main kitchen');
    expect(chosen('Water')).toHaveTextContent('No ticket');
    expect(screen.getByRole('button', { name: 'Add station' })).toHaveFocus();
    expect(saveKitchenTickets).not.toHaveBeenCalled();
    // Names change in the list below as they are typed.
    fireEvent.change(station(2), { target: { value: 'Bar' } });
    expect(
      within(choice('Starters'))
        .getAllByRole('option')
        .map((one) => one.textContent),
    ).toEqual(['Main kitchen', 'Bar', 'No ticket']);
  });

  it('says what is wrong before it saves, and what the server refused after', async () => {
    render(form(SAVED));
    press('Add station');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    press('Save');
    expect(screen.getByRole('alert')).toHaveTextContent('Give this station a name.');
    expect(station(4)).toBeInvalid();
    expect(saveKitchenTickets).not.toHaveBeenCalled();

    vi.mocked(saveKitchenTickets).mockResolvedValue(actionError('Changes are paused.'));
    fireEvent.change(station(4), { target: { value: 'Pizza' } });
    press('Save');
    expect(await screen.findByText('Changes are paused.')).toBeInTheDocument();
    expect(station(4)).toHaveValue('Pizza');
  });

  it('can’t be turned on without the plan, but can be turned off', async () => {
    const { unmount } = render(form(NEW, { canPrintTickets: false }));
    const locked = screen.getByRole('switch', { name: /^Print kitchen tickets/ });
    expect(locked).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Available on Growth')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    unmount();

    render(form(SAVED, { canPrintTickets: false, canOpenPrinter: false }));
    // A support session has no way into the worker panel.
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Print kitchen tickets' }));
    press('Save');
    await waitFor(() => expect(saveKitchenTickets).toHaveBeenCalled());
    expect(vi.mocked(saveKitchenTickets).mock.lastCall![0]).toMatchObject({
      enabled: false,
      categories: [],
    });
  });
});
