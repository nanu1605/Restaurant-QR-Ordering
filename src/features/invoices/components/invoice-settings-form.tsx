'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useId } from 'react';
import { Controller, useForm, useWatch, type Path } from 'react-hook-form';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { formatDateTime } from '@/features/platform/platform';
import { actionError, applyActionResult } from '@/lib/action-result';
import { GENERIC_ERROR, refusalMessage } from '@/lib/db-errors';

import { updateInvoiceSettings } from '../actions';
import { gstState, gstStateLabel, SELECTABLE_GST_STATES } from '../gst-states';
import { gstinStateCode, upperCaseAsTyped } from '../gstin';
import type { SignatureImageInfo } from '../signature-image';
import {
  BANK_FIELDS,
  INVOICE_SIGNING_LABELS,
  INVOICE_SIGNING_MODES,
  invoiceSettingsFormValues,
  invoiceSettingsSchema,
  REMOTE_SIGNER_CONFIGURED,
  signingModesOffered,
  type InvoiceSettings,
  type InvoiceSettingsInput,
  type InvoiceSigningMode,
} from '../supplier';
import { SignatureImageField } from './signature-image-field';

/**
 * The Invoices section of Platform settings (docs/DECISIONS.md SA-106, SA-108, SA-113, SA-118):
 * MenuMesh as the supplier, as every tax invoice and credit note prints it, the company's bank
 * account, as every tax invoice prints it, the SAC of each charge, how the documents are signed,
 * and the director's signature image they can be signed with. Saved through
 * platform_update_settings (settings.manage), which applies the same rules and audits what
 * changed; documents already issued keep their own copy. The image is uploaded on its own, stored
 * at once. When GST invoices began is shown, not edited: only the release sets it.
 */

const SELECT_CLASS =
  'h-11 w-full rounded-lg border border-input bg-surface px-2.5 text-base text-ink outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-70 aria-invalid:border-destructive md:h-9 md:text-sm';

/** What each signing mode means, under the choice. */
export const SIGNING_HINTS: Record<InvoiceSigningMode, string> = {
  pc_batch:
    'The director signs each day’s documents on the PC with the DSC on its USB token (Money, To sign). Each is emailed once its signed PDF is uploaded.',
  image:
    'Each document’s PDF is drawn with the director’s signature image (below) in its signature box and is final at once: it is emailed as soon as it is drawn, with nothing to sign.',
  remote:
    'No signing service is set up yet: documents would wait unsigned, and their emails wouldn’t go.',
  none: 'Each document’s unsigned PDF is the copy its restaurant receives. For local testing only.',
};

type TextName = Exclude<Path<InvoiceSettingsInput>, 'supplierStateCode' | 'signing'>;

export function InvoiceSettingsSection({
  settings,
  taxInvoicesFrom,
  signatureImage,
}: {
  settings: InvoiceSettings;
  /** When GST invoices began (platform_settings.tax_invoices_from). */
  taxInvoicesFrom: string;
  /** The director's signature image documents are drawn with now, or null while none is. */
  signatureImage: SignatureImageInfo | null;
}) {
  const ids = useId();
  const {
    register,
    control,
    handleSubmit,
    setError,
    setValue,
    reset,
    formState: { errors, isSubmitting, isDirty, dirtyFields },
  } = useForm<InvoiceSettingsInput>({
    resolver: zodResolver(invoiceSettingsSchema),
    values: invoiceSettingsFormValues(settings),
    resetOptions: { keepDirtyValues: true },
  });

  // A valid GSTIN names the state: it is set from it and can't be chosen apart from it.
  const gstinState = gstinStateCode(useWatch({ control, name: 'supplierGstin' }) ?? '');
  const stateCode = useWatch({ control, name: 'supplierStateCode' });
  const signing = useWatch({ control, name: 'signing' });
  const states = [...SELECTABLE_GST_STATES];
  for (const code of [gstinState, stateCode]) {
    const state = code ? gstState(code) : undefined;
    if (state && !states.includes(state)) states.push(state);
  }
  // Unsigned only where this database allows it (or is set already); the signature image is listed
  // but can't be chosen until one is uploaded, nor a signing service until one is set up.
  const offered = signingModesOffered(settings.unsignedAllowed, signatureImage !== null);
  const modes = INVOICE_SIGNING_MODES.filter(
    (mode) => mode !== 'none' || settings.unsignedAllowed || settings.signing === 'none',
  );

  const gstinField = register('supplierGstin', {
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      const fromGstin = gstinStateCode(event.target.value);
      if (fromGstin) {
        setValue('supplierStateCode', fromGstin, { shouldDirty: true, shouldValidate: true });
      }
    },
  });

  const onSubmit = handleSubmit(async (values) => {
    // The signature image first, as the database would say.
    if (values.signing === 'image' && !signatureImage) {
      setError('signing', { message: refusalMessage('SIGNATURE_IMAGE_MISSING') });
      return;
    }
    // A request that fails on its way is said above the button, as a refusal is.
    const bankEdited = BANK_FIELDS.some((name) => dirtyFields[name]);
    const result = await updateInvoiceSettings(values, bankEdited).catch(() =>
      actionError(GENERIC_ERROR),
    );
    if (!applyActionResult(result, setError)) return;
    // What was saved, as saved: reset() would otherwise keep the edited fields as typed
    // (resetOptions keeps dirty values for a refresh that comes while editing).
    reset(values, { keepDirtyValues: false });
    toast.success('Invoice settings saved');
  });

  const describedBy = (id: string, hint: boolean, error: unknown) =>
    [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined;

  const text = (
    name: TextName,
    label: string,
    options: {
      hint?: string;
      inputMode?: 'numeric' | 'email' | 'tel' | 'url';
      className?: string;
      maxLength?: number;
    } = {},
  ) => {
    const id = `${ids}-${name}`;
    const error = errors[name];
    return (
      <Field data-invalid={error ? true : undefined}>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <Input
          id={id}
          className={options.className ? `h-11 md:h-9 ${options.className}` : 'h-11 md:h-9'}
          inputMode={options.inputMode}
          maxLength={options.maxLength}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(id, Boolean(options.hint), error)}
          {...register(name)}
        />
        {options.hint && <FieldDescription id={`${id}-hint`}>{options.hint}</FieldDescription>}
        <FieldError id={`${id}-error`} errors={[error]} />
      </Field>
    );
  };

  const group = (title: string, children: React.ReactNode) => (
    <fieldset className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4">
      <legend className="px-1 text-base font-semibold text-ink">{title}</legend>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{children}</div>
    </fieldset>
  );

  const gstinId = `${ids}-supplierGstin`;
  const stateId = `${ids}-supplierStateCode`;
  const signingId = `${ids}-signing`;

  return (
    <section aria-labelledby={`${ids}-heading`} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={`${ids}-heading`} className="text-lg font-semibold text-ink">
          Invoices
        </h2>
        <p className="text-sm text-ink-muted">
          MenuMesh as its GST tax invoices and credit notes print it, the bank account on invoices,
          the SAC of each charge, and how they are signed. Changes apply to documents issued after
          saving; issued ones keep theirs.
        </p>
        <p className="text-sm text-ink">
          GST invoices began on {formatDateTime(taxInvoicesFrom)}. Money received before then was
          invoiced by hand (the MMH series). The release sets this; it can’t be changed here.
        </p>
      </div>
      <form
        onSubmit={onSubmit}
        noValidate
        aria-label="Invoice settings"
        className="flex flex-col gap-4"
      >
        {group(
          'Supplier on invoices',
          <>
            {text('supplierLegalName', 'Legal name', {
              hint: 'As on the certificate of incorporation and the GST registration.',
            })}
            {text('supplierTradeName', 'Trade name')}
            {text('supplierCin', 'CIN', {
              hint: 'Printed in the billhead, as the Companies Act asks.',
              className: 'font-mono uppercase',
              maxLength: 25,
            })}
            {text('supplierAddressLine1', 'Registered office, line 1')}
            {text('supplierAddressLine2', 'Registered office, line 2 (optional)')}
            {text('supplierCity', 'City')}
            <Field data-invalid={errors.supplierGstin ? true : undefined}>
              <FieldLabel htmlFor={gstinId}>GSTIN</FieldLabel>
              <Input
                id={gstinId}
                className="h-11 font-mono uppercase md:h-9"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                maxLength={20}
                aria-invalid={errors.supplierGstin ? true : undefined}
                aria-describedby={describedBy(gstinId, true, errors.supplierGstin)}
                {...gstinField}
                onChange={(event) => {
                  upperCaseAsTyped(event.target);
                  return gstinField.onChange(event);
                }}
              />
              <FieldDescription id={`${gstinId}-hint`}>
                Its first two digits set the state, which decides CGST and SGST or IGST.
              </FieldDescription>
              <FieldError id={`${gstinId}-error`} errors={[errors.supplierGstin]} />
            </Field>
            <Field data-invalid={errors.supplierStateCode ? true : undefined}>
              <FieldLabel htmlFor={stateId}>State</FieldLabel>
              {/* Controlled: the state a GSTIN sets is chosen with it. */}
              <Controller
                control={control}
                name="supplierStateCode"
                render={({ field }) => (
                  <select
                    id={stateId}
                    ref={field.ref}
                    name={field.name}
                    value={field.value}
                    onChange={(event) => field.onChange(event.target.value)}
                    onBlur={field.onBlur}
                    className={SELECT_CLASS}
                    disabled={gstinState !== null}
                    aria-invalid={errors.supplierStateCode ? true : undefined}
                    aria-describedby={describedBy(
                      stateId,
                      gstinState !== null,
                      errors.supplierStateCode,
                    )}
                  >
                    <option value="" disabled>
                      Choose the state
                    </option>
                    {states.map((state) => (
                      <option key={state.code} value={state.code}>
                        {gstStateLabel(state.code)}
                      </option>
                    ))}
                  </select>
                )}
              />
              {gstinState && (
                <FieldDescription id={`${stateId}-hint`}>
                  From the GSTIN: its first two digits are the state code.
                </FieldDescription>
              )}
              <FieldError id={`${stateId}-error`} errors={[errors.supplierStateCode]} />
            </Field>
            {text('supplierPincode', 'PIN code', { inputMode: 'numeric', maxLength: 7 })}
            {text('supplierPhone', 'Phone', { inputMode: 'tel' })}
            {text('supplierEmail', 'Email', {
              inputMode: 'email',
              hint: 'Restaurants raise questions and disputes about an invoice here.',
            })}
            {text('supplierWebsite', 'Website', {
              inputMode: 'url',
              hint: 'Printed as the host name, e.g. menumesh.in.',
            })}
          </>,
        )}
        {group(
          'Bank details',
          <>
            <FieldDescription className="sm:col-span-2 lg:col-span-3">
              The company’s account, printed on each tax invoice so a restaurant can pay by bank
              transfer. Not printed on credit notes. Empty all five to print none.
            </FieldDescription>
            {text('bankAccountName', 'Account name', { hint: 'As the bank has it.' })}
            {text('bankName', 'Bank')}
            {text('bankBranch', 'Branch (optional)')}
            {text('bankAccountNumber', 'Account number', {
              inputMode: 'numeric',
              className: 'font-mono',
              maxLength: 24,
              hint: 'Check every digit: restaurants pay into this account.',
            })}
            {text('bankIfsc', 'IFSC', {
              className: 'font-mono uppercase',
              maxLength: 14,
              hint: 'Eleven characters, as on the cheque book.',
            })}
          </>,
        )}
        {group(
          'Services (SAC)',
          <>
            {text('sacSubscription', 'SAC for subscriptions', {
              inputMode: 'numeric',
              maxLength: 6,
              hint: 'Six digits from chapter 99; 998313 is IT consulting and support.',
            })}
            {text('sacSetupFee', 'SAC for the setup fee', {
              inputMode: 'numeric',
              maxLength: 6,
              hint: 'Check a change with the CA first. GST stays at 18% either way.',
            })}
          </>,
        )}
        {group(
          'Signing',
          <>
            <Field data-invalid={errors.signing ? true : undefined} className="sm:col-span-2">
              <FieldLabel htmlFor={signingId}>How documents are signed</FieldLabel>
              <select
                id={signingId}
                className={SELECT_CLASS}
                aria-invalid={errors.signing ? true : undefined}
                aria-describedby={describedBy(signingId, true, errors.signing)}
                {...register('signing')}
              >
                {modes.map((mode) => (
                  <option key={mode} value={mode} disabled={!offered.includes(mode)}>
                    {INVOICE_SIGNING_LABELS[mode]}
                    {mode === 'image' && !signatureImage ? ' (upload the image first)' : ''}
                    {mode === 'remote' && !REMOTE_SIGNER_CONFIGURED ? ' (none is set up yet)' : ''}
                  </option>
                ))}
              </select>
              <FieldDescription id={`${signingId}-hint`}>
                {SIGNING_HINTS[signing ?? settings.signing]}
              </FieldDescription>
              <FieldError id={`${signingId}-error`} errors={[errors.signing]} />
            </Field>
            <SignatureImageField image={signatureImage} />
          </>,
        )}
        {errors.root?.message && (
          <p role="alert" className="text-sm font-medium text-destructive">
            {errors.root.message}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            size="touch"
            disabled={isSubmitting || !isDirty}
            aria-describedby={isDirty ? undefined : `${ids}-unchanged`}
          >
            {isSubmitting ? 'Saving…' : 'Save invoice settings'}
          </Button>
          {/* Why the button waits: nothing has changed yet. */}
          {!isDirty && (
            <span id={`${ids}-unchanged`} className="text-sm text-ink-muted">
              No changes to save.
            </span>
          )}
        </div>
      </form>
    </section>
  );
}
