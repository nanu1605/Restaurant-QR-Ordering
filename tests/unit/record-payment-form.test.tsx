// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BILLING_DETAILS_FIRST,
  BILLING_DETAILS_REQUIRED,
} from '@/features/invoices/billing-details';
import { recordManualPayment, sendPaymentLink } from '@/features/platform/actions';
import {
  DuesActions,
  RestaurantActions,
  type LinkDefaults,
  type PaymentInvoicing,
} from '@/features/platform/components/restaurant-actions';
import { actionError, actionOk } from '@/lib/action-result';

// Recording a payment by hand and sending a payment link from a restaurant's page
// (docs/DECISIONS.md SA-101, SA-105): billing details first, the day the money came, money from
// before GST invoices said to be invoiced by hand, and one request id a form opened.

vi.mock('@/features/platform/actions', () => ({
  addNote: vi.fn(),
  cancelRestaurantAutopay: vi.fn(),
  changePlan: vi.fn(),
  editNote: vi.fn(),
  extendTrial: vi.fn(),
  pinNote: vi.fn(),
  recordManualPayment: vi.fn(),
  resetOwnerPassword: vi.fn(),
  sendPaymentLink: vi.fn(),
  suspendRestaurant: vi.fn(),
  syncRazorpay: vi.fn(),
  unsuspendRestaurant: vi.fn(),
}));
vi.mock('@/features/support/access-actions', () => ({ startSupportSession: vi.fn() }));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const RESTAURANT = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';
const FIRST_DAY = '2026-12-17';
const LINK_DEFAULTS: LinkDefaults = {
  planName: 'Growth',
  monthlyPaise: 89900,
  yearlyPaise: 899000,
  setupFeePaise: 49900,
  setupFeeDiscountPaise: 50000,
};

function actions(invoicing: PaymentInvoicing, status: 'active' | 'closed' = 'active') {
  return render(
    <RestaurantActions
      restaurantId={RESTAURANT}
      restaurantName="Sample Kitchen"
      status={status}
      subscription={{ status: 'trialing', planCode: 'growth' }}
      plans={[{ code: 'growth', name: 'Growth' }]}
      paymentStart="2026-12-20"
      razorpay={{ subscriptionId: null, autopay: 'off', linkDefaults: LINK_DEFAULTS }}
      support={{ state: 'none', lastName: '' }}
      can={{ manage: false, record: true, support: false }}
      invoicing={invoicing}
    />,
  );
}

async function open(action: 'Record payment' | 'Send payment link') {
  fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
  return screen.findByRole('dialog', { name: action });
}

const payment = () => ({ ok: true as const, data: { extended: true } });

beforeEach(() => {
  // Only the clock's date: the dialogs' own timers run as usual.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.mocked(recordManualPayment).mockReset().mockResolvedValue(payment());
  vi.mocked(sendPaymentLink).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Record payment', () => {
  it('asks for the restaurant’s billing details first, on its Billing tab', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
    actions({ billingDetails: false, taxInvoicesFrom: FIRST_DAY });
    const dialog = await open('Record payment');
    expect(dialog).toHaveTextContent(BILLING_DETAILS_FIRST.team);
    expect(within(dialog).getByRole('link', { name: 'Add billing details' })).toHaveAttribute(
      'href',
      `/super/restaurants/${RESTAURANT}/billing#section-billing-details`,
    );
    expect(within(dialog).queryByLabelText('Amount received, with GST (₹)')).toBeNull();
  });

  it('keeps that way open for a closed account, whose billing details the team can still add', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
    actions({ billingDetails: false, taxInvoicesFrom: FIRST_DAY }, 'closed');
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    // Money can still arrive (SA-94): only what money needs is left.
    expect(await screen.findByRole('menuitem', { name: 'Record payment' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Send payment link' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Record payment' }));
    const dialog = await screen.findByRole('dialog', { name: 'Record payment' });
    expect(dialog).toHaveTextContent(BILLING_DETAILS_FIRST.team);
    expect(within(dialog).getByRole('link', { name: 'Add billing details' })).toHaveAttribute(
      'href',
      `/super/restaurants/${RESTAURANT}/billing#section-billing-details`,
    );
  });

  it('takes the day received, today unless changed, and sends it with one request id', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z')); // 20 Dec, 11:30 in India
    vi.mocked(recordManualPayment)
      .mockResolvedValueOnce(actionError('Something went wrong. Try again.'))
      .mockResolvedValueOnce(payment());
    actions({ billingDetails: true, taxInvoicesFrom: FIRST_DAY });
    const dialog = await open('Record payment');
    const day = within(dialog).getByLabelText('Received on');
    expect(day).toHaveValue('2026-12-20');
    expect(day).toHaveAttribute('max', '2026-12-20');
    expect(day).toHaveAttribute('min', '2025-12-20');
    // After GST invoices began, nothing to ask.
    expect(within(dialog).queryByRole('checkbox', { name: /Invoiced by hand/ })).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Amount received, with GST (₹)'), {
      target: { value: '1060.82' },
    });
    fireEvent.change(day, { target: { value: '2026-12-18' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Something went wrong. Try again.',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    await waitFor(() => expect(recordManualPayment).toHaveBeenCalledTimes(2));
    const [first, second] = vi.mocked(recordManualPayment).mock.calls.map(([, input]) => input);
    expect(first).toMatchObject({
      amount: '1060.82',
      receivedOn: '2026-12-18',
      invoicedByHand: false,
    });
    expect(first!.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
    // Sent again after a failure: the same request, so it is recorded once.
    expect(second!.clientRequestId).toBe(first!.clientRequestId);
  });

  it('asks whether money from before GST invoices began was invoiced by hand', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
    actions({ billingDetails: true, taxInvoicesFrom: FIRST_DAY });
    const dialog = await open('Record payment');
    fireEvent.change(within(dialog).getByLabelText('Amount received, with GST (₹)'), {
      target: { value: '588.82' },
    });
    fireEvent.change(within(dialog).getByLabelText('Received on'), {
      target: { value: '2026-12-16' },
    });
    const byHand = within(dialog).getByRole('checkbox', { name: 'Invoiced by hand (MMH series)' });
    expect(dialog).toHaveTextContent(
      'GST invoices began here on 17 Dec 2026: money received before that was invoiced by hand, so it gets no MM invoice.',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    expect(
      await within(dialog).findByText(
        'Money received before 17 Dec 2026 was invoiced by hand (the MMH series). Record it as invoiced by hand.',
      ),
    ).toBeInTheDocument();
    expect(recordManualPayment).not.toHaveBeenCalled();

    fireEvent.click(byHand);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    await waitFor(() =>
      expect(recordManualPayment).toHaveBeenCalledWith(
        RESTAURANT,
        expect.objectContaining({ receivedOn: '2026-12-16', invoicedByHand: true }),
      ),
    );
  });

  it('leaves the choice to the team on the day GST invoices began', async () => {
    vi.setSystemTime(new Date('2026-12-17T06:00:00Z'));
    actions({ billingDetails: true, taxInvoicesFrom: FIRST_DAY });
    const dialog = await open('Record payment');
    expect(
      within(dialog).getByRole('checkbox', { name: 'Invoiced by hand (MMH series)' }),
    ).not.toBeChecked();
    expect(dialog).toHaveTextContent('Tick only if this money was invoiced by hand');
    fireEvent.change(within(dialog).getByLabelText('Amount received, with GST (₹)'), {
      target: { value: '588.82' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    await waitFor(() =>
      expect(recordManualPayment).toHaveBeenCalledWith(
        RESTAURANT,
        expect.objectContaining({ receivedOn: FIRST_DAY, invoicedByHand: false }),
      ),
    );
  });

  it('learns from the server what the page didn’t know', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
    vi.mocked(recordManualPayment).mockResolvedValueOnce({
      ok: false,
      error:
        'Money received before 17 Dec 2026 was invoiced by hand (the MMH series). Record it as invoiced by hand.',
      code: 'RECEIVED_BEFORE_TAX_INVOICES',
      detail: FIRST_DAY,
    });
    render(
      <DuesActions
        restaurantId={RESTAURANT}
        restaurantName="Sample Kitchen"
        canExtendTrial={false}
        paymentStart="2026-12-20"
        linkDefaults={null}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    const dialog = await screen.findByRole('dialog', { name: 'Record payment for Sample Kitchen' });
    fireEvent.change(within(dialog).getByLabelText('Amount received, with GST (₹)'), {
      target: { value: '588.82' },
    });
    fireEvent.change(within(dialog).getByLabelText('Received on'), {
      target: { value: '2026-12-10' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    // The box appears with the server's words on it.
    const byHand = await within(dialog).findByRole('checkbox', {
      name: 'Invoiced by hand (MMH series)',
    });
    expect(dialog).toHaveTextContent('Record it as invoiced by hand.');
    fireEvent.click(byHand);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    await waitFor(() =>
      expect(recordManualPayment).toHaveBeenLastCalledWith(
        RESTAURANT,
        expect.objectContaining({ receivedOn: '2026-12-10', invoicedByHand: true }),
      ),
    );
  });

  it('asks for a day received that was emptied, rather than taking today', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
    actions({ billingDetails: true, taxInvoicesFrom: FIRST_DAY });
    const dialog = await open('Record payment');
    fireEvent.change(within(dialog).getByLabelText('Amount received, with GST (₹)'), {
      target: { value: '588.82' },
    });
    fireEvent.change(within(dialog).getByLabelText('Received on'), { target: { value: '' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    expect(await within(dialog).findByText('Choose a date.')).toBeInTheDocument();
    expect(recordManualPayment).not.toHaveBeenCalled();
  });

  it('shows a refusal about the first day above the button when the box isn’t there', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
    vi.mocked(recordManualPayment).mockResolvedValueOnce({
      ok: false,
      error:
        'Money received before GST invoices began was invoiced by hand (the MMH series). Record it as invoiced by hand.',
      code: 'RECEIVED_BEFORE_TAX_INVOICES',
      detail: '',
    });
    actions({ billingDetails: true });
    const dialog = await open('Record payment');
    fireEvent.change(within(dialog).getByLabelText('Amount received, with GST (₹)'), {
      target: { value: '588.82' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Record it as invoiced by hand.',
    );
    expect(within(dialog).queryByRole('checkbox', { name: /Invoiced by hand/ })).toBeNull();
  });

  it('gives way to the billing details when the server asks for them', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
    vi.mocked(recordManualPayment).mockResolvedValueOnce({
      ...actionError(BILLING_DETAILS_FIRST.team),
      code: BILLING_DETAILS_REQUIRED,
    });
    render(
      <DuesActions
        restaurantId={RESTAURANT}
        restaurantName="Sample Kitchen"
        canExtendTrial={false}
        paymentStart="2026-12-20"
        linkDefaults={null}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    const dialog = await screen.findByRole('dialog', { name: 'Record payment for Sample Kitchen' });
    fireEvent.change(within(dialog).getByLabelText('Amount received, with GST (₹)'), {
      target: { value: '588.82' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    expect(
      await within(dialog).findByRole('link', { name: 'Add billing details' }),
    ).toHaveAttribute('href', `/super/restaurants/${RESTAURANT}/billing#section-billing-details`);
    expect(dialog).toHaveTextContent(BILLING_DETAILS_FIRST.team);
  });
});

describe('Send payment link', () => {
  it('asks for the billing details first', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
    actions({ billingDetails: false, taxInvoicesFrom: FIRST_DAY });
    const dialog = await open('Send payment link');
    expect(dialog).toHaveTextContent(BILLING_DETAILS_FIRST.team);
    expect(within(dialog).getByRole('link', { name: 'Add billing details' })).toBeVisible();
    expect(sendPaymentLink).not.toHaveBeenCalled();
  });

  it('sends one once they are there', async () => {
    vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
    vi.mocked(sendPaymentLink).mockResolvedValue(
      actionOk({ shortUrl: 'https://rzp.io/i/sample', sentTo: [] }),
    );
    actions({ billingDetails: true, taxInvoicesFrom: FIRST_DAY });
    const dialog = await open('Send payment link');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send link' }));
    await waitFor(() => expect(sendPaymentLink).toHaveBeenCalledTimes(1));
    expect(await within(dialog).findByLabelText('Payment link')).toHaveValue(
      'https://rzp.io/i/sample',
    );
  });
});
