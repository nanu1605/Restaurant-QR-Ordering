'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Pencil } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { formatDateTime } from '@/features/platform/platform';
import { actionError, applyActionResult } from '@/lib/action-result';
import { GENERIC_ERROR } from '@/lib/db-errors';

import { platformSaveBillingDetails, saveBillingDetails } from '../actions';
import {
  billingDetailsFormValues,
  billingDetailsSchema,
  type BillingDetails,
  type BillingDetailsInput,
} from '../billing-details';
import { gstState, gstStateLabel, SELECTABLE_GST_STATES } from '../gst-states';
import { gstinStateCode, upperCaseAsTyped } from '../gstin';

/**
 * A restaurant's billing details (docs/DECISIONS.md SA-105): what its GST invoices are made out to,
 * shown with a way to edit them. The owner keeps them on the Subscription page, where they are
 * needed before checkout; the team keeps them on the restaurant's Billing tab (money.record). The
 * form starts from the restaurant's profile while nothing is saved, sets the state from a GSTIN and
 * locks it, and says what is wrong with a GSTIN in words. Saved details print on invoices issued
 * from then on; an issued invoice keeps its own copy.
 */

export const BILLING_DETAILS_HELP = {
  owner: 'Printed on your GST invoices. Add your GSTIN to claim input tax credit.',
  team: 'Printed on the restaurant’s GST invoices. With a GSTIN it can claim input tax credit.',
} as const;

export const BILLING_DETAILS_FUTURE_ONLY = {
  owner:
    'Changes apply to invoices issued after you save. Invoices already issued keep the details they were issued with.',
  team: 'Changes apply to invoices issued after saving; issued ones keep theirs. To correct an issued invoice, use Correct and reissue on its payment.',
} as const;

/** Above a form drafted from the profile: nothing is saved until it is. */
export const BILLING_DETAILS_NOT_SAVED = {
  owner:
    'Not saved yet: check these details, taken from your restaurant’s profile, and save them. They are for MenuMesh’s invoices to you.',
  team: 'Not saved yet: these come from the restaurant’s profile. Check them with the owner, then save.',
} as const;

const LEGAL_NAME_HINT = {
  owner: 'As on your GST registration, or on your PAN card if you aren’t registered.',
  team: 'As on its GST registration, or on its PAN card if it isn’t registered.',
} as const;

const SEZ_HINT = {
  owner:
    'Tick only if your business is registered as a unit or developer in a Special Economic Zone (SEZ). It needs its GSTIN.',
  team: 'Tick only if the restaurant is registered as a unit or developer in a Special Economic Zone (SEZ): its invoices then charge IGST. It needs its GSTIN.',
} as const;

const SEZ_FACT = {
  owner: 'SEZ unit or developer',
  team: 'SEZ unit or developer: invoices charge IGST',
} as const;

const SELECT_CLASS =
  'h-11 w-full rounded-lg border border-input bg-surface px-2.5 text-base text-ink outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-70 aria-invalid:border-destructive md:h-9 md:text-sm';
const INPUT_CLASS = 'h-11 md:h-9';

type BillingDetailsCardProps = {
  /** The owner on the Subscription page, or the team for the restaurant (money.record). */
  audience: 'owner' | 'team';
  restaurantId: string;
  details: BillingDetails | null;
  /** A first draft from the restaurant's profile, for a form with nothing saved yet. */
  prefill: BillingDetailsInput | null;
  /** Why they can't be changed here (no permission to record money); null when they can. */
  locked?: string | null;
};

export function BillingDetailsCard({
  audience,
  restaurantId,
  details,
  prefill,
  locked = null,
}: BillingDetailsCardProps) {
  // The owner adds them straight away: checkout waits for them. The team opens the form.
  const [editing, setEditing] = useState(audience === 'owner' && details === null && !locked);
  // Opened with its button: the form's first field takes the focus (not the owner's first form,
  // there from the start, which leaves the page's focus alone).
  const [opened, setOpened] = useState(false);
  const initial = details ? billingDetailsFormValues(details) : prefill;

  // Save and Cancel leave with the form: the button that opens it takes the focus back.
  const editButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (editing || !returnFocus.current) return;
    returnFocus.current = false;
    editButton.current?.focus();
  }, [editing]);

  if (editing && initial) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-ink-muted">{BILLING_DETAILS_HELP[audience]}</p>
        {details === null && (
          <p className="text-sm text-ink">{BILLING_DETAILS_NOT_SAVED[audience]}</p>
        )}
        <BillingDetailsForm
          audience={audience}
          restaurantId={restaurantId}
          initial={initial}
          canCancel={audience === 'team' || details !== null}
          focusFirst={opened}
          onDone={() => {
            returnFocus.current = true;
            setEditing(false);
          }}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-ink-muted">{BILLING_DETAILS_HELP[audience]}</p>
      {details ? (
        <BillingDetailsFacts details={details} audience={audience} />
      ) : (
        <p className="text-sm text-ink">
          {audience === 'owner'
            ? 'No billing details yet.'
            : 'No billing details yet. Payments recorded by hand and payment links need them first.'}
        </p>
      )}
      {locked ? (
        <p className="text-sm text-ink-muted">{locked}</p>
      ) : (
        initial && (
          <div>
            <Button
              ref={editButton}
              variant="outline"
              size="touch"
              onClick={() => {
                setOpened(true);
                setEditing(true);
              }}
            >
              <Pencil aria-hidden />
              {details ? 'Edit billing details' : 'Add billing details'}
            </Button>
          </div>
        )
      )}
    </div>
  );
}

function BillingDetailsFacts({
  details,
  audience,
}: {
  details: BillingDetails;
  audience: 'owner' | 'team';
}) {
  const facts: [string, string][] = [['Legal name', details.legalName]];
  if (details.tradeName) facts.push(['Trade name', details.tradeName]);
  facts.push(['GSTIN', details.gstin ?? 'None (not registered for GST)']);
  if (details.isSez) facts.push(['SEZ', SEZ_FACT[audience]]);
  facts.push([
    'Address',
    [details.addressLine1, details.addressLine2, `${details.city} ${details.pincode}`]
      .filter(Boolean)
      .join(', '),
  ]);
  facts.push(['State', gstStateLabel(details.stateCode)]);
  if (audience === 'team') facts.push(['Last changed', formatDateTime(details.updatedAt)]);
  return (
    <dl
      aria-label="Billing details"
      className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm"
    >
      {facts.map(([term, value]) => (
        <div key={term} className="contents">
          <dt className="text-ink-muted">{term}</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere] text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function BillingDetailsForm({
  audience,
  restaurantId,
  initial,
  canCancel,
  focusFirst = false,
  onDone,
}: {
  audience: 'owner' | 'team';
  restaurantId: string;
  initial: BillingDetailsInput;
  /** Whether the form can be left without saving (the owner's first details can't be skipped). */
  canCancel: boolean;
  /** The legal name takes the focus as the form opens: it replaced the button pressed. */
  focusFirst?: boolean;
  onDone: () => void;
}) {
  const ids = useId();
  const {
    register,
    control,
    handleSubmit,
    setError,
    setFocus,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<BillingDetailsInput>({
    resolver: zodResolver(billingDetailsSchema),
    defaultValues: initial,
    mode: 'onTouched',
  });

  useEffect(() => {
    if (focusFirst) setFocus('legalName');
  }, [focusFirst, setFocus]);

  // A valid GSTIN names the state: it is set from it and can't be chosen apart from it.
  const gstinState = gstinStateCode(useWatch({ control, name: 'gstin' }) ?? '');
  const stateCode = useWatch({ control, name: 'stateCode' });
  const states = [...SELECTABLE_GST_STATES];
  for (const code of [gstinState, stateCode]) {
    const state = code ? gstState(code) : undefined;
    if (state && !states.includes(state)) states.push(state);
  }

  const gstinField = register('gstin', {
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      const fromGstin = gstinStateCode(event.target.value);
      if (fromGstin) setValue('stateCode', fromGstin, { shouldDirty: true, shouldValidate: true });
    },
  });

  const onSubmit = handleSubmit(async (values) => {
    // A request that fails on its way is said above the button, as a refusal is.
    const result = await (
      audience === 'owner'
        ? saveBillingDetails(values)
        : platformSaveBillingDetails(restaurantId, values)
    ).catch(() => actionError(GENERIC_ERROR));
    if (!applyActionResult(result, setError)) return;
    toast.success('Billing details saved');
    onDone();
  });

  const text = (
    name: 'legalName' | 'tradeName' | 'addressLine1' | 'addressLine2' | 'city' | 'pincode',
    label: string,
    options: { hint?: string; inputMode?: 'numeric'; autoComplete?: string; maxLength?: number },
  ) => {
    const id = `${ids}-${name}`;
    const error = errors[name];
    const describedBy = [options.hint && `${id}-hint`, error && `${id}-error`]
      .filter(Boolean)
      .join(' ');
    return (
      <Field data-invalid={error ? true : undefined}>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <Input
          id={id}
          className={INPUT_CLASS}
          inputMode={options.inputMode}
          autoComplete={options.autoComplete ?? 'off'}
          maxLength={options.maxLength}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy || undefined}
          {...register(name)}
        />
        {options.hint && <FieldDescription id={`${id}-hint`}>{options.hint}</FieldDescription>}
        <FieldError id={`${id}-error`} errors={[error]} />
      </Field>
    );
  };

  const gstinId = `${ids}-gstin`;
  const stateId = `${ids}-state`;
  const sezId = `${ids}-sez`;

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      aria-label="Billing details"
      className="flex flex-col gap-4"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {text('legalName', 'Legal name', {
          hint: LEGAL_NAME_HINT[audience],
          autoComplete: 'organization',
        })}
        {text('tradeName', 'Trade name (optional)', {
          hint: 'The name it trades under, when that differs.',
        })}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field data-invalid={errors.gstin ? true : undefined}>
          <FieldLabel htmlFor={gstinId}>GSTIN (optional)</FieldLabel>
          <Input
            id={gstinId}
            className={`${INPUT_CLASS} font-mono uppercase`}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={20}
            aria-invalid={errors.gstin ? true : undefined}
            aria-describedby={`${gstinId}-hint${errors.gstin ? ` ${gstinId}-error` : ''}`}
            {...gstinField}
            onChange={(event) => {
              upperCaseAsTyped(event.target);
              return gstinField.onChange(event);
            }}
          />
          <FieldDescription id={`${gstinId}-hint`}>
            15 characters, from the GST registration certificate. Leave it empty if not registered.
          </FieldDescription>
          <FieldError id={`${gstinId}-error`} errors={[errors.gstin]} />
        </Field>
        <Controller
          control={control}
          name="isSez"
          render={({ field }) => (
            <Field orientation="horizontal" className="items-start sm:mt-7">
              <Checkbox
                id={sezId}
                checked={field.value}
                onCheckedChange={(checked) => field.onChange(checked === true)}
                onBlur={field.onBlur}
                aria-describedby={`${sezId}-hint`}
                className="mt-0.5"
              />
              <div className="flex flex-col gap-0.5">
                <FieldLabel htmlFor={sezId} className="font-normal">
                  An SEZ unit or developer
                </FieldLabel>
                <FieldDescription id={`${sezId}-hint`}>{SEZ_HINT[audience]}</FieldDescription>
              </div>
            </Field>
          )}
        />
      </div>
      {text('addressLine1', 'Address line 1', { autoComplete: 'address-line1' })}
      {text('addressLine2', 'Address line 2 (optional)', { autoComplete: 'address-line2' })}
      <div className="grid gap-4 sm:grid-cols-3">
        {text('city', 'City', { autoComplete: 'address-level2' })}
        <Field data-invalid={errors.stateCode ? true : undefined}>
          <FieldLabel htmlFor={stateId}>State</FieldLabel>
          {/* Controlled: a state a GSTIN sets may be an old code, offered only once it is set. */}
          <Controller
            control={control}
            name="stateCode"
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
                aria-invalid={errors.stateCode ? true : undefined}
                aria-describedby={
                  [gstinState && `${stateId}-hint`, errors.stateCode && `${stateId}-error`]
                    .filter(Boolean)
                    .join(' ') || undefined
                }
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
          <FieldError id={`${stateId}-error`} errors={[errors.stateCode]} />
        </Field>
        {text('pincode', 'PIN code', {
          inputMode: 'numeric',
          autoComplete: 'postal-code',
          maxLength: 7,
        })}
      </div>
      <p className="text-sm text-ink-muted">{BILLING_DETAILS_FUTURE_ONLY[audience]}</p>
      {errors.root?.message && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {errors.root.message}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="touch" disabled={isSubmitting}>
          {isSubmitting ? 'Saving…' : 'Save billing details'}
        </Button>
        {canCancel && (
          <Button type="button" variant="outline" size="touch" onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
