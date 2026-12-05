'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Ban } from 'lucide-react';
import Link from 'next/link';
import { createContext, useContext, useId, useRef, useState, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';

import { FormDialog } from '@/components/shared/form-dialog';
import { Money, withRupee } from '@/components/shared/money';
import { Button } from '@/components/ui/button';
import { DialogClose, DialogFooter } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { actionError, applyActionResult } from '@/lib/action-result';
import { GENERIC_ERROR } from '@/lib/db-errors';

import { dismissRazorpayFinding, recordFromRazorpay, recordRefundFromRazorpay } from '../actions';
import { formatDate, RAZORPAY_FINDING_LABELS } from '../platform';
import { recordedPaymentLines, recordedRefundLine, type Finding } from '../razorpay-findings';
import type {
  RecordedFromRazorpay,
  RefundRecordedFromRazorpay,
  RefundToRecord,
} from '../razorpay-recovery';
import {
  dismissRazorpayFindingSchema,
  recordFromRazorpaySchema,
  recordRefundFromRazorpaySchema,
  type DismissRazorpayFindingInput,
  type RecordFromRazorpayInput,
  type RecordRefundFromRazorpayInput,
} from '../schemas';

/**
 * Recording what Razorpay moved and MenuMesh missed, on the Razorpay check page
 * (docs/DECISIONS.md SA-111; money.record, which the actions check again): a payment or a refund
 * by its Razorpay ID, each finding's Record from Razorpay (asked first: a payment's tax invoice is
 * issued as it is recorded), the refunds a recorded payment still has to record, and dismissing a
 * finding with a reason (asked first: it can't be undone). Every result and refusal is in words.
 */

// ─── Results ─────────────────────────────────────────────────────────────────

/** A refund Razorpay made of a payment just recorded, and its own Record button. */
function RefundToRecordItem({ refund }: { refund: RefundToRecord }) {
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  async function record() {
    setPending(true);
    try {
      const result = await recordRefundFromRazorpay({ refundId: refund.id });
      setOutcome(
        result.ok
          ? { ok: true, text: recordedRefundLine(result.data) }
          : { ok: false, text: result.error },
      );
    } catch {
      setOutcome({ ok: false, text: GENERIC_ERROR });
    } finally {
      setPending(false);
    }
  }

  return (
    <li className="flex flex-col gap-1.5 rounded-lg border border-line p-2">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-mono text-xs">{refund.id}</span>
        <Money paise={refund.amountPaise} />
        {refund.refundedAt !== null && (
          <span className="text-ink-muted">
            made {formatDate(new Date(refund.refundedAt * 1000).toISOString())}
          </span>
        )}
      </span>
      {outcome?.ok ? (
        <p className="text-ink">{withRupee(outcome.text)}</p>
      ) : (
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-11 w-fit md:h-7"
            disabled={pending}
            aria-label={`Record refund ${refund.id} from Razorpay`}
            onClick={record}
          >
            {pending ? 'Recording…' : 'Record refund'}
          </Button>
          {outcome && (
            <p role="alert" className="text-destructive">
              {outcome.text}
            </p>
          )}
        </>
      )}
    </li>
  );
}

/** What Record from Razorpay recorded, and the refunds of it still to record. */
export function RecordedPayment({ result }: { result: RecordedFromRazorpay }) {
  return (
    <div
      role="status"
      className="flex flex-col gap-2 rounded-lg border border-line bg-muted/40 p-3 text-sm"
    >
      {recordedPaymentLines(result).map((line) => (
        <p key={line} className="text-ink">
          {withRupee(line)}
        </p>
      ))}
      {result.refundsToRecord && result.refundsToRecord.length > 0 && (
        <div className="flex flex-col gap-2">
          <p className="font-medium text-ink">
            Razorpay refunded some of it, and these refunds aren’t recorded yet:
          </p>
          <ul aria-label="Refunds to record" className="flex flex-col gap-2">
            {result.refundsToRecord.map((refund) => (
              <RefundToRecordItem key={refund.id} refund={refund} />
            ))}
          </ul>
        </div>
      )}
      <Link
        href={`/super/restaurants/${result.restaurantId}/billing#section-payments`}
        className="w-fit font-medium text-brand underline-offset-4 hover:underline"
      >
        Open the restaurant’s Billing tab
      </Link>
    </div>
  );
}

function RecordedRefund({ result }: { result: RefundRecordedFromRazorpay }) {
  return (
    <div
      role="status"
      className="flex flex-col gap-2 rounded-lg border border-line bg-muted/40 p-3 text-sm"
    >
      <p className="text-ink">{withRupee(recordedRefundLine(result))}</p>
      <Link
        href={`/super/restaurants/${result.restaurantId}/billing#section-payments`}
        className="w-fit font-medium text-brand underline-offset-4 hover:underline"
      >
        Open the restaurant’s Billing tab
      </Link>
    </div>
  );
}

// ─── By ID ───────────────────────────────────────────────────────────────────

/** Record a Razorpay payment by its ID: the money MenuMesh missed, with its tax invoice. */
export function RecordPaymentByIdForm({ disabled }: { disabled: string | null }) {
  const ids = useId();
  const [recorded, setRecorded] = useState<RecordedFromRazorpay | null>(null);
  const {
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<RecordFromRazorpayInput>({
    resolver: zodResolver(recordFromRazorpaySchema),
    defaultValues: { paymentId: '' },
  });

  const onSubmit = handleSubmit(async (values) => {
    setRecorded(null);
    const result = await recordFromRazorpay(values).catch(() => actionError(GENERIC_ERROR));
    if (!applyActionResult(result, setError)) return;
    toast.success('Payment recorded');
    setRecorded(result.data);
    reset({ paymentId: '' });
  });

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      aria-label="Record a Razorpay payment by its ID"
      className="flex flex-col gap-3"
    >
      <Field data-invalid={errors.paymentId ? true : undefined}>
        <FieldLabel htmlFor={`${ids}-payment`}>Razorpay payment ID</FieldLabel>
        <Input
          id={`${ids}-payment`}
          autoComplete="off"
          spellCheck={false}
          placeholder="pay_…"
          disabled={!!disabled}
          aria-invalid={errors.paymentId ? true : undefined}
          className="h-11 font-mono md:h-9"
          {...register('paymentId')}
        />
        <FieldDescription>
          From the Razorpay Dashboard. It is recorded as its webhook would have recorded it, and its
          tax invoice is issued.
        </FieldDescription>
        <FieldError errors={[errors.paymentId]} />
      </Field>
      {errors.root?.message && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {errors.root.message}
        </p>
      )}
      <Button type="submit" size="touch" className="w-fit" disabled={!!disabled || isSubmitting}>
        {isSubmitting ? 'Recording…' : 'Record payment'}
      </Button>
      {recorded && <RecordedPayment result={recorded} />}
    </form>
  );
}

/** Record a Razorpay refund by its ID: money given back that MenuMesh missed, with its credit note. */
export function RecordRefundByIdForm({ disabled }: { disabled: string | null }) {
  const ids = useId();
  const [recorded, setRecorded] = useState<RefundRecordedFromRazorpay | null>(null);
  const {
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<RecordRefundFromRazorpayInput>({
    resolver: zodResolver(recordRefundFromRazorpaySchema),
    defaultValues: { refundId: '' },
  });

  const onSubmit = handleSubmit(async (values) => {
    setRecorded(null);
    const result = await recordRefundFromRazorpay(values).catch(() => actionError(GENERIC_ERROR));
    if (!applyActionResult(result, setError)) return;
    toast.success('Refund recorded');
    setRecorded(result.data);
    reset({ refundId: '' });
  });

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      aria-label="Record a Razorpay refund by its ID"
      className="flex flex-col gap-3"
    >
      <Field data-invalid={errors.refundId ? true : undefined}>
        <FieldLabel htmlFor={`${ids}-refund`}>Razorpay refund ID</FieldLabel>
        <Input
          id={`${ids}-refund`}
          autoComplete="off"
          spellCheck={false}
          placeholder="rfnd_…"
          disabled={!!disabled}
          aria-invalid={errors.refundId ? true : undefined}
          className="h-11 font-mono md:h-9"
          {...register('refundId')}
        />
        <FieldDescription>
          Its payment must be recorded first. It is recorded as its webhook would have recorded it,
          with its credit note.
        </FieldDescription>
        <FieldError errors={[errors.refundId]} />
      </Field>
      {errors.root?.message && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {errors.root.message}
        </p>
      )}
      <Button type="submit" size="touch" className="w-fit" disabled={!!disabled || isSubmitting}>
        {isSubmitting ? 'Recording…' : 'Record refund'}
      </Button>
      {recorded && <RecordedRefund result={recorded} />}
    </form>
  );
}

// ─── A finding's actions ─────────────────────────────────────────────────────

/** Recording or dismissing one finding: the dialog open now, and the finding it is for. */
type Opened = { finding: Finding; what: 'record' | 'dismiss'; open: boolean };

const FindingDialogs = createContext<((finding: Finding, what: Opened['what']) => void) | null>(
  null,
);

/** The id Record from Razorpay reads: the finding's own, or the payment a stray refund names. */
function recordId(finding: Finding): string | null {
  if (finding.kind === 'paid_count_gap') return null;
  return finding.kind === 'unmatched_refund' ? finding.razorpayPaymentId : finding.razorpayId;
}

/**
 * The list's dialogs, above its rows: recording a finding refreshes the page, which drops the
 * finding's row, so a dialog in the row would close before it showed what was recorded and the
 * refunds still to record. Here it stays open with them. Once a finding is recorded or dismissed,
 * its row and the button that opened the dialog go, so the dialog hands the focus to
 * `returnFocusTo` (a selector: the list's tab) rather than to nothing.
 */
export function FindingActionsProvider({
  children,
  returnFocusTo,
}: {
  children: ReactNode;
  returnFocusTo?: string;
}) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const done = useRef(false);
  const close = () => setOpened((current) => current && { ...current, open: false });
  const finalFocus = () =>
    (done.current && returnFocusTo ? document.querySelector<HTMLElement>(returnFocusTo) : null) ??
    true;
  const id = opened ? recordId(opened.finding) : null;
  return (
    <FindingDialogs.Provider
      value={(finding, what) => {
        done.current = false;
        setOpened({ finding, what, open: true });
      }}
    >
      {children}
      {opened && id && (
        <RecordDialog
          open={opened.open && opened.what === 'record'}
          onClose={close}
          onDone={() => (done.current = true)}
          finalFocus={finalFocus}
          finding={opened.finding}
          id={id}
        />
      )}
      {opened && (
        <DismissDialog
          open={opened.open && opened.what === 'dismiss'}
          onClose={close}
          onDone={() => (done.current = true)}
          finalFocus={finalFocus}
          finding={opened.finding}
        />
      )}
    </FindingDialogs.Provider>
  );
}

/**
 * A finding's buttons: Record from Razorpay (a payment, a refund, or the payment a refund matching
 * none names) and Dismiss, each opening a dialog of FindingActionsProvider's that asks first.
 * `canRecord`: money.record; `razorpayReady`: the keys are set, without which recording is
 * refused.
 */
export function FindingActions({
  finding,
  canRecord,
  razorpayReady,
}: {
  finding: Finding;
  canRecord: boolean;
  razorpayReady: boolean;
}) {
  const open = useContext(FindingDialogs);
  if (!canRecord) {
    return <span className="text-xs text-ink-muted">Needs permission to record money</span>;
  }
  if (!open) return null;
  const id = recordId(finding);

  return (
    <span className="flex flex-wrap gap-2">
      {id && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-11 md:h-7"
          disabled={!razorpayReady}
          // The visible words first, then which (WCAG 2.5.3: a spoken label finds it).
          aria-label={
            finding.kind === 'unmatched_refund'
              ? `Record its payment: ${id}`
              : `Record from Razorpay: ${finding.razorpayId}`
          }
          onClick={() => open(finding, 'record')}
        >
          {finding.kind === 'unmatched_refund' ? 'Record its payment' : 'Record from Razorpay'}
        </Button>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-11 md:h-7"
        aria-label={`Dismiss ${finding.razorpayId}`}
        onClick={() => open(finding, 'dismiss')}
      >
        <Ban aria-hidden />
        Dismiss…
      </Button>
    </span>
  );
}

/** Record from Razorpay for one finding: asked first, then what it recorded, or why not. */
function RecordDialog({
  open,
  onClose,
  onDone,
  finalFocus,
  finding,
  id,
}: {
  open: boolean;
  onClose: () => void;
  /** It was recorded: its row will go. */
  onDone: () => void;
  finalFocus: () => HTMLElement | true;
  finding: Finding;
  id: string;
}) {
  const refund = finding.kind === 'unrecorded_refund';
  return (
    <FormDialog
      open={open}
      onClose={onClose}
      finalFocus={finalFocus}
      title={refund ? 'Record a refund from Razorpay' : 'Record a payment from Razorpay'}
      description={
        refund
          ? `Reads ${id} from Razorpay and records it as its webhook would have, with its credit note.`
          : `Reads ${id} from Razorpay and records it as its webhook would have. Its tax invoice is issued as it is recorded, and can’t be taken back.`
      }
    >
      <RecordBody finding={finding} id={id} onClose={onClose} onDone={onDone} />
    </FormDialog>
  );
}

function RecordBody({
  finding,
  id,
  onClose,
  onDone,
}: {
  finding: Finding;
  id: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [payment, setPayment] = useState<RecordedFromRazorpay | null>(null);
  const [refund, setRefund] = useState<RefundRecordedFromRazorpay | null>(null);
  const isRefund = finding.kind === 'unrecorded_refund';

  async function record() {
    setPending(true);
    setError(null);
    try {
      if (isRefund) {
        const result = await recordRefundFromRazorpay({ refundId: id });
        if (result.ok) {
          onDone();
          toast.success('Refund recorded');
          setRefund(result.data);
        } else setError(result.fieldErrors?.refundId ?? result.error);
      } else {
        const result = await recordFromRazorpay({ paymentId: id });
        if (result.ok) {
          onDone();
          toast.success('Payment recorded');
          setPayment(result.data);
        } else setError(result.fieldErrors?.paymentId ?? result.error);
      }
    } catch {
      setError(GENERIC_ERROR);
    } finally {
      setPending(false);
    }
  }

  if (payment || refund) {
    return (
      <div className="flex flex-col gap-4">
        {payment && <RecordedPayment result={payment} />}
        {refund && <RecordedRefund result={refund} />}
        <DialogFooter>
          <Button type="button" size="lg" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-ink-muted">{isRefund ? 'Refund' : 'Payment'}</dt>
        <dd className="font-mono text-xs break-all text-ink">{id}</dd>
        {!isRefund && finding.kind === 'unmatched_refund' && (
          <>
            <dt className="text-ink-muted">Its refund</dt>
            <dd className="font-mono text-xs break-all text-ink">{finding.razorpayId}</dd>
          </>
        )}
        {finding.amountPaise !== null && finding.kind !== 'unmatched_refund' && (
          <>
            <dt className="text-ink-muted">Amount</dt>
            <dd className="text-ink">
              <Money paise={finding.amountPaise} />
            </dd>
          </>
        )}
        {finding.restaurant && (
          <>
            <dt className="text-ink-muted">Restaurant</dt>
            <dd className="break-words text-ink">{finding.restaurant.name}</dd>
          </>
        )}
      </dl>
      {error && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" size="lg" />}>
          Cancel
        </DialogClose>
        <Button type="button" size="lg" disabled={pending} onClick={record}>
          {pending ? 'Recording…' : isRefund ? 'Record refund' : 'Record payment'}
        </Button>
      </DialogFooter>
    </div>
  );
}

/** What dismissing a finding of each kind means. */
function dismissDescription(finding: Finding): string {
  const always = 'This can’t be undone: the audit log keeps who dismissed it and why.';
  switch (finding.kind) {
    case 'unrecorded_payment':
      return `Dismiss ${finding.razorpayId} only if its money was recorded another way (by hand, say). It stops showing here and on Home. ${always}`;
    case 'unrecorded_refund':
      return `Dismiss ${finding.razorpayId} only if the refund was recorded another way. It stops showing here and on Home. ${always}`;
    case 'unmatched_refund':
      return `Dismiss ${finding.razorpayId} if it isn’t MenuMesh’s: another product’s on the same Razorpay account, or the refund of the small charge that sets up autopay. ${always}`;
    case 'paid_count_gap': {
      const missing = (finding.paidCount ?? 0) - (finding.recorded ?? 0);
      return `Accept the gap of ${finding.razorpayId}: the ${missing} ${missing === 1 ? 'charge' : 'charges'} Razorpay counts beyond those recorded are taken as recorded another way. A charge missed later still shows. ${always}`;
    }
  }
}

/** Dismissing a finding: a reason, then asked as it can't be undone. */
function DismissDialog({
  open,
  onClose,
  onDone,
  finalFocus,
  finding,
}: {
  open: boolean;
  onClose: () => void;
  /** It was dismissed: its row will go. */
  onDone: () => void;
  finalFocus: () => HTMLElement | true;
  finding: Finding;
}) {
  return (
    <FormDialog
      open={open}
      onClose={onClose}
      finalFocus={finalFocus}
      title={`Dismiss: ${RAZORPAY_FINDING_LABELS[finding.kind]}`}
      description={dismissDescription(finding)}
    >
      <DismissForm
        finding={finding}
        onDone={() => {
          onDone();
          onClose();
        }}
      />
    </FormDialog>
  );
}

function DismissForm({ finding, onDone }: { finding: Finding; onDone: () => void }) {
  const ids = useId();
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<DismissRazorpayFindingInput>({
    resolver: zodResolver(dismissRazorpayFindingSchema),
    defaultValues: { kind: finding.kind, id: finding.razorpayId, reason: '' },
  });

  const onSubmit = handleSubmit(async (values) => {
    const result = await dismissRazorpayFinding(values).catch(() => actionError(GENERIC_ERROR));
    if (!applyActionResult(result, setError)) return;
    toast.success(`${finding.razorpayId} dismissed`);
    onDone();
  });

  const error = errors.root?.message ?? errors.id?.message ?? errors.kind?.message;
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <Field data-invalid={errors.reason ? true : undefined}>
        <FieldLabel htmlFor={`${ids}-reason`}>Why</FieldLabel>
        <Textarea
          id={`${ids}-reason`}
          rows={3}
          maxLength={500}
          aria-invalid={errors.reason ? true : undefined}
          {...register('reason')}
        />
        <FieldDescription>The team reads this later, in the audit log.</FieldDescription>
        <FieldError errors={[errors.reason]} />
      </Field>
      {error && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" size="lg" />}>
          Cancel
        </DialogClose>
        <Button type="submit" variant="destructive" size="lg" disabled={isSubmitting}>
          {isSubmitting ? 'Dismissing…' : 'Dismiss'}
        </Button>
      </DialogFooter>
    </form>
  );
}
