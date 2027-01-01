import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sayIPaid, shareMyDish, splitMyBill } from '@/features/ordering/actions';
import { SPLIT_STRINGS } from '@/features/ordering/split-strings';
import { STRINGS } from '@/features/ordering/strings';

// What a guest's phone may ask of its bill's shares (docs/DECISIONS.md P11-23): the device id comes
// from the cookie alone, and every refusal is said in the phone's language.

const phone = vi.hoisted(() => ({
  lang: 'en' as 'en' | 'hi',
  device: 'phone-1' as string | null,
  error: null as { code: string; message: string } | null,
  calls: [] as [string, unknown][],
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('@/features/ordering/lang', () => ({
  getLang: async () => phone.lang,
  getStrings: async () => STRINGS[phone.lang],
}));
vi.mock('@/features/ordering/device', () => ({
  readDeviceId: async () => phone.device,
  ensureDeviceId: async () => phone.device,
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (name: string, args: unknown) => {
      phone.calls.push([name, args]);
      return { data: null, error: phone.error };
    },
  }),
}));

const TOKEN = 'ABCDEFGHJKLMNPQR';
const DISH = '1b0f8f6e-6c1c-4a5e-9a39-5b6a2f6f1a11';
const refused = (message: string) => ({ code: 'P0001', message });

beforeEach(() => {
  Object.assign(phone, { lang: 'en', device: 'phone-1', error: null, calls: [] });
});

describe('a guest’s changes to a split bill', () => {
  it('go to the database for this phone', async () => {
    expect(await splitMyBill(TOKEN, { mode: 'equal', people: 3 })).toEqual({ ok: true });
    await splitMyBill(TOKEN, { mode: 'none' });
    await shareMyDish(TOKEN, DISH, true);
    await sayIPaid(TOKEN, 42000);
    const ids = { p_qr_token: TOKEN, p_device_id: 'phone-1' };
    expect(phone.calls).toEqual([
      ['customer_split_bill', { ...ids, p_mode: 'equal', p_people: 3 }],
      ['customer_split_bill', { ...ids, p_mode: 'none', p_people: undefined }],
      ['customer_share_dish', { ...ids, p_order_item_id: DISH, p_shared: true }],
      ['customer_claim_share', { ...ids, p_amount_paise: 42000 }],
    ]);
  });

  it('are refused in words about the bill, in the phone’s language', async () => {
    phone.error = refused('SPLIT_CLOSED');
    expect(await shareMyDish(TOKEN, DISH, true)).toMatchObject({
      ok: false,
      error: SPLIT_STRINGS.en.errors.SPLIT_CLOSED,
    });
    phone.lang = 'hi';
    expect(await shareMyDish(TOKEN, DISH, true)).toMatchObject({
      ok: false,
      error: SPLIT_STRINGS.hi.errors.SPLIT_CLOSED,
    });
    // What the other screens say already, for what has nothing to do with the split.
    phone.error = refused('TABLE_NOT_FOUND');
    expect(await sayIPaid(TOKEN, 42000)).toMatchObject({
      ok: false,
      error: STRINGS.hi.errors.TABLE_NOT_FOUND,
    });
  });

  it('never reach the database from a phone without the cookie, or with nonsense', async () => {
    phone.device = null;
    expect(await sayIPaid(TOKEN, 42000)).toMatchObject({
      ok: false,
      error: SPLIT_STRINGS.en.errors.NOT_FOUND,
    });
    phone.device = 'phone-1';
    for (const answer of [
      await sayIPaid('no-such-table', 42000),
      await sayIPaid(TOKEN, 0),
      await sayIPaid(TOKEN, 420.5),
      await shareMyDish(TOKEN, 'dish', true),
      await shareMyDish(TOKEN, DISH, 'yes' as unknown as boolean),
      await splitMyBill(TOKEN, { mode: 'equal', people: 21 }),
      await splitMyBill(TOKEN, { mode: 'percent' } as never),
    ]) {
      expect(answer.ok).toBe(false);
    }
    expect(phone.calls).toEqual([]);
  });
});
