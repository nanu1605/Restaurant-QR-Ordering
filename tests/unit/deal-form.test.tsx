// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DealControls } from '@/features/platform/components/pricing-controls';
import { setDeal } from '@/features/platform/offer-actions';
import { AGREED_PRICE_REFUSED } from '@/features/platform/offers';
import { actionError, actionOk } from '@/lib/action-result';

// Setting one restaurant's price (docs/DECISIONS.md SA-77+). A price we agreed is a discount, so
// the dialog names the list price before the database refuses one at or above it.

vi.mock('@/features/platform/offer-actions', () => ({
  endDeal: vi.fn(),
  removeOverride: vi.fn(),
  setDeal: vi.fn(),
  setOverride: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const RESTAURANT = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';
const PLANS = [{ code: 'growth', name: 'Growth', monthlyPaise: 89900, yearlyPaise: 899000 }];

async function agree(price: string) {
  render(
    <DealControls
      restaurantId={RESTAURANT}
      plans={PLANS}
      current={{ planCode: 'growth', cycle: 'monthly' }}
      canEnd={false}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Set a price' }));
  const dialog = await screen.findByRole('dialog', { name: 'Set a price' });
  fireEvent.click(within(dialog).getByRole('radio', { name: 'A price we agreed' }));
  fireEvent.change(await within(dialog).findByLabelText('Price before GST, in rupees'), {
    target: { value: price },
  });
  fireEvent.change(within(dialog).getByLabelText('Why'), { target: { value: 'Friend' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Set the price' }));
  return dialog;
}

beforeEach(() => {
  vi.mocked(setDeal)
    .mockReset()
    .mockResolvedValue(actionOk({ appliedNow: true }));
});

describe('Set a price', () => {
  it('names the list price when an agreed price is at or above it, without sending it', async () => {
    const dialog = await agree('1200');
    expect(
      await within(dialog).findByText('Enter less than the list price, ₹899.'),
    ).toBeInTheDocument();
    expect(setDeal).not.toHaveBeenCalled();
  });

  it('puts the database’s refusal of the price under the price', async () => {
    vi.mocked(setDeal).mockResolvedValue({
      ...actionError('Some details are not valid. Check them and try again.'),
      code: 'INVALID_INPUT',
      detail: 'price_paise',
    });
    const dialog = await agree('800');
    expect(await within(dialog).findByText(AGREED_PRICE_REFUSED)).toBeInTheDocument();
    expect(setDeal).toHaveBeenCalledOnce();
  });

  it('sends a price under the list price', async () => {
    await agree('699');
    await waitFor(() =>
      expect(setDeal).toHaveBeenCalledWith(
        RESTAURANT,
        expect.objectContaining({ mode: 'custom', price: '699', reason: 'Friend' }),
      ),
    );
  });
});
