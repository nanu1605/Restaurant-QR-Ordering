'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Download, Ellipsis, FilePen, FileX, Mail, Undo2 } from 'lucide-react';
import Link from 'next/link';
import { useId, useState, type ReactNode } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';

import { FormDialog } from '@/components/shared/form-dialog';
import { Money } from '@/components/shared/money';
import { Button, buttonVariants } from '@/components/ui/button';
import { DialogClose, DialogFooter } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { formatPriceInput, parsePriceInput } from '@/features/menu/schemas';
import { formatDate, MANUAL_MODE_LABELS, MANUAL_MODES } from '@/features/platform/platform';
import { applyActionResult } from '@/lib/action-result';
import { addDays } from '@/lib/date-range';
import { GENERIC_ERROR, refusalMessage } from '@/lib/db-errors';

import { creditTaxInvoiceInError, recordRefund, reissueTaxInvoice } from '../actions';
import {
  CREDIT_NOTE_HOLD_LABELS,
  creditNoteLastDay,
  invoiceCorrectionSchema,
  refundCreditNotePreview,
  refundSchema,
  remainingParts,
  type CreditNoteReason,
  type InvoiceCorrectionInput,
  type RefundInput,
} from '../credit-notes';
import { financialYear } from '../numbers';
import { CREDIT_REASON_TEXT } from '../pdf/layout';
import {
  deliverableVariant,
  teamDocumentHref,
  type ListedCreditNote,
  type ListedInvoice,
} from '../restaurant-documents';
import type { TaxSplit } from '../tax';
import { useSendAgain, type SendAgain } from './send-again-button';

/**
 * The team's tools for one invoice of a restaurant's payment, on its Billing tab
 * (docs/DECISIONS.md SA-107, SA-109, SA-110): download the copy the restaurant receives and, where
 * it differs, the unsigned one; issue a credit note for it (a refund recorded by hand, a correction
 * and reissue, or a credit for an invoice issued in error), each previewing the split the database
 * will issue and asking before it does what can't be undone; and send its email again. Recording
 * money needs money.record, which the actions check again.
 */

const ITEM = 'min-h-11 px-2 md:min-h-9';

/** A refund whose request failed on its way: it may or may not be recorded. */
export const REFUND_LOST =
  'The connection failed, so it isn’t known whether the refund was recorded. Try again: it is recorded only once. Or close this and refresh the page to check.';
const SELECT_CLASS =
  'h-11 w-full rounded-lg border border-input bg-surface px-2.5 text-base text-ink outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:h-9 md:text-sm';

/** The payment an invoice is for, as its tools need it. */
export type ToolsPayment = {
  id: string;
  source: 'razorpay' | 'payment_link' | 'manual';
  amountPaise: number;
  refundedPaise: number;
  /** Money from before GST invoices began (invoiced by hand): it has no MM invoice. */
  beforeTaxInvoices: boolean;
  /** YYYY-MM-DD, India: the day the money came; nothing went back before it. */
  paidOn: string;
};

type InvoiceToolsProps = {
  /** The invoice; null for a payment with none (money from before GST invoices began). */
  invoice: ListedInvoice | null;
  payment: ToolsPayment;
  /** money.record: credit notes, refunds and "Send again". */
  canRecord: boolean;
  /** Who a reissued invoice is made out to (the billing details now); null without them. */
  billingDetails: string | null;
  /** Where to add them. */
  billingDetailsHref: string;
  /** India's date today (YYYY-MM-DD): the financial year and the credit-note time limit. */
  today: string;
};

type Open = 'refund' | 'reissue' | 'in_error' | null;

export function InvoiceTools({
  invoice,
  payment,
  canRecord,
  billingDetails,
  billingDetailsHref,
  today,
}: InvoiceToolsProps) {
  const [open, setOpen] = useState<Open>(null);
  const close = () => setOpen(null);
  const sendAgain = useSendAgain();
  const current = invoice !== null && invoice.replacedByNumber === null;
  const refunds = canRecord && (current || invoice === null);

  // A payment with no invoice has only its refund to record, and only by hand.
  if (!invoice && !(refunds && payment.source === 'manual')) return null;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              className="h-11 w-fit md:h-7"
              aria-label={invoice ? `Manage ${invoice.number}` : 'Manage this payment'}
            />
          }
        >
          <Ellipsis aria-hidden />
          Manage
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-64">
          {invoice && <DownloadItems document={invoice} />}
          {refunds && (
            <>
              {invoice && <DropdownMenuSeparator />}
              <DropdownMenuGroup>
                <DropdownMenuLabel>Credit note</DropdownMenuLabel>
                <DropdownMenuItem className={ITEM} onClick={() => setOpen('refund')}>
                  <Undo2 aria-hidden />
                  Record refund…
                </DropdownMenuItem>
                {invoice && (
                  <>
                    <DropdownMenuItem className={ITEM} onClick={() => setOpen('reissue')}>
                      <FilePen aria-hidden />
                      Correct and reissue…
                    </DropdownMenuItem>
                    <DropdownMenuItem className={ITEM} onClick={() => setOpen('in_error')}>
                      <FileX aria-hidden />
                      Credit in error…
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuGroup>
            </>
          )}
          {canRecord && invoice?.email && (
            <>
              <DropdownMenuSeparator />
              <SendAgainItem document={invoice} send={sendAgain} />
            </>
          )}
          {!canRecord && invoice && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel>
                  Credit notes, refunds and emails need permission to record money.
                </DropdownMenuLabel>
              </DropdownMenuGroup>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <FormDialog
        open={open === 'refund'}
        onClose={close}
        title="Record refund"
        description={
          payment.source !== 'manual'
            ? 'Refunds of payments made through Razorpay are made in Razorpay.'
            : invoice
              ? `Money given back for this payment recorded by hand, with a credit note against ${invoice.number}.`
              : 'Money given back for this payment recorded by hand.'
        }
      >
        {payment.source === 'manual' ? (
          payment.amountPaise - payment.refundedPaise > 0 ? (
            <RefundForm invoice={invoice} payment={payment} today={today} onDone={close} />
          ) : (
            <Refusal onClose={close}>{refusalMessage('REFUND_EXCEEDS_PAYMENT', '0')}</Refusal>
          )
        ) : (
          <Refusal onClose={close}>
            This payment came through Razorpay, so refund it in the Razorpay Dashboard. Razorpay
            reports the refund, and MenuMesh records it and issues its credit note by itself. If it
            doesn’t show here, the nightly Razorpay check flags it.
          </Refusal>
        )}
      </FormDialog>
      {invoice && (
        <>
          <FormDialog
            open={open === 'reissue'}
            onClose={close}
            title={`Correct and reissue ${invoice.number}?`}
            description="A credit note for the whole invoice and a new tax invoice made out to the billing details as they are now, both dated today and emailed to the restaurant once ready. Only within the invoice’s financial year, and only while it has no credit note."
          >
            <ReissueBody
              invoice={invoice}
              billingDetails={billingDetails}
              billingDetailsHref={billingDetailsHref}
              today={today}
              onClose={close}
            />
          </FormDialog>
          <FormDialog
            open={open === 'in_error'}
            onClose={close}
            title={`Credit ${invoice.number} as issued in error?`}
            description="A credit note for everything its credit notes haven’t credited yet. The payment stays recorded and nothing is refunded."
          >
            {invoice.credited === 'full' ? (
              <Refusal onClose={close}>{refusalMessage('INVOICE_FULLY_CREDITED')}</Refusal>
            ) : today > creditNoteLastDay(invoice.financialYear) ? (
              <Refusal onClose={close}>
                {refusalMessage('CREDIT_NOTE_TIME_LIMIT', creditNoteLastDay(invoice.financialYear))}
              </Refusal>
            ) : (
              <CorrectionForm
                kind="invoice_error"
                invoice={invoice}
                split={remainingParts(invoice)}
                onDone={close}
              />
            )}
          </FormDialog>
        </>
      )}
    </>
  );
}

/** The tools for one credit note: its downloads and its email. */
export function CreditNoteTools({
  creditNote,
  canRecord,
}: {
  creditNote: ListedCreditNote;
  canRecord: boolean;
}) {
  const sendAgain = useSendAgain();
  const send = canRecord && creditNote.email !== null;
  // Nothing to download yet where the drawn copy is the restaurant's own and isn't drawn yet.
  if (!creditNote.ready && deliverableVariant(creditNote.signingMode) === 'unsigned' && !send) {
    return null;
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            className="h-11 w-fit md:h-7"
            aria-label={`Manage ${creditNote.number}`}
          />
        }
      >
        <Ellipsis aria-hidden />
        Manage
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-60">
        <DownloadItems document={creditNote} />
        {send && (
          <>
            <DropdownMenuSeparator />
            <SendAgainItem document={creditNote} send={sendAgain} />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The copy the restaurant receives, once stored, and the unsigned copy where that differs: plain
 * download links (the route reads or draws a PDF; nothing may prefetch it).
 */
function DownloadItems({ document }: { document: ListedInvoice | ListedCreditNote }) {
  const deliverable = deliverableVariant(document.signingMode);
  return (
    <>
      {document.ready && (
        <DropdownMenuLinkItem
          closeOnClick
          href={teamDocumentHref(document.id, deliverable)}
          download
          className={ITEM}
        >
          <Download aria-hidden />
          Download the restaurant’s copy
        </DropdownMenuLinkItem>
      )}
      {deliverable === 'signed' && (
        <DropdownMenuLinkItem
          closeOnClick
          href={teamDocumentHref(document.id, 'unsigned')}
          download
          className={ITEM}
        >
          <Download aria-hidden />
          Download unsigned copy
        </DropdownMenuLinkItem>
      )}
    </>
  );
}

function SendAgainItem({
  document,
  send,
}: {
  document: ListedInvoice | ListedCreditNote;
  send: SendAgain;
}) {
  const ready = document.email?.canSendAgain === true;
  return (
    <DropdownMenuItem
      className={ITEM}
      disabled={!ready || send.pending}
      onClick={() => send.send(document)}
    >
      <Mail aria-hidden />
      {ready ? 'Send email again' : 'Email on its way'}
    </DropdownMenuItem>
  );
}

// ─── Dialogs ─────────────────────────────────────────────────────────────────

/** Why it can't be done, and a way out. */
function Refusal({
  children,
  action,
  onClose,
}: {
  children: ReactNode;
  action?: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-ink">{children}</p>
      <DialogFooter>
        <Button type="button" variant="outline" size="lg" onClick={onClose}>
          Close
        </Button>
        {action}
      </DialogFooter>
    </div>
  );
}

/** What a credit note credits, part by part, as the database will issue it, and why. */
export function CreditSplit({
  split,
  intra,
  reason,
  label,
}: {
  split: TaxSplit;
  /** CGST and SGST within the state, else IGST: the invoice's supply type. */
  intra: boolean;
  reason: CreditNoteReason;
  label: string;
}) {
  const total = split.taxablePaise + split.cgstPaise + split.sgstPaise + split.igstPaise;
  const rows: [string, number][] = [['Taxable value', split.taxablePaise]];
  if (intra) rows.push(['CGST', split.cgstPaise], ['SGST', split.sgstPaise]);
  else rows.push(['IGST', split.igstPaise]);
  rows.push(['Credit note total', total]);
  return (
    <dl
      aria-label={label}
      className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 rounded-lg border border-line p-3 text-sm"
    >
      <dt className="text-ink-muted">Reason</dt>
      <dd className="text-right text-ink">{CREDIT_REASON_TEXT[reason]}</dd>
      {rows.map(([term, paise], index) => (
        <div key={term} className="contents">
          <dt className={index === rows.length - 1 ? 'font-medium text-ink' : 'text-ink-muted'}>
            {term}
          </dt>
          <dd className="text-right text-ink">
            <Money paise={paise} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The credit note a refund gets, or why it gets none (yet). */
function RefundOutcome({
  invoice,
  payment,
  refundPaise,
  today,
}: {
  invoice: ListedInvoice | null;
  payment: ToolsPayment;
  refundPaise: number;
  today: string;
}) {
  const preview = refundCreditNotePreview({
    invoice,
    beforeTaxInvoices: payment.beforeTaxInvoices,
    refundPaise,
    today,
  });
  if (preview.kind === 'issued' && invoice) {
    return (
      <div className="flex flex-col gap-1.5">
        <p className="text-sm text-ink">Credit note against {invoice.number}:</p>
        <CreditSplit
          split={preview.split}
          intra={invoice.supplyType === 'intra'}
          reason="refund"
          label="The refund’s credit note"
        />
      </div>
    );
  }
  return (
    <p className="text-sm text-ink">
      {preview.kind === 'held'
        ? `No credit note: ${CREDIT_NOTE_HOLD_LABELS[preview.hold]}`
        : 'Its credit note follows once the payment’s invoice is issued.'}
    </p>
  );
}

function RefundForm({
  invoice,
  payment,
  today,
  onDone,
}: {
  invoice: ListedInvoice | null;
  payment: ToolsPayment;
  today: string;
  onDone: () => void;
}) {
  const ids = useId();
  // One request a form opened, so a refund sent twice is recorded once.
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const [review, setReview] = useState<RefundInput | null>(null);
  const [recording, setRecording] = useState(false);
  // The request failed on its way (the connection, say), so whether it was recorded isn't known.
  // Sent again with the same details and request id it is recorded once; the details stay as
  // reviewed, as going back to change them would send others under the same request.
  const [lost, setLost] = useState(false);
  const left = payment.amountPaise - payment.refundedPaise;
  const {
    register,
    control,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<RefundInput>({
    resolver: zodResolver(refundSchema),
    defaultValues: {
      amount: formatPriceInput(left),
      mode: 'bank_transfer',
      refundedOn: today,
      reason: '',
      clientRequestId,
    },
  });
  const amountPaise = parsePriceInput(useWatch({ control, name: 'amount' }) ?? '') ?? 0;
  const earliest = payment.paidOn > addDays(today, -365) ? payment.paidOn : addDays(today, -365);

  const onContinue = handleSubmit((values) => {
    if ((parsePriceInput(values.amount) ?? 0) > left) {
      setError('amount', { message: refusalMessage('REFUND_EXCEEDS_PAYMENT', String(left)) });
      return;
    }
    if (values.refundedOn && values.refundedOn < payment.paidOn) {
      setError('refundedOn', {
        message: `Choose ${formatDate(payment.paidOn)} or later: the money came in that day.`,
      });
      return;
    }
    setReview(values);
  });

  async function confirm() {
    if (!review) return;
    setRecording(true);
    let result: Awaited<ReturnType<typeof recordRefund>>;
    try {
      result = await recordRefund(payment.id, review);
    } catch {
      setLost(true);
      return;
    } finally {
      setRecording(false);
    }
    setLost(false);
    if (!applyActionResult(result, setError)) {
      setReview(null);
      return;
    }
    const { creditNote, creditNoteNumber, hold } = result.data;
    toast.success(
      creditNote === 'issued'
        ? `Refund recorded. Credit note ${creditNoteNumber} issued.`
        : creditNote === 'held' && hold
          ? `Refund recorded. No credit note: ${CREDIT_NOTE_HOLD_LABELS[hold]}`
          : 'Refund recorded. Its credit note will be issued shortly.',
    );
    onDone();
  }

  if (review) {
    const paise = parsePriceInput(review.amount) ?? 0;
    return (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-ink">
          Record a refund of <Money paise={paise} /> by {MANUAL_MODE_LABELS[review.mode]} on{' '}
          {formatDate(review.refundedOn || today)}? This can’t be undone.
        </p>
        <RefundOutcome invoice={invoice} payment={payment} refundPaise={paise} today={today} />
        {lost && (
          <p role="alert" className="text-sm font-medium text-destructive">
            {REFUND_LOST}
          </p>
        )}
        <DialogFooter>
          {lost ? (
            <DialogClose render={<Button type="button" variant="outline" size="lg" />}>
              Close
            </DialogClose>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={recording}
              onClick={() => setReview(null)}
            >
              Back
            </Button>
          )}
          <Button type="button" size="lg" disabled={recording} onClick={() => void confirm()}>
            {recording ? 'Recording…' : lost ? 'Try again' : 'Record refund'}
          </Button>
        </DialogFooter>
      </div>
    );
  }

  return (
    <form onSubmit={onContinue} noValidate className="flex flex-col gap-4">
      <p className="text-sm text-ink-muted">
        <Money paise={left} /> of this payment of <Money paise={payment.amountPaise} /> is left to
        refund.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field data-invalid={errors.amount ? true : undefined}>
          <FieldLabel htmlFor={`${ids}-amount`}>Amount refunded, with GST (₹)</FieldLabel>
          <Input
            id={`${ids}-amount`}
            inputMode="decimal"
            className="h-11 md:h-9"
            aria-invalid={errors.amount ? true : undefined}
            {...register('amount')}
          />
          <FieldError errors={[errors.amount]} />
        </Field>
        <Field data-invalid={errors.mode ? true : undefined}>
          <FieldLabel htmlFor={`${ids}-mode`}>Given back by</FieldLabel>
          <select id={`${ids}-mode`} className={SELECT_CLASS} {...register('mode')}>
            {MANUAL_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {MANUAL_MODE_LABELS[mode]}
              </option>
            ))}
          </select>
          <FieldError errors={[errors.mode]} />
        </Field>
      </div>
      {amountPaise > 0 && amountPaise <= left && (
        <RefundOutcome
          invoice={invoice}
          payment={payment}
          refundPaise={amountPaise}
          today={today}
        />
      )}
      <Field data-invalid={errors.refundedOn ? true : undefined}>
        <FieldLabel htmlFor={`${ids}-day`}>Refunded on</FieldLabel>
        <Input
          id={`${ids}-day`}
          type="date"
          className="h-11 md:h-9"
          min={earliest}
          max={today}
          aria-invalid={errors.refundedOn ? true : undefined}
          {...register('refundedOn')}
        />
        <FieldError errors={[errors.refundedOn]} />
      </Field>
      <Field data-invalid={errors.reason ? true : undefined}>
        <FieldLabel htmlFor={`${ids}-reason`}>Why</FieldLabel>
        <Textarea
          id={`${ids}-reason`}
          rows={2}
          aria-invalid={errors.reason ? true : undefined}
          {...register('reason')}
        />
        <FieldDescription>Kept in the audit log, with the UTR or cheque number.</FieldDescription>
        <FieldError errors={[errors.reason]} />
      </Field>
      {errors.root?.message && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {errors.root.message}
        </p>
      )}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" size="lg" />}>
          Cancel
        </DialogClose>
        <Button type="submit" size="lg">
          Continue
        </Button>
      </DialogFooter>
    </form>
  );
}

function ReissueBody({
  invoice,
  billingDetails,
  billingDetailsHref,
  today,
  onClose,
}: {
  invoice: ListedInvoice;
  billingDetails: string | null;
  billingDetailsHref: string;
  today: string;
  onClose: () => void;
}) {
  if (invoice.creditNotes > 0) {
    return <Refusal onClose={onClose}>{refusalMessage('INVOICE_ALREADY_CREDITED')}</Refusal>;
  }
  if (financialYear(today) !== invoice.financialYear) {
    return (
      <Refusal onClose={onClose}>
        {refusalMessage('REISSUE_YEAR_CLOSED', invoice.financialYear)}
      </Refusal>
    );
  }
  if (billingDetails === null) {
    return (
      <Refusal
        onClose={onClose}
        action={
          <Link
            href={billingDetailsHref}
            onClick={onClose}
            className={buttonVariants({ size: 'lg' })}
          >
            Add billing details
          </Link>
        }
      >
        {refusalMessage('BILLING_DETAILS_REQUIRED')}
      </Refusal>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-ink">The new invoice is made out to: {billingDetails}.</p>
      <CorrectionForm kind="reissue" invoice={invoice} split={invoice.parts} onDone={onClose} />
    </div>
  );
}

function CorrectionForm({
  kind,
  invoice,
  split,
  onDone,
}: {
  kind: 'reissue' | 'invoice_error';
  invoice: ListedInvoice;
  split: TaxSplit;
  onDone: () => void;
}) {
  const ids = useId();
  // One request a form opened, so a correction sent twice is made once.
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<InvoiceCorrectionInput>({
    resolver: zodResolver(invoiceCorrectionSchema),
    defaultValues: { reason: '', clientRequestId },
  });

  const onSubmit = handleSubmit(async (values) => {
    try {
      if (kind === 'reissue') {
        const result = await reissueTaxInvoice(invoice.id, values);
        if (!applyActionResult(result, setError)) return;
        toast.success(
          `Credit note ${result.data.creditNoteNumber} and invoice ${result.data.invoiceNumber} issued.`,
        );
      } else {
        const result = await creditTaxInvoiceInError(invoice.id, values);
        if (!applyActionResult(result, setError)) return;
        toast.success(`Credit note ${result.data.creditNoteNumber} issued.`);
      }
    } catch {
      // The request failed on its way: sent again under the same request id, it is made once.
      setError('root', { message: GENERIC_ERROR });
      return;
    }
    onDone();
  });

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <CreditSplit
        split={split}
        intra={invoice.supplyType === 'intra'}
        reason={kind}
        label={kind === 'reissue' ? 'The correction’s credit note' : 'The credit note'}
      />
      <Field data-invalid={errors.reason ? true : undefined}>
        <FieldLabel htmlFor={`${ids}-reason`}>Why</FieldLabel>
        <Textarea
          id={`${ids}-reason`}
          rows={2}
          aria-invalid={errors.reason ? true : undefined}
          {...register('reason')}
        />
        <FieldDescription>Kept in the audit log. This can’t be undone.</FieldDescription>
        <FieldError errors={[errors.reason]} />
      </Field>
      {errors.root?.message && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {errors.root.message}
        </p>
      )}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" size="lg" />}>
          Cancel
        </DialogClose>
        <Button type="submit" variant="destructive" size="lg" disabled={isSubmitting}>
          {isSubmitting
            ? 'Issuing…'
            : kind === 'reissue'
              ? 'Correct and reissue'
              : 'Credit in error'}
        </Button>
      </DialogFooter>
    </form>
  );
}
