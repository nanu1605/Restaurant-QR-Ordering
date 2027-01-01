// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sayIPaid, shareMyDish, splitMyBill } from '@/features/ordering/actions';
import { LangProvider } from '@/features/ordering/components/lang-provider';
import { OrdersView } from '@/features/ordering/components/orders-view';
import { ShareList } from '@/features/ordering/components/share-list';
import { SplitCard } from '@/features/ordering/components/split-card';
import { toBillLink, toCustomerSession } from '@/features/ordering/queries';
import { splitChoiceSchema } from '@/features/ordering/schemas';
import { SPLIT_STRINGS } from '@/features/ordering/split-strings';
import { STRINGS } from '@/features/ordering/strings';
import type { CustomerSessionView, CustomerSplit, ShareDish } from '@/features/ordering/types';

// One bill paid in shares, on the guests' side (docs/DECISIONS.md P11-23): what a phone reads about
// it, the "Your share" card in both languages, and the list behind the bill's link.

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env')>()),
  getPublicEnv: () => ({ NEXT_PUBLIC_SUPABASE_URL: 'https://db.test' }),
}));
vi.mock('@/features/ordering/actions', () => ({
  sayIPaid: vi.fn(),
  shareMyDish: vi.fn(),
  splitMyBill: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const OK = { ok: true as const, data: undefined };
const AT = '2027-01-01T20:42:00+05:30';
const TZ = 'Asia/Kolkata';

beforeEach(() => {
  for (const action of [sayIPaid, shareMyDish, splitMyBill]) {
    vi.mocked(action as () => Promise<typeof OK>)
      .mockReset()
      .mockResolvedValue(OK);
  }
  vi.mocked(toast.error).mockReset();
  window.sessionStorage.clear();
});

// ─── What a phone reads ───────────────────────────────────────────────────────

const LINE = {
  name: 'Paneer Tikka',
  variant: null,
  qty: 1,
  unit_price_paise: 28000,
  line_total_paise: 28000,
  food_type: 'veg',
};

const bill = {
  id: 'b1',
  is_sample: false,
  invoice_number: 'INV/2026-27/00042',
  document_type: 'bill',
  status: 'active',
  payment_status: 'unpaid',
  table_label: '5',
  waiter_name: null,
  generated_at: AT,
  generated_by_name: 'Priya',
  lines: [LINE],
  restaurant: { name: 'Spice Route' },
  gst_mode: 'none',
  gst_rate_bps: 0,
  prices_include_tax: false,
  discount_type: 'none',
  discount_value: 0,
  discount_reason: null,
  service_charge_bps: 0,
  print_count: 0,
  paid_at: null,
  void_reason: null,
  voided_at: null,
  voided_by_name: null,
  subtotal_paise: 124000,
  discount_paise: 0,
  service_charge_paise: 0,
  taxable_paise: 124000,
  cgst_paise: 0,
  sgst_paise: 0,
  total_tax_paise: 0,
  round_off_paise: 0,
  grand_total_paise: 124000,
};

const print = {
  paper_width: '80mm',
  timezone: TZ,
  print_waiter_on_bill: true,
  show_branding: false,
  upi: { vpa: 'cafe@upi', payee_name: 'Spice Route' },
};

describe('a split bill as guests read it', () => {
  const session = (more: object) => ({
    now: AT,
    timezone: TZ,
    cancel_window_seconds: 120,
    access_state: 'full',
    last_session_billed: true,
    bill: { bill, print: { ...print, upi: null } },
    session: null,
    ...more,
  });
  const mine = {
    number: 2,
    amount_paise: 42000,
    state: 'claimed',
    claimed_paise: 38000,
    shared_paise: 8000,
    moved_paise: 0,
    dishes: [
      {
        id: 'd1',
        name: 'Paneer Tikka',
        name_hi: 'पनीर टिक्का',
        variant: 'Half',
        addons: ['Butter'],
        quantity: 2,
        total_paise: 48000,
        shared: false,
        ordered_here: true,
      },
    ],
  };
  const guestSplit = {
    mode: 'dishes',
    can_change: true,
    can_stop: false,
    by_dishes: true,
    people: 3,
    mine,
    shares: null,
    upi_id: 'cafe@upi',
  };

  it('parses the phone’s own share, its dishes named in its language', () => {
    const { view } = toCustomerSession(session({ split: guestSplit }), 'hi');
    expect(view.split).toEqual({
      mode: 'dishes',
      canChange: true,
      canStop: false,
      byDishes: true,
      people: 3,
      mine: {
        number: 2,
        amountPaise: 42000,
        state: 'claimed',
        claimedPaise: 38000,
        sharedPaise: 8000,
        movedPaise: 0,
        dishes: [
          {
            id: 'd1',
            name: 'पनीर टिक्का (Half) + Butter',
            quantity: 2,
            totalPaise: 48000,
            shared: false,
            orderedHere: true,
          },
        ],
      },
      shares: null,
      upiId: 'cafe@upi',
    });
  });

  it('parses the list for a phone without a share, and no split at all', () => {
    const shares = [{ number: 1, amount_paise: 62000, state: 'received' }];
    const listed = toCustomerSession(
      session({ split: { ...guestSplit, mine: null, shares, upi_id: null } }),
    ).view.split!;
    expect(listed.mine).toBeNull();
    expect(listed.shares).toEqual([{ number: 1, amountPaise: 62000, state: 'received' }]);
    expect(toCustomerSession(session({ split: null })).view.split).toBeNull();
    expect(toCustomerSession(session({})).view.split).toBeNull();
  });

  it('parses the shares behind a bill’s link', () => {
    const link = {
      restaurant: { name: 'Spice Route', logo_path: null, accent_color: '#ff6606' },
      timezone: TZ,
      valid_until: AT,
      cancelled: false,
      bill,
      print: { ...print, upi: null },
    };
    expect(toBillLink(link).split).toBeNull();
    expect(
      toBillLink({
        ...link,
        split: { shares: [{ number: 2, amount_paise: 62000, state: 'claimed' }], upi_id: null },
      }).split,
    ).toEqual({ shares: [{ number: 2, amountPaise: 62000, state: 'claimed' }], upiId: null });
  });

  it('lets a guest choose only what the card offers', () => {
    expect(splitChoiceSchema.parse({ mode: 'equal', people: 2 })).toEqual({
      mode: 'equal',
      people: 2,
    });
    for (const choice of [
      { mode: 'equal' },
      { mode: 'equal', people: 1 },
      { mode: 'equal', people: 21 },
      { mode: 'percent' },
    ]) {
      expect(splitChoiceSchema.safeParse(choice).success).toBe(false);
    }
  });

  it('has every refusal a guest can meet, in both languages', () => {
    for (const words of Object.values(SPLIT_STRINGS)) {
      for (const code of [
        'NOT_FOUND',
        'BILL_ALREADY_PAID',
        'SPLIT_CLOSED',
        'SPLIT_CHANGED',
        'SHARE_RECEIVED',
        'NOT_YOUR_ITEM',
        'INVALID_INPUT',
        'FEATURE_NOT_IN_PLAN',
      ] as const) {
        expect(words.errors[code]).toMatch(/[.।]$/);
      }
    }
    const { en, hi } = SPLIT_STRINGS;
    expect([en.people(1), en.people(3), hi.people(1), hi.people(3)]).toEqual([
      '1 person',
      '3 people',
      '1 व्यक्ति',
      '3 लोग',
    ]);
    // Hindi in Devanagari throughout, but for the names it shares with English.
    const { upiId, errors, state, ...words } = SPLIT_STRINGS.hi;
    expect(upiId).toBe('UPI ID');
    const texts = [...Object.values(words), ...Object.values(errors), ...Object.values(state)];
    for (const text of texts.filter((value) => typeof value === 'string')) {
      expect(text).toMatch(/[\u0900-\u097F]/);
    }
  });
});

// ─── The guest's card ─────────────────────────────────────────────────────────

const mineDish = (id: string, name: string, rupees: number, more: Partial<ShareDish> = {}) => ({
  id,
  name,
  quantity: 1,
  totalPaise: rupees * 100,
  shared: false,
  orderedHere: true,
  ...more,
});
type Mine = NonNullable<CustomerSplit['mine']>;
const mine = (more: Partial<Mine> = {}): Mine => ({
  number: 2,
  amountPaise: 42000,
  state: 'unpaid',
  claimedPaise: null,
  sharedPaise: 8000,
  movedPaise: 0,
  dishes: [
    mineDish('d1', 'Paneer Tikka', 240),
    mineDish('d2', 'Butter Naan', 80, { quantity: 2 }),
    mineDish('d3', 'Lassi', 160, { shared: true, orderedHere: false }),
  ],
  ...more,
});
const guest = (more: Partial<CustomerSplit> = {}): CustomerSplit => ({
  mode: 'dishes',
  canChange: true,
  canStop: false,
  byDishes: true,
  people: 2,
  mine: mine(),
  shares: null,
  upiId: 'cafe@upi',
  ...more,
});
const TOKEN = 'ABCDEFGHJKLMNPQR';
const onChange = vi.fn(async () => undefined);
const card = (split: CustomerSplit, { paid = false, lang = 'en' as 'en' | 'hi' } = {}) => (
  <LangProvider lang={lang}>
    <SplitCard
      qrToken={TOKEN}
      invoiceNumber="INV/2026-27/00042"
      split={split}
      paid={paid}
      onChange={onChange}
    />
  </LangProvider>
);
const yourShare = () => screen.getByRole('region', { name: 'Your share' });

/** A button by its name. The space before words for screen readers only is lost in jsdom. */
const button = (name: string, scope: HTMLElement = document.body) =>
  within(scope).getByRole('button', {
    name: (found) => found.replace(/\s/g, '') === name.replace(/\s/g, ''),
  });
const press = (name: string, scope?: HTMLElement) => fireEvent.click(button(name, scope));
/** Once a change is through: a button that waits stays focusable, and says so in aria-disabled. */
const ready = (name: string) =>
  waitFor(() => expect(button(name)).not.toHaveAttribute('aria-disabled', 'true'));

describe('the guest’s card', () => {
  it('shows the share and what it is made of, which adds up to it', () => {
    render(card(guest()));
    expect(yourShare()).toHaveTextContent('Your shareShare 2');
    expect(yourShare()).toHaveTextContent('₹420');
    const text = yourShare().textContent!;
    for (const line of [
      'Paneer Tikka₹240',
      'Butter Naan × 2₹80',
      'Part of shared dishesLassi₹80',
      'Tax, discount and charges₹20',
    ]) {
      expect(text).toContain(line);
    }
    // Someone else's shared dish has no button here.
    expect(screen.getAllByRole('button', { name: /^Share\?/ })).toHaveLength(2);
  });

  it('leaves the last line out when it is nothing, and shows it below zero for a discount', () => {
    const { rerender } = render(card(guest({ mine: mine({ amountPaise: 40000 }) })));
    expect(yourShare()).not.toHaveTextContent('Tax, discount and charges');
    rerender(card(guest({ mine: mine({ amountPaise: 36000 }) })));
    expect(yourShare()).toHaveTextContent('Tax, discount and charges-₹40');
    // What came from someone who left has a line of its own.
    rerender(card(guest({ mine: mine({ amountPaise: 92000, movedPaise: 50000 }) })));
    expect(yourShare()).toHaveTextContent('From a share moved to the others₹500');
    expect(yourShare()).toHaveTextContent('Tax, discount and charges₹20');
  });

  it('shares a dish and takes it back, its button staying where it is', async () => {
    const { rerender } = render(card(guest()));
    const naan = button('Share? Butter Naan × 2, with everyone');
    naan.focus();
    fireEvent.click(naan);
    await waitFor(() => expect(shareMyDish).toHaveBeenCalledWith(TOKEN, 'd2', true));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const shared = mine();
    rerender(
      card(
        guest({
          mine: {
            ...shared,
            dishes: shared.dishes.map((d) => (d.id === 'd2' ? { ...d, shared: true } : d)),
          },
        }),
      ),
    );
    expect(naan).toHaveFocus();
    expect(button('Take back Butter Naan × 2')).toBe(naan);
    expect(yourShare()).toHaveTextContent('Butter Naan × 2Shared by all');
    await waitFor(() => expect(naan).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(naan);
    await waitFor(() => expect(shareMyDish).toHaveBeenLastCalledWith(TOKEN, 'd2', false));
  });

  it('switches between dishes and equal parts, and changes the number of people', async () => {
    const { rerender } = render(card(guest({ people: 3 })));
    press('Equally');
    await waitFor(() =>
      expect(splitMyBill).toHaveBeenCalledWith(TOKEN, { mode: 'equal', people: 3 }),
    );
    rerender(card(guest({ mode: 'equal', people: 3, mine: mine({ dishes: [], sharedPaise: 0 }) })));
    expect(yourShare()).toHaveTextContent('3 people');
    expect(yourShare()).not.toHaveTextContent('Tax, discount and charges');
    await ready('One person less');
    press('One person less');
    await waitFor(() =>
      expect(splitMyBill).toHaveBeenLastCalledWith(TOKEN, { mode: 'equal', people: 2 }),
    );
    await ready('By dishes');
    press('By dishes');
    await waitFor(() => expect(splitMyBill).toHaveBeenLastCalledWith(TOKEN, { mode: 'dishes' }));
  });

  it('starts from one quiet button, and a split of theirs can be stopped', async () => {
    const none = guest({ mode: null, mine: null, byDishes: false, people: 0 });
    const { rerender } = render(card(none));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    press('Split the bill');
    await waitFor(() =>
      expect(splitMyBill).toHaveBeenCalledWith(TOKEN, { mode: 'equal', people: 2 }),
    );
    const started = guest({
      mode: 'equal',
      byDishes: false,
      canStop: true,
      mine: mine({ number: 1, dishes: [], sharedPaise: 0 }),
    });
    rerender(card(started));
    expect(screen.getByRole('heading', { name: 'Your share' })).toHaveFocus();
    // One phone ordered: nothing to tell apart by dishes.
    expect(screen.queryByRole('button', { name: 'By dishes' })).not.toBeInTheDocument();
    await ready('Don’t split');
    press('Don’t split');
    await waitFor(() => expect(splitMyBill).toHaveBeenLastCalledWith(TOKEN, { mode: 'none' }));
    rerender(card(none));
    expect(screen.getByRole('button', { name: 'Split the bill' })).toHaveFocus();
  });

  it('copies the UPI ID and the plain amount', async () => {
    const copied: string[] = [];
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText: async (text: string) => void copied.push(text) },
    });
    render(card(guest()));
    press('Copy UPI ID');
    await waitFor(() => button('Copied UPI ID'));
    press('Copy Amount');
    await waitFor(() => button('Copied Amount'));
    expect(copied).toEqual(['cafe@upi', '420']);
    vi.unstubAllGlobals();
  });

  it('doesn’t let a guest say they paid another amount than they copied', async () => {
    const more = guest({ mine: mine({ amountPaise: 56000 }) });
    const { rerender, unmount } = render(card(guest()));
    press('Copy Amount');
    rerender(card(more));
    expect(yourShare()).toHaveTextContent(
      'When you copied, your share was ₹420. It’s ₹560 now. If you’ve paid already, please ask the staff. If not, copy the new amount.',
    );
    expect(screen.queryByRole('button', { name: /^I’ve paid/ })).not.toBeInTheDocument();
    // A phone may drop the page while its guest is in the UPI app.
    unmount();
    const reopened = render(card(more, { lang: 'hi' }));
    expect(screen.getByRole('region', { name: 'आपका हिस्सा' })).toHaveTextContent(
      'कॉपी करते समय आपका हिस्सा ₹420 था, अब ₹560 है। भुगतान कर दिया है, तो कृपया स्टाफ़ से पूछें। अभी नहीं किया, तो नई रकम कॉपी करें।',
    );
    expect(screen.queryByRole('button', { name: /^मैंने/ })).not.toBeInTheDocument();
    reopened.rerender(card(more));
    // Only the UPI ID again: they may still be paying the amount from before.
    press('Copy UPI ID');
    expect(screen.queryByRole('button', { name: /^I’ve paid/ })).not.toBeInTheDocument();
    press('Copy Amount');
    expect(yourShare()).not.toHaveTextContent('When you copied');
    press('I’ve paid ₹560');
    await waitFor(() => expect(sayIPaid).toHaveBeenCalledWith(TOKEN, 56000));
  });

  it('takes the UPI ID alone for the amount beside it, and asks nothing once that is right again', () => {
    const more = mine({ amountPaise: 56000 });
    const { rerender } = render(card(guest()));
    press('Copy UPI ID');
    rerender(card(guest({ mine: more })));
    expect(yourShare()).toHaveTextContent('When you copied, your share was ₹420. It’s ₹560 now.');
    rerender(card(guest()));
    expect(screen.getByRole('button', { name: 'I’ve paid ₹420' })).toBeEnabled();
    // Told the staff already: what they said then is what counts.
    rerender(card(guest({ mine: { ...more, state: 'claimed', claimedPaise: 42000 } })));
    expect(yourShare()).toHaveTextContent('You said you paid ₹420. Your share is ₹560 now');
    expect(yourShare()).not.toHaveTextContent('When you copied');
  });

  it('sends to the counter when the restaurant prints no UPI QR', () => {
    render(card(guest({ upiId: null })));
    expect(yourShare()).toHaveTextContent('Pay your share at the counter or to your server.');
    expect(screen.queryByRole('button', { name: /^Copy/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'I’ve paid ₹420' })).toBeEnabled();
  });

  it('tells the staff it is paid, then waits for their word', async () => {
    const { container, rerender } = render(card(guest()));
    press('I’ve paid ₹420');
    await waitFor(() => expect(sayIPaid).toHaveBeenCalledWith(TOKEN, 42000));
    const claimed = mine({ state: 'claimed', claimedPaise: 42000 });
    rerender(card(guest({ canChange: false, mine: claimed })));
    expect(yourShare()).toHaveTextContent('You said you’ve paid. The staff will confirm it here.');
    expect(screen.queryByRole('button', { name: /^I’ve paid/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Share\?|^Equally/ })).not.toBeInTheDocument();
    // Staff changed the split after the guest paid.
    rerender(card(guest({ canChange: false, mine: { ...claimed, amountPaise: 56000 } })));
    expect(yourShare()).toHaveTextContent(
      'You said you paid ₹420. Your share is ₹560 now: please ask the staff.',
    );
    rerender(card(guest({ canChange: false, mine: mine({ state: 'received' }) })));
    expect(yourShare()).toHaveTextContent('The staff have received your share. Thank you!');
    expect(container.querySelector('.tick-draw')).not.toBeNull();
    expect(yourShare()).not.toHaveTextContent('UPI ID');
    rerender(
      card(guest({ canChange: false, upiId: null, mine: mine({ state: 'received' }) }), {
        paid: true,
      }),
    );
    expect(yourShare()).toHaveTextContent('The whole bill is paid. Thank you!');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says why it can’t be changed any more, and that there is nothing to pay', () => {
    const { rerender } = render(card(guest({ canChange: false })));
    expect(yourShare()).toHaveTextContent('The split can’t be changed here any more.');
    expect(screen.getByRole('button', { name: 'I’ve paid ₹420' })).toBeEnabled();
    rerender(card(guest({ mine: mine({ amountPaise: 0, sharedPaise: 0, dishes: [] }) })));
    expect(yourShare()).toHaveTextContent('You have nothing to pay.');
    expect(screen.queryByRole('button', { name: /^I’ve paid/ })).not.toBeInTheDocument();
    expect(yourShare()).not.toHaveTextContent('UPI ID');
  });

  it('lists the shares for a phone without one', () => {
    const shares = [
      { number: 1, amountPaise: 62000, state: 'received' as const },
      { number: 2, amountPaise: 62000, state: 'claimed' as const },
    ];
    const { rerender } = render(card(guest({ mode: 'equal', mine: null, shares })));
    const list = screen.getByRole('region', { name: 'How the bill is split' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Share 1Paid₹620', 'Share 2Waiting for staff to confirm₹620']);
    // It may still ask for one more person, and can't say it paid.
    expect(screen.getByRole('button', { name: 'One person more' })).toBeEnabled();
    expect(button('Copy UPI ID')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^I’ve paid/ })).not.toBeInTheDocument();
    rerender(
      card(guest({ mode: 'equal', canChange: false, mine: null, upiId: null, shares }), {
        paid: true,
      }),
    );
    expect(within(list).getAllByRole('listitem')[1]).toHaveTextContent('Share 2Paid₹620');
  });

  it('says what went wrong, and looks again', async () => {
    onChange.mockClear();
    vi.mocked(sayIPaid).mockResolvedValue({ ok: false, error: 'Your share has just changed.' });
    render(card(guest()));
    press('I’ve paid ₹420');
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Your share has just changed.'));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('is in Hindi for a phone that chose it', () => {
    render(card(guest(), { lang: 'hi' }));
    const hindi = screen.getByRole('region', { name: 'आपका हिस्सा' });
    expect(hindi).toHaveTextContent('हिस्सा 2');
    expect(hindi).toHaveTextContent('साझा डिश में आपका हिस्सा');
    expect(screen.getByRole('button', { name: 'मैंने ₹420 का भुगतान कर दिया' })).toBeEnabled();
    expect(button('साझा करें? Paneer Tikka, सबके साथ')).toBeEnabled();
  });
});

describe('the orders page', () => {
  it('keeps the newer of two answers that come the wrong way round', async () => {
    const view = (now: string, paid: boolean): CustomerSessionView => ({
      now: `2027-01-01T20:42:${now}+05:30`,
      timezone: TZ,
      cancelWindowSeconds: 120,
      canOrder: false,
      lastSessionBilled: true,
      bill: { invoiceNumber: 'INV/2026-27/00042', paid },
      split: null,
      rounds: null,
    });
    const answers: ((body: CustomerSessionView) => void)[] = [];
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise((resolve) => {
          answers.push((body) => resolve({ ok: true, json: async () => body }));
        }),
    );
    render(
      <LangProvider lang="en">
        <OrdersView qrToken={TOKEN} initial={view('00', false)} />
      </LangProvider>,
    );
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent(document, new Event('visibilitychange'));
    expect(answers).toHaveLength(2);
    const { billed, billPaid } = STRINGS.en.orders;
    const said = () => screen.getAllByRole('status')[0];
    expect(said()).toHaveTextContent(billed);
    await act(async () => answers[1]!(view('12', true)));
    expect(said()).toHaveTextContent(billPaid);
    await act(async () => answers[0]!(view('10', false)));
    expect(said()).toHaveTextContent(billPaid);
    vi.unstubAllGlobals();
  });
});

describe('the list behind a bill’s link', () => {
  it('has every share, an empty one without a state', () => {
    render(
      <ShareList
        words={SPLIT_STRINGS.hi}
        shares={[
          { number: 1, amountPaise: 124000, state: 'unpaid' },
          { number: 2, amountPaise: 0, state: 'unpaid' },
        ]}
      />,
    );
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'हिस्सा 1भुगतान बाक़ी₹1,240',
      'हिस्सा 2₹0',
    ]);
  });
});
