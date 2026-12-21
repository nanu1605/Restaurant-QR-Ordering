// @vitest-environment jsdom
import { readFileSync } from 'node:fs';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { updateInvoiceSettings, uploadInvoiceSignature } from '@/features/invoices/actions';
import {
  InvoiceSettingsSection,
  SIGNING_HINTS,
} from '@/features/invoices/components/invoice-settings-form';
import { SIGNATURE_UPLOAD_LOST } from '@/features/invoices/components/signature-image-field';
import {
  NO_SIGNATURE_IMAGE_FILE,
  SIGNATURE_IMAGE_HINT,
  SIGNATURE_IMAGE_MAX_BYTES,
  type SignatureImageInfo,
} from '@/features/invoices/signature-image';
import { parseInvoiceSettings, type InvoiceSettings } from '@/features/invoices/supplier';
import { formatDateTime } from '@/features/platform/platform';
import { actionError, actionOk } from '@/lib/action-result';
import { refusalMessage } from '@/lib/db-errors';

// The Invoices section of Platform settings (docs/DECISIONS.md SA-106, SA-108, SA-113, SA-118):
// MenuMesh as the supplier its GST invoices print, the company's bank account, the SACs and the
// signing mode, saved through the existing audited settings function; the director's signature
// image, uploaded on its own; when GST invoices began, shown and never edited.

vi.mock('@/features/invoices/actions', () => ({
  updateInvoiceSettings: vi.fn(),
  uploadInvoiceSignature: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// The supplier as the migration seeds it (tests/unit/invoice-settings.test.ts holds it to the
// legal pages).
const MIGRATION = readFileSync('supabase/migrations/20261205100100_supplier_settings.sql', 'utf8');
const seeded = Object.fromEntries(
  [...MIGRATION.matchAll(/^\s*(?:set\s+)?(supplier_[a-z0-9_]+) = '([^']*)'/gm)].map((m) => [
    m[1],
    m[2],
  ]),
) as Record<string, string>;

function settings(row: Partial<Record<string, unknown>> = {}): InvoiceSettings {
  return parseInvoiceSettings({
    ...seeded,
    supplier_bank_account_name: null,
    supplier_bank_name: null,
    supplier_bank_branch: null,
    supplier_bank_account_number: null,
    supplier_bank_ifsc: null,
    invoice_sac_subscription: '998313',
    invoice_sac_setup_fee: '998313',
    invoice_signing: 'pc_batch',
    invoice_signing_none_allowed: false,
    ...row,
  });
}

const BEGAN = '2026-12-17T05:00:00.000Z';

const section = () => screen.getByRole('region', { name: 'Invoices' });
const form = () => screen.getByRole('form', { name: 'Invoice settings' });
const field = (label: string | RegExp) => within(form()).getByLabelText(label);
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save invoice settings' }));

/** A signature image as the database describes the current one. */
const IMAGE: SignatureImageInfo = {
  id: '9b1f3c2d-4e5a-4b6c-8d7e-0f1a2b3c4d5e',
  sha256: 'a'.repeat(64),
  byteSize: 12_800,
  width: 600,
  height: 200,
  uploadedAt: '2026-12-10T05:30:00.000Z',
};

const png = (size = 2048) => new File([new Uint8Array(size)], 'signature.png');

beforeEach(() => {
  vi.mocked(updateInvoiceSettings).mockReset().mockResolvedValue(actionOk());
  vi.mocked(uploadInvoiceSignature).mockReset();
  vi.mocked(toast.success).mockClear();
});

describe('the Invoices section', () => {
  it('shows the supplier as saved, when GST invoices began, and how documents are signed', () => {
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    expect(within(section()).getByRole('heading', { name: 'Invoices' })).toBeInTheDocument();
    expect(
      within(section()).getByText(
        `GST invoices began on ${formatDateTime(BEGAN)}. Money received before then was invoiced by hand (the MMH series). The release sets this; it can’t be changed here.`,
      ),
    ).toBeInTheDocument();
    // Never a field of its own.
    expect(within(form()).queryByLabelText(/began/i)).toBeNull();

    expect(field('Legal name')).toHaveValue(seeded.supplier_legal_name);
    expect(field('Registered office, line 2 (optional)')).toHaveValue(
      seeded.supplier_address_line2,
    );
    expect(field('GSTIN')).toHaveValue(seeded.supplier_gstin);
    expect(field('CIN')).toHaveValue(seeded.supplier_cin);
    expect(field('Email')).toHaveValue('support@menumesh.in');
    expect(field('SAC for subscriptions')).toHaveValue('998313');
    expect(field('SAC for the setup fee')).toHaveValue('998313');

    // The GSTIN names the state, which can't be chosen apart from it.
    const state = field('State');
    expect(state).toHaveValue(seeded.supplier_state_code);
    expect(state).toBeDisabled();
    expect(state).toHaveAccessibleDescription(
      'From the GSTIN: its first two digits are the state code.',
    );

    // Nothing to save until something changes, and it says so.
    expect(screen.getByRole('button', { name: 'Save invoice settings' })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Save invoice settings' }),
    ).toHaveAccessibleDescription('No changes to save.');
    fireEvent.change(field('Website'), { target: { value: 'menumesh.co' } });
    expect(screen.getByRole('button', { name: 'Save invoice settings' })).toBeEnabled();
    expect(screen.queryByText('No changes to save.')).toBeNull();
  });

  it('offers PC batches, lists the signature image and a signing service it can’t choose yet, and unsigned only where allowed', () => {
    const { unmount } = render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    const signing = field('How documents are signed');
    expect(signing).toHaveValue('pc_batch');
    expect(signing).toHaveAccessibleDescription(SIGNING_HINTS.pc_batch);
    const options = within(signing).getAllByRole('option') as HTMLOptionElement[];
    expect(options.map((option) => [option.value, option.textContent, option.disabled])).toEqual([
      ['pc_batch', 'Signed in daily batches on the PC, with the director’s DSC', false],
      [
        'image',
        'Signed with the director’s signature image (no DSC) (upload the image first)',
        true,
      ],
      ['remote', 'Signed by a signing service (none is set up yet)', true],
    ]);
    unmount();

    render(
      <InvoiceSettingsSection
        settings={settings({ invoice_signing_none_allowed: true })}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    const local = field('How documents are signed');
    const none = within(local).getByRole('option', { name: 'Not signed (local testing only)' });
    expect(none).not.toBeDisabled();
    fireEvent.change(local, { target: { value: 'none' } });
    expect(local).toHaveAccessibleDescription(SIGNING_HINTS.none);
  });

  it('checks what an invoice prints before saving, in words, and sends nothing', async () => {
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    type('Legal name', ' ');
    type('SAC for the setup fee', '12345');
    type('City', 'इंदौर');
    save();
    expect(await screen.findByText('Enter the company’s legal name.')).toBeInTheDocument();
    expect(
      screen.getByText('A SAC has 6 digits and starts with 99, e.g. 998313.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Use English letters, digits and common punctuation only.'),
    ).toBeInTheDocument();
    expect(field('SAC for the setup fee')).toHaveAttribute('aria-invalid', 'true');
    expect(updateInvoiceSettings).not.toHaveBeenCalled();
  });

  it('sets the state from a GSTIN typed in any case', async () => {
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    type('GSTIN', '27aapfu0939f1zv');
    expect(field('GSTIN')).toHaveValue('27AAPFU0939F1ZV');
    expect(field('State')).toHaveValue('27');
    expect(field('State')).toBeDisabled();
    save();
    await waitFor(() => expect(updateInvoiceSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(updateInvoiceSettings).mock.calls[0]![0]).toMatchObject({
      supplierGstin: '27AAPFU0939F1ZV',
      supplierStateCode: '27',
    });
  });

  it('saves every field, tidied as the invoice prints it, and says so', async () => {
    const { rerender } = render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    type('SAC for the setup fee', ' 998314 ');
    type('Website', 'https://MenuMesh.in/');
    save();
    await waitFor(() => expect(updateInvoiceSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(updateInvoiceSettings).mock.calls[0]![0]).toEqual({
      supplierLegalName: seeded.supplier_legal_name,
      supplierTradeName: seeded.supplier_trade_name,
      supplierAddressLine1: seeded.supplier_address_line1,
      supplierAddressLine2: seeded.supplier_address_line2,
      supplierCity: seeded.supplier_city,
      supplierPincode: seeded.supplier_pincode,
      supplierStateCode: seeded.supplier_state_code,
      supplierGstin: seeded.supplier_gstin,
      supplierCin: seeded.supplier_cin,
      supplierPhone: seeded.supplier_phone,
      supplierEmail: 'support@menumesh.in',
      supplierWebsite: 'menumesh.in',
      bankAccountName: '',
      bankName: '',
      bankBranch: '',
      bankAccountNumber: '',
      bankIfsc: '',
      sacSubscription: '998313',
      sacSetupFee: '998314',
      signing: 'pc_batch',
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Invoice settings saved'));
    // What was saved, as saved, with nothing left to save.
    await waitFor(() => expect(field('Website')).toHaveValue('menumesh.in'));
    expect(field('SAC for the setup fee')).toHaveValue('998314');
    expect(screen.getByRole('button', { name: 'Save invoice settings' })).toBeDisabled();
    // The action refreshes the page: the form shows the settings as the database keeps them.
    rerender(
      <InvoiceSettingsSection
        settings={settings({ supplier_website: 'menumesh.in', invoice_sac_setup_fee: '998314' })}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    await waitFor(() => expect(field('Website')).toHaveValue('menumesh.in'));
    expect(field('SAC for the setup fee')).toHaveValue('998314');
    expect(screen.getByRole('button', { name: 'Save invoice settings' })).toBeDisabled();
  });

  it('shows a refusal on the field the database names, else above the button', async () => {
    vi.mocked(updateInvoiceSettings).mockResolvedValueOnce(
      actionError('No signing service is set up yet. Keep the daily PC batches.', {
        signing: 'No signing service is set up yet. Keep the daily PC batches.',
      }),
    );
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    type('SAC for subscriptions', '998314');
    save();
    expect(
      await screen.findByText('No signing service is set up yet. Keep the daily PC batches.'),
    ).toBeInTheDocument();
    expect(field('How documents are signed')).toHaveAttribute('aria-invalid', 'true');

    vi.mocked(updateInvoiceSettings).mockResolvedValueOnce(
      actionError('Something went wrong. Try again.'),
    );
    save();
    expect(await screen.findByText('Something went wrong. Try again.')).toHaveAttribute(
      'role',
      'alert',
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('won’t keep a signing service that isn’t set up, and says so', async () => {
    render(
      <InvoiceSettingsSection
        settings={settings({ invoice_signing: 'remote' })}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    expect(field('How documents are signed')).toHaveValue('remote');
    expect(field('How documents are signed')).toHaveAccessibleDescription(SIGNING_HINTS.remote);
    type('SAC for subscriptions', '998314');
    save();
    expect(
      await screen.findByText('No signing service is set up yet. Keep the daily PC batches.'),
    ).toBeInTheDocument();
    expect(updateInvoiceSettings).not.toHaveBeenCalled();
  });
});

describe('the company’s bank details', () => {
  const section = (row: Partial<Record<string, unknown>> = {}) => (
    <InvoiceSettingsSection
      settings={settings(row)}
      taxInvoicesFrom={BEGAN}
      signatureImage={null}
    />
  );
  const bank = () => within(form()).getByRole('group', { name: 'Bank details' });

  it('are empty until saved, and are saved whole, tidied as the invoice prints them', async () => {
    render(section());
    for (const label of ['Account name', 'Bank', 'Branch (optional)', 'Account number', 'IFSC']) {
      expect(within(bank()).getByLabelText(label)).toHaveValue('');
    }
    type('Account name', 'JAINAV INFOTECH PRIVATE LIMITED');
    type('Bank', ' Sample  Bank ');
    type('Account number', '0001 2345 6789');
    type('IFSC', 'samp0000001');
    save();
    await waitFor(() => expect(updateInvoiceSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(updateInvoiceSettings).mock.calls[0]![0]).toMatchObject({
      bankAccountName: 'JAINAV INFOTECH PRIVATE LIMITED',
      bankName: 'Sample Bank',
      bankBranch: '',
      bankAccountNumber: '000123456789',
      bankIfsc: 'SAMP0000001',
    });
    // Edited here, so they are sent.
    expect(vi.mocked(updateInvoiceSettings).mock.calls[0]![1]).toBe(true);
    await waitFor(() => expect(field('Account number')).toHaveValue('000123456789'));
  });

  it('are left as saved when something else is, whatever this page still shows', async () => {
    // Opened before the account was saved elsewhere: here it is still empty.
    render(section());
    type('SAC for the setup fee', '998314');
    save();
    await waitFor(() => expect(updateInvoiceSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(updateInvoiceSettings).mock.calls[0]![1]).toBe(false);
  });

  it('show the account as saved, and can be emptied together but not in part', async () => {
    render(
      section({
        supplier_bank_account_name: 'JAINAV INFOTECH PRIVATE LIMITED',
        supplier_bank_name: 'Sample Bank',
        supplier_bank_account_number: '000123456789',
        supplier_bank_ifsc: 'SAMP0000001',
      }),
    );
    expect(field('Account number')).toHaveValue('000123456789');
    expect(field('IFSC')).toHaveValue('SAMP0000001');
    type('Account number', '');
    save();
    expect(
      await screen.findByText('Enter the account number, or empty all the bank details.'),
    ).toBeInTheDocument();
    expect(field('Account number')).toHaveAttribute('aria-invalid', 'true');
    expect(updateInvoiceSettings).not.toHaveBeenCalled();

    type('Account name', '');
    type('Bank', '');
    type('IFSC', '');
    save();
    await waitFor(() => expect(updateInvoiceSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(updateInvoiceSettings).mock.calls[0]![0]).toMatchObject({
      bankAccountName: '',
      bankName: '',
      bankAccountNumber: '',
      bankIfsc: '',
    });
    expect(vi.mocked(updateInvoiceSettings).mock.calls[0]![1]).toBe(true);
  });
});

describe('signing with the director’s signature image', () => {
  it('can be chosen once an image is uploaded, says what it means, and saves', async () => {
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={IMAGE}
      />,
    );
    const signing = field('How documents are signed');
    const image = within(signing).getByRole('option', {
      name: 'Signed with the director’s signature image (no DSC)',
    });
    expect(image).not.toBeDisabled();
    fireEvent.change(signing, { target: { value: 'image' } });
    expect(signing).toHaveAccessibleDescription(SIGNING_HINTS.image);
    save();
    await waitFor(() => expect(updateInvoiceSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(updateInvoiceSettings).mock.calls[0]![0]).toMatchObject({ signing: 'image' });
  });

  it('is refused without an image, in the database’s words, and nothing is sent', async () => {
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    // Listed but not choosable; chosen all the same, saving says why not.
    fireEvent.change(field('How documents are signed'), { target: { value: 'image' } });
    save();
    expect(await screen.findByText(refusalMessage('SIGNATURE_IMAGE_MISSING'))).toBeInTheDocument();
    expect(field('How documents are signed')).toHaveAttribute('aria-invalid', 'true');
    expect(updateInvoiceSettings).not.toHaveBeenCalled();
    expect(refusalMessage('SIGNATURE_IMAGE_MISSING')).toBe(
      'Upload the director’s signature image first: documents signed with it are drawn with it.',
    );
  });

  it('shows the database’s refusal on the signing choice too', async () => {
    vi.mocked(updateInvoiceSettings).mockResolvedValueOnce(
      actionError(refusalMessage('SIGNATURE_IMAGE_MISSING'), {
        signing: refusalMessage('SIGNATURE_IMAGE_MISSING'),
      }),
    );
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={IMAGE}
      />,
    );
    fireEvent.change(field('How documents are signed'), { target: { value: 'image' } });
    save();
    expect(await screen.findByText(refusalMessage('SIGNATURE_IMAGE_MISSING'))).toBeInTheDocument();
    expect(field('How documents are signed')).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('the signature image field', () => {
  const file = () => within(section()).getByLabelText('Signature image') as HTMLInputElement;
  const choose = (chosen: File) => fireEvent.change(file(), { target: { files: [chosen] } });

  it('says none is uploaded, what to upload, and uploads it on its own button', () => {
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    expect(within(section()).getByText('None uploaded')).toBeInTheDocument();
    expect(within(section()).queryByRole('img')).toBeNull();
    expect(file()).toHaveAttribute('type', 'file');
    expect(file()).toHaveAttribute('accept', '.png,image/png');
    expect(file()).toHaveAccessibleDescription(`None uploaded ${SIGNATURE_IMAGE_HINT}`);
    const upload = within(section()).getByRole('button', { name: 'Upload image' });
    // Its own button: never the settings' Save.
    expect(upload).toHaveAttribute('type', 'button');
  });

  it('shows the current image as the route serves it, with its size, and offers to replace it', () => {
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={IMAGE}
      />,
    );
    const preview = within(section()).getByRole('img', {
      name: 'The director’s signature image, as uploaded',
    });
    expect(preview).toHaveAttribute('src', `/super/settings/invoice-signature?v=${IMAGE.id}`);
    expect(
      within(section()).getByText(
        `600 × 200 pixels, 13 KB, uploaded ${formatDateTime(IMAGE.uploadedAt)}`,
      ),
    ).toBeInTheDocument();
    expect(within(section()).getByRole('button', { name: 'Replace image' })).toBeInTheDocument();
  });

  it('sends the chosen file, says it is stored, and empties the input', async () => {
    vi.mocked(uploadInvoiceSignature).mockResolvedValueOnce(actionOk({ ...IMAGE, stored: true }));
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={null}
      />,
    );
    const chosen = png();
    choose(chosen);
    fireEvent.click(within(section()).getByRole('button', { name: 'Upload image' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Signature image uploaded'));
    const sent = vi.mocked(uploadInvoiceSignature).mock.calls[0]![0];
    expect(sent.get('file')).toBe(chosen);
    // Only the image went: the settings form wasn't saved.
    expect(updateInvoiceSettings).not.toHaveBeenCalled();
  });

  it('says why an image was refused, and what the browser can see without sending it', async () => {
    render(
      <InvoiceSettingsSection
        settings={settings()}
        taxInvoicesFrom={BEGAN}
        signatureImage={IMAGE}
      />,
    );
    const replace = within(section()).getByRole('button', { name: 'Replace image' });

    fireEvent.click(replace);
    expect(await within(section()).findByText(NO_SIGNATURE_IMAGE_FILE)).toBeInTheDocument();
    choose(png(SIGNATURE_IMAGE_MAX_BYTES + 1));
    fireEvent.click(replace);
    expect(
      await within(section()).findByText(refusalMessage('SIGNATURE_IMAGE_INVALID', 'too_large')),
    ).toBeInTheDocument();
    expect(file()).toHaveAttribute('aria-invalid', 'true');
    expect(uploadInvoiceSignature).not.toHaveBeenCalled();

    vi.mocked(uploadInvoiceSignature).mockResolvedValueOnce(
      actionError(refusalMessage('SIGNATURE_IMAGE_INVALID', 'not_png')),
    );
    choose(png());
    fireEvent.click(replace);
    expect(
      await within(section()).findByText(refusalMessage('SIGNATURE_IMAGE_INVALID', 'not_png')),
    ).toBeInTheDocument();

    vi.mocked(uploadInvoiceSignature).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(replace);
    expect(await within(section()).findByText(SIGNATURE_UPLOAD_LOST)).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });
});
