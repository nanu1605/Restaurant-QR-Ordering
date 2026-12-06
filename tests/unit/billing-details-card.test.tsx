// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { platformSaveBillingDetails, saveBillingDetails } from '@/features/invoices/actions';
import type { BillingDetails, BillingDetailsInput } from '@/features/invoices/billing-details';
import {
  BILLING_DETAILS_NOT_SAVED,
  BillingDetailsCard,
} from '@/features/invoices/components/billing-details-card';
import {
  CLOSED_BILLING_DETAILS,
  TeamBillingDetails,
} from '@/features/invoices/components/team-invoices';
import { actionError, actionOk } from '@/lib/action-result';

// The billing details card (docs/DECISIONS.md SA-105): what a restaurant's GST invoices are made
// out to, kept by its owner on the Subscription page and by the team on its Billing tab.

vi.mock('@/features/invoices/actions', () => ({
  saveBillingDetails: vi.fn(),
  platformSaveBillingDetails: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const RESTAURANT = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';

const PREFILL: BillingDetailsInput = {
  legalName: '',
  tradeName: 'Sample Kitchen',
  gstin: '',
  addressLine1: '12 MG Road',
  addressLine2: '',
  city: 'Indore',
  stateCode: '23',
  pincode: '452001',
  isSez: false,
};

const SAVED: BillingDetails = {
  restaurantId: RESTAURANT,
  legalName: 'Sample Foods LLP',
  tradeName: null,
  gstin: '27AAPFU0939F1ZV',
  addressLine1: '4 Linking Road',
  addressLine2: null,
  city: 'Mumbai',
  stateCode: '27',
  pincode: '400050',
  isSez: false,
  updatedAt: '2026-12-04T06:30:00+00:00',
};

const form = () => screen.getByRole('form', { name: 'Billing details' });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save billing details' }));
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(within(form()).getByLabelText(label), { target: { value } });

beforeEach(() => {
  vi.mocked(saveBillingDetails).mockReset().mockResolvedValue(actionOk());
  vi.mocked(platformSaveBillingDetails).mockReset().mockResolvedValue(actionOk());
  vi.mocked(toast.success).mockClear();
});

describe('the owner’s billing details', () => {
  it('start as a form drafted from the restaurant’s profile, with what they are for', () => {
    render(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
      />,
    );
    expect(
      screen.getByText('Printed on your GST invoices. Add your GSTIN to claim input tax credit.'),
    ).toBeInTheDocument();
    expect(screen.getByText(/Changes apply to invoices issued after you save/)).toBeInTheDocument();
    expect(within(form()).getByLabelText('Trade name (optional)')).toHaveValue('Sample Kitchen');
    expect(within(form()).getByLabelText('City')).toHaveValue('Indore');
    expect(within(form()).getByLabelText('State')).toHaveValue('23');
    // The first details can't be skipped: checkout waits for them.
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    // Drafted, not saved: said so, without IGST or the PAN's jargon.
    expect(screen.getByText(BILLING_DETAILS_NOT_SAVED.owner)).toBeInTheDocument();
    expect(
      screen.getByText(
        'As on your GST registration, or on your PAN card if you aren’t registered.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Tick only if your business is registered as a unit or developer in a Special Economic Zone (SEZ). It needs its GSTIN.',
      ),
    ).toBeInTheDocument();
    // There from the start: it leaves the page's focus alone.
    expect(within(form()).getByLabelText('Legal name')).not.toHaveFocus();
  });

  it('ask for what is missing, and save nothing until it is there', async () => {
    render(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
      />,
    );
    type('PIN code', '45200');
    save();
    expect(
      await screen.findByText('Enter the legal name, as on the GST or PAN registration.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Enter a 6-digit PIN code.')).toBeInTheDocument();
    expect(within(form()).getByLabelText('Legal name')).toHaveAttribute('aria-invalid', 'true');
    expect(saveBillingDetails).not.toHaveBeenCalled();
  });

  it('say what is wrong with a GSTIN, in words', async () => {
    render(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
      />,
    );
    type('Legal name', 'Sample Kitchen Private Limited');
    type('GSTIN (optional)', '27AAPFU0939F1ZW');
    save();
    expect(
      await screen.findByText('The last character doesn’t match. Check the GSTIN.'),
    ).toBeInTheDocument();
    type('GSTIN (optional)', '99AAPFU0939F1ZV');
    expect(
      await screen.findByText('The first two digits aren’t a GST state code. Check the GSTIN.'),
    ).toBeInTheDocument();
    type('GSTIN (optional)', '27AAPFU0939');
    expect(
      await screen.findByText('A GSTIN has 15 characters, e.g. 23AAHCJ6800H1ZS.'),
    ).toBeInTheDocument();
    expect(saveBillingDetails).not.toHaveBeenCalled();
  });

  it('take the state from a GSTIN and lock it, upper-casing what is typed', async () => {
    render(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
      />,
    );
    const state = within(form()).getByLabelText('State');
    expect(state).toBeEnabled();
    type('GSTIN (optional)', '27aapfu0939f1zv');
    expect(within(form()).getByLabelText('GSTIN (optional)')).toHaveValue('27AAPFU0939F1ZV');
    expect(state).toHaveValue('27');
    expect(state).toBeDisabled();
    expect(
      screen.getByText('From the GSTIN: its first two digits are the state code.'),
    ).toBeInTheDocument();
    // An old code (28) is never offered on its own, but a GSTIN that carries it shows it.
    expect(within(state).queryByRole('option', { name: 'Andhra Pradesh (28)' })).toBeNull();
    type('GSTIN (optional)', '28AABCS1234K1ZE');
    expect(state).toHaveValue('28');
    expect(within(state).getByRole('option', { name: 'Andhra Pradesh (28)' })).toBeInTheDocument();
    // Unlocked again once the GSTIN is cleared.
    type('GSTIN (optional)', '');
    expect(state).toBeEnabled();
  });

  it('ask an SEZ unit or developer for its GSTIN', async () => {
    render(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
      />,
    );
    type('Legal name', 'Sample SEZ Kitchens Private Limited');
    fireEvent.click(screen.getByRole('checkbox', { name: 'An SEZ unit or developer' }));
    save();
    expect(
      await screen.findByText('An SEZ unit or developer has a GSTIN of its own. Enter it.'),
    ).toBeInTheDocument();
    expect(saveBillingDetails).not.toHaveBeenCalled();
  });

  it('save them tidied, then show them', async () => {
    const { rerender } = render(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
      />,
    );
    type('Legal name', '  Sample   Kitchen Private Limited ');
    type('GSTIN (optional)', '23aabcs1234k1zo');
    type('PIN code', '452 001');
    save();
    await waitFor(() => expect(saveBillingDetails).toHaveBeenCalledTimes(1));
    expect(saveBillingDetails).toHaveBeenCalledWith({
      legalName: 'Sample Kitchen Private Limited',
      tradeName: 'Sample Kitchen',
      gstin: '23AABCS1234K1ZO',
      addressLine1: '12 MG Road',
      addressLine2: '',
      city: 'Indore',
      stateCode: '23',
      pincode: '452001',
      isSez: false,
    });
    expect(toast.success).toHaveBeenCalledWith('Billing details saved');
    expect(platformSaveBillingDetails).not.toHaveBeenCalled();

    // The page refreshes with what was stored.
    rerender(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={{ ...SAVED, stateCode: '23', gstin: '23AABCS1234K1ZO', city: 'Indore' }}
        prefill={null}
      />,
    );
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Billing details' })).toBeNull());
    const facts = screen.getByLabelText('Billing details');
    expect(facts).toHaveTextContent('23AABCS1234K1ZO');
    expect(facts).toHaveTextContent('Madhya Pradesh (23)');
    // The owner's view leaves out the team's audit detail.
    expect(facts).not.toHaveTextContent('Last changed');
    // The Save button went with the form: the button that opens it again takes the focus.
    expect(screen.getByRole('button', { name: 'Edit billing details' })).toHaveFocus();
  });

  it('say plainly that an SEZ unit or developer was ticked', () => {
    render(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={{ ...SAVED, isSez: true }}
        prefill={null}
      />,
    );
    expect(screen.getByLabelText('Billing details')).toHaveTextContent('SEZSEZ unit or developer');
    expect(screen.getByLabelText('Billing details')).not.toHaveTextContent('IGST');
  });

  it('show the database’s refusal on the field it names, or above the button', async () => {
    vi.mocked(saveBillingDetails).mockResolvedValueOnce(
      actionError('That GSTIN isn’t valid. Check it against the GST registration certificate.', {
        gstin: 'That GSTIN isn’t valid. Check it against the GST registration certificate.',
      }),
    );
    render(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
      />,
    );
    type('Legal name', 'Sample Kitchen Private Limited');
    save();
    expect(
      await screen.findByText(
        'That GSTIN isn’t valid. Check it against the GST registration certificate.',
      ),
    ).toBeInTheDocument();
    expect(within(form()).getByLabelText('GSTIN (optional)')).toHaveAttribute(
      'aria-invalid',
      'true',
    );

    vi.mocked(saveBillingDetails).mockResolvedValueOnce(
      actionError('This restaurant’s account is closed. Reopen it first.'),
    );
    save();
    const refusal = await screen.findByText(
      'This restaurant’s account is closed. Reopen it first.',
    );
    expect(refusal).toHaveAttribute('role', 'alert');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('say a request lost on its way in words, above the button', async () => {
    vi.mocked(saveBillingDetails).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(
      <BillingDetailsCard
        audience="owner"
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
      />,
    );
    type('Legal name', 'Sample Kitchen Private Limited');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong. Try again.');
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('the team’s billing details', () => {
  it('show what is saved, and when it last changed', () => {
    render(
      <BillingDetailsCard
        audience="team"
        restaurantId={RESTAURANT}
        details={SAVED}
        prefill={null}
      />,
    );
    const facts = screen.getByLabelText('Billing details');
    expect(facts).toHaveTextContent('Sample Foods LLP');
    expect(facts).toHaveTextContent('27AAPFU0939F1ZV');
    expect(facts).toHaveTextContent('4 Linking Road, Mumbai 400050');
    expect(facts).toHaveTextContent('Maharashtra (27)');
    expect(facts).toHaveTextContent('Last changed');
    expect(screen.queryByRole('form', { name: 'Billing details' })).toBeNull();
  });

  it('are edited for the restaurant, and the edit can be left unsaved', async () => {
    render(
      <BillingDetailsCard
        audience="team"
        restaurantId={RESTAURANT}
        details={SAVED}
        prefill={null}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit billing details' }));
    expect(within(form()).getByLabelText('Legal name')).toHaveValue('Sample Foods LLP');
    // The form replaced the button pressed: its first field takes the focus.
    await waitFor(() => expect(within(form()).getByLabelText('Legal name')).toHaveFocus());
    expect(within(form()).getByLabelText('State')).toBeDisabled();
    // Saved details are no draft.
    expect(screen.queryByText(BILLING_DETAILS_NOT_SAVED.team)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: 'Billing details' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit billing details' })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Edit billing details' }));
    type('Address line 2 (optional)', 'Bandra West');
    save();
    await waitFor(() => expect(platformSaveBillingDetails).toHaveBeenCalledTimes(1));
    expect(platformSaveBillingDetails).toHaveBeenCalledWith(
      RESTAURANT,
      expect.objectContaining({ addressLine2: 'Bandra West', gstin: '27AAPFU0939F1ZV' }),
    );
    expect(saveBillingDetails).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Edit billing details' })).toHaveFocus(),
    );
  });

  it('start from the profile only when asked to add them', () => {
    render(
      <BillingDetailsCard
        audience="team"
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
      />,
    );
    expect(screen.getByText(/No billing details yet/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add billing details' }));
    expect(within(form()).getByLabelText('City')).toHaveValue('Indore');
    expect(screen.getByText(BILLING_DETAILS_NOT_SAVED.team)).toBeInTheDocument();
    expect(
      screen.getByText(
        'Tick only if the restaurant is registered as a unit or developer in a Special Economic Zone (SEZ): its invoices then charge IGST. It needs its GSTIN.',
      ),
    ).toBeInTheDocument();
  });

  it('say why they can’t be changed, with nothing to press', () => {
    render(
      <TeamBillingDetails
        restaurantId={RESTAURANT}
        details={SAVED}
        prefill={null}
        canRecord={false}
        closed={false}
      />,
    );
    expect(screen.getByText('Changing them needs permission to record money.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit billing details' })).toBeNull();
  });

  it('can still be added to a closed account, whose payments need them first', async () => {
    const { unmount } = render(
      <TeamBillingDetails
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
        canRecord
        closed
      />,
    );
    expect(screen.getByText(CLOSED_BILLING_DETAILS)).toBeInTheDocument();
    expect(screen.getByText(/No billing details yet/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add billing details' }));
    type('Legal name', 'Sample Kitchen Private Limited');
    save();
    await waitFor(() => expect(platformSaveBillingDetails).toHaveBeenCalledTimes(1));
    expect(platformSaveBillingDetails).toHaveBeenCalledWith(
      RESTAURANT,
      expect.objectContaining({ legalName: 'Sample Kitchen Private Limited', city: 'Indore' }),
    );
    unmount();

    // Without permission to record money, the closed note gives way to why nothing can be changed.
    render(
      <TeamBillingDetails
        restaurantId={RESTAURANT}
        details={null}
        prefill={PREFILL}
        canRecord={false}
        closed
      />,
    );
    expect(screen.queryByText(CLOSED_BILLING_DETAILS)).toBeNull();
    expect(screen.getByText('Changing them needs permission to record money.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add billing details' })).toBeNull();
  });
});
