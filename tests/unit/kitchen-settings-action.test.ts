import { refresh } from 'next/cache';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { notePlanLimit } from '@/features/plans/plan-limit-events';
import { saveKitchenTickets } from '@/features/settings/actions';
import type { KitchenTab } from '@/features/settings/kitchen';
import { requireMember } from '@/lib/auth/guards';

// Saving Settings → Kitchen tickets (docs/DECISIONS.md P11-24): what goes to the database, and what an
// owner reads when it refuses.

const db = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('next/cache', () => ({ refresh: vi.fn() }));
vi.mock('@/lib/auth/guards', () => ({ requireMember: vi.fn() }));
vi.mock('@/lib/auth/access', () => ({ getRestaurantAccess: vi.fn() }));
vi.mock('@/features/plans/plan-limit-events', () => ({ notePlanLimit: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db }));

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const tab: KitchenTab = {
  enabled: true,
  stations: [
    { key: id(7), id: id(7), name: ' Main kitchen ' },
    { key: 'new', id: null, name: 'Tandoor' },
  ],
  categories: [
    { id: id(1), stationKey: 'new', prints: true },
    { id: id(2), stationKey: null, prints: false },
  ],
};
const refuse = (message: string, details = '') =>
  db.rpc.mockResolvedValue({ error: { code: 'P0001', message, details } });

beforeEach(() => {
  db.rpc.mockReset().mockResolvedValue({ error: null });
  vi.mocked(refresh).mockClear();
  vi.mocked(notePlanLimit).mockClear();
});

describe('saveKitchenTickets', () => {
  it('sends the whole tab in one call, for owners and managers', async () => {
    await expect(saveKitchenTickets(tab)).resolves.toEqual({ ok: true, data: undefined });
    expect(requireMember).toHaveBeenCalledWith(['owner', 'manager']);
    expect(db.rpc).toHaveBeenCalledWith('admin_save_kitchen_tickets', {
      p_enabled: true,
      p_stations: [
        { key: id(7), id: id(7), name: 'Main kitchen' },
        { key: 'new', id: null, name: 'Tandoor' },
      ],
      p_categories: [
        { id: id(1), station_key: 'new', prints: true },
        { id: id(2), station_key: null, prints: false },
      ],
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('refuses what the form never sends, without asking the database', async () => {
    const result = await saveKitchenTickets({ ...tab, stations: [] });
    expect(result.ok).toBe(false);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('words the database’s refusals', async () => {
    refuse('STATION_NAME_TAKEN', 'Tandoor');
    await expect(saveKitchenTickets(tab)).resolves.toMatchObject({
      ok: false,
      error: 'Two kitchen stations are called “Tandoor”. Give each its own name.',
    });
    expect(refresh).not.toHaveBeenCalled();

    refuse('FEATURE_NOT_IN_PLAN', 'kot_printing');
    await expect(saveKitchenTickets(tab)).resolves.toMatchObject({ ok: false });
    // The team sees who would like a bigger plan (SA-13).
    expect(notePlanLimit).toHaveBeenLastCalledWith(
      expect.objectContaining({ details: 'kot_printing' }),
    );
  });

  it('reads the page again when someone else changed the stations or the menu', async () => {
    refuse('NOT_FOUND', 'station');
    await expect(saveKitchenTickets(tab)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('Someone else changed the stations or the menu'),
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
