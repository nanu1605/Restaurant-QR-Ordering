import { z } from 'zod';

import { formatPriceInput } from '@/features/menu/schemas';
import { MAX_REASON, reasonSchema } from '@/features/orders/schemas';
import { firstParam, readDateRange, type SearchParams } from '@/lib/date-range';
import { rupeesToPaise, type Paise } from '@/lib/money';
import { Constants } from '@/types/database';

import type { DiscountType, OrderType, PaymentMode, PaymentStatus } from './bill';
import { MAX_PEOPLE, MAX_SHARES, MIN_PEOPLE } from './split-limits';

/**
 * Validation for billing actions and forms (spec §10.5, §13.3; docs/DECISIONS.md P5-8, P5-17,
 * P11-23).
 */

export const MAX_PAYMENT_ROWS = 10;
export const MAX_REFERENCE = 100;

const RUPEES = /^\d{1,7}(\.\d{1,2})?$/;
const PERCENT = /^\d{1,3}(\.\d{1,2})?$/;

/**
 * What the manager typed in the discount box, as the database expects it:
 * paise for a flat discount, basis points for a percentage (max 100%).
 * Null while the text isn't a valid amount yet.
 */
export function discountValue(type: DiscountType, text: string): number | null {
  if (type === 'none') return 0;
  const trimmed = text.trim();
  if (type === 'flat') return RUPEES.test(trimmed) ? rupeesToPaise(trimmed) : null;
  if (!PERCENT.test(trimmed)) return null;
  const bps = rupeesToPaise(trimmed); // two decimals → hundredths, i.e. basis points
  return bps <= 10_000 ? bps : null;
}

/** The most a packing charge can be: ₹10,000 (docs/DECISIONS.md P11-22). */
export const MAX_PACKING_CHARGE_PAISE = 1_000_000;

export const PACKING_CHARGE_ERROR = 'Enter an amount in rupees up to 10,000, like 10 or 12.50.';

/** Paise for what is typed in a packing charge box; empty is none, and null isn't an amount. */
export function packingCharge(text: string): Paise | null {
  if (!text.trim()) return 0;
  const paise = rupeesInput(text);
  return paise !== null && paise <= MAX_PACKING_CHARGE_PAISE ? paise : null;
}

/** A packing charge as its box shows it: 1000 → "10", 1250 → "12.50", none → "". */
export function packingChargeText(paise: Paise): string {
  return paise === 0 ? '' : formatPriceInput(paise);
}

export const discountTypeSchema = z.enum(Constants.public.Enums.discount_type);

export const generateBillSchema = z
  .object({
    sessionId: z.uuid(),
    discountType: discountTypeSchema,
    discountValue: z.number().int().min(0).max(1_000_000_000),
    discountReason: z
      .string()
      .trim()
      .max(MAX_REASON, `Keep the reason under ${MAX_REASON} characters.`),
    applyServiceCharge: z.boolean(),
    /** Null for the restaurant's usual one. */
    packingChargePaise: z
      .number()
      .int()
      .min(0)
      .max(MAX_PACKING_CHARGE_PAISE)
      .nullable()
      .default(null),
    /** The grand total the manager confirmed (docs/DECISIONS.md P5-14). */
    expectedGrandTotalPaise: z.number().int().min(0),
  })
  .refine((v) => v.discountType !== 'percent' || v.discountValue <= 10_000, {
    path: ['discountValue'],
    message: 'A discount can be at most 100%.',
  })
  .refine(
    (v) => v.discountType === 'none' || v.discountValue === 0 || v.discountReason.length > 0,
    {
      path: ['discountReason'],
      message: 'Give a reason for the discount.',
    },
  );

export type GenerateBillInput = z.input<typeof generateBillSchema>;

export const paymentModeSchema = z.enum(Constants.public.Enums.payment_mode);

export const paymentRowSchema = z.object({
  mode: paymentModeSchema,
  amountPaise: z.number().int().min(0),
  reference: z
    .string()
    .trim()
    .max(MAX_REFERENCE, `Keep the reference under ${MAX_REFERENCE} characters.`),
});

export const recordPaymentSchema = z.object({
  billId: z.uuid(),
  payments: z.array(paymentRowSchema).min(1).max(MAX_PAYMENT_ROWS),
});

export type RecordPaymentInput = z.input<typeof recordPaymentSchema>;

// ─── Shares (docs/DECISIONS.md P11-23) ────────────────────────────────────────

const shareNumberSchema = z.number().int().min(1).max(MAX_SHARES);

export const splitBillSchema = z.object({
  billId: z.uuid(),
  mode: z.enum(['dishes', 'equal', 'none']),
  /** For 'equal' only. */
  people: z.number().int().min(MIN_PEOPLE).max(MAX_PEOPLE).nullable().default(null),
});

export type SplitBillInput = z.input<typeof splitBillSchema>;

export const moveDishesSchema = z.object({
  billId: z.uuid(),
  /** The dishes that change hands: to a share, a new one, or shared by all (null). */
  dishes: z
    .array(z.object({ id: z.uuid(), shareNumber: shareNumberSchema.nullable() }))
    .min(1)
    .max(500),
});

export type MoveDishesInput = z.input<typeof moveDishesSchema>;

export const moveShareSchema = z.object({ billId: z.uuid(), shareNumber: shareNumberSchema });

export type MoveShareInput = z.input<typeof moveShareSchema>;

export const receiveShareSchema = paymentRowSchema.extend({
  billId: z.uuid(),
  shareNumber: shareNumberSchema,
  /** The amount the screen showed: refused once the share is another one. */
  amountPaise: z.number().int().min(1),
});

export type ReceiveShareInput = z.input<typeof receiveShareSchema>;

export const undoPaymentSchema = z.object({ billId: z.uuid(), paymentId: z.uuid() });

export type UndoPaymentInput = z.input<typeof undoPaymentSchema>;

/** A payment row as typed in the dialog: the amount in rupees. */
export type PaymentFormRow = { mode: PaymentMode; amount: string; reference: string };

/** Paise for a typed rupee amount, or null while it isn't one. */
export function rupeesInput(text: string): Paise | null {
  const trimmed = text.trim();
  return RUPEES.test(trimmed) ? rupeesToPaise(trimmed) : null;
}

/**
 * Checks typed payment rows against what is due, the bill total or the rest of
 * it (the database checks the same): every amount valid, positive unless the
 * bill is ₹0, adding up. `dueName` is what the message calls it.
 */
export function checkPayments(
  rows: PaymentFormRow[],
  duePaise: Paise,
  dueName = 'the total',
): { ok: true; paidPaise: Paise } | { ok: false; error: string; paidPaise: Paise } {
  let paid = 0;
  for (const row of rows) {
    const amount = rupeesInput(row.amount);
    if (amount === null)
      return { ok: false, error: 'Enter each amount in rupees.', paidPaise: paid };
    if (amount === 0 && (duePaise > 0 || rows.length > 1)) {
      return { ok: false, error: 'Each payment needs an amount.', paidPaise: paid };
    }
    paid += amount;
  }
  if (paid !== duePaise)
    return { ok: false, error: `Payments must add up to ${dueName}.`, paidPaise: paid };
  return { ok: true, paidPaise: paid };
}

/** Change to give back for cash, or null while less than the total was handed over. */
export function cashChange(receivedPaise: Paise | null, duePaise: Paise): Paise | null {
  if (receivedPaise === null || receivedPaise < duePaise) return null;
  return receivedPaise - duePaise;
}

export const voidBillSchema = z.object({
  billId: z.uuid(),
  reason: reasonSchema,
  reopen: z.boolean(),
});

export type VoidBillInput = z.input<typeof voidBillSchema>;

export const VOID_REASONS = [
  'Wrong table',
  'Wrong dishes',
  'Add more dishes',
  'Duplicate bill',
] as const;

// ─── Total orders filters (URL search params) ─────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TotalOrdersView = 'bills' | 'closed_unbilled';

export type TotalOrdersFilters = {
  from?: string;
  to?: string;
  table_id?: string;
  waiter_id?: string;
  order_type?: OrderType;
  payment_status?: PaymentStatus;
  payment_mode?: PaymentMode;
  invoice?: string;
  show_void?: boolean;
  view?: TotalOrdersView;
  page?: number;
};

/** The Type filter in the URL. */
const TYPE_PARAMS: Record<OrderType, string> = { dine_in: 'dine-in', takeaway: 'takeaway' };

/**
 * Filters from the page URL for admin_total_orders, plus a note when the
 * dates had to be changed. Anything malformed is dropped rather than failing
 * the page; a range longer than a year is cut to a year.
 */
export function readTotalOrdersParams(params: SearchParams): {
  filters: TotalOrdersFilters;
  notice: string | null;
} {
  const { range, notice } = readDateRange(params, 'Total orders');
  const filters: TotalOrdersFilters = { ...range };
  const table = firstParam(params, 'table');
  if (table && UUID.test(table)) filters.table_id = table;
  const waiter = firstParam(params, 'waiter');
  if (waiter && UUID.test(waiter)) filters.waiter_id = waiter;
  const type = firstParam(params, 'type');
  if (type === TYPE_PARAMS.dine_in) filters.order_type = 'dine_in';
  if (type === TYPE_PARAMS.takeaway) filters.order_type = 'takeaway';
  const status = firstParam(params, 'payment');
  if (status === 'paid' || status === 'unpaid') filters.payment_status = status;
  const mode = firstParam(params, 'mode');
  if (mode && (Constants.public.Enums.payment_mode as readonly string[]).includes(mode)) {
    filters.payment_mode = mode as PaymentMode;
  }
  const invoice = firstParam(params, 'invoice');
  if (invoice) filters.invoice = invoice.slice(0, 40);
  if (firstParam(params, 'void') === 'hide') filters.show_void = false;
  if (firstParam(params, 'view') === 'closed') filters.view = 'closed_unbilled';
  const page = Number(firstParam(params, 'page'));
  if (Number.isInteger(page) && page > 1 && page <= 10_000) filters.page = page;
  return { filters, notice };
}

export function totalOrdersFilters(params: SearchParams): TotalOrdersFilters {
  return readTotalOrdersParams(params).filters;
}

/** URL params for the current filters, to change one and keep the rest. */
export function filterParams(filters: TotalOrdersFilters): Record<string, string | undefined> {
  return {
    from: filters.from,
    to: filters.to,
    table: filters.table_id,
    waiter: filters.waiter_id,
    type: filters.order_type && TYPE_PARAMS[filters.order_type],
    payment: filters.payment_status,
    mode: filters.payment_mode,
    invoice: filters.invoice,
    void: filters.show_void === false ? 'hide' : undefined,
    view: filters.view === 'closed_unbilled' ? 'closed' : undefined,
  };
}
