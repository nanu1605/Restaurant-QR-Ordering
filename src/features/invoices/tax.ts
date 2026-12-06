import { splitGst } from '@/features/subscriptions/gst';

/**
 * How a tax invoice splits an amount paid, GST included (docs/DECISIONS.md SA-104; the plan's
 * section B). The taxable value is the payment's own base, T × 10000 / 11800 rounded half up
 * (splitGst); the GST is the rest. Within the supplier's state, and never for an SEZ unit or
 * developer, CGST is half the GST rounded down and SGST the remainder; otherwise all of it is
 * IGST. The parts always add up to what was paid, and each only grows with the amount, so a credit
 * note can take the split of the refunds so far less the split of those before it
 * (creditNoteSplit). The database's private.tax_split is the source of truth; this copy is for
 * previews, and tests/unit/tax-split.test.ts runs the cases pgTAP 520 runs
 * (tests/unit/credit-notes.test.ts those of 697).
 */

export type TaxSplit = {
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
};

export function taxSplit(totalPaise: number, intra: boolean): TaxSplit {
  if (!Number.isSafeInteger(totalPaise) || totalPaise < 0) {
    throw new RangeError(`Not an amount in paise: ${totalPaise}`);
  }
  const { basePaise: taxablePaise, gstPaise } = splitGst(totalPaise);
  if (!intra) return { taxablePaise, cgstPaise: 0, sgstPaise: 0, igstPaise: gstPaise };
  const cgstPaise = Math.floor(gstPaise / 2);
  return { taxablePaise, cgstPaise, sgstPaise: gstPaise - cgstPaise, igstPaise: 0 };
}

/**
 * What a credit note credits for a refund (docs/DECISIONS.md SA-110; the plan's issue 10): the
 * split of everything refunded against the invoice so far, this refund included, less the split
 * of what was refunded before it. Each part of the split only grows with the amount, so no part is
 * ever below nothing, each note totals its refund, and refunds of the whole payment credit exactly
 * its invoice; within one note CGST and SGST may differ by a paisa. The database's
 * private.issue_credit_note is the source of truth; this copy is for previews.
 */
export function creditNoteSplit(
  creditedBeforePaise: number,
  refundPaise: number,
  intra: boolean,
): TaxSplit {
  if (!Number.isSafeInteger(refundPaise) || refundPaise < 0) {
    throw new RangeError(`Not a refund in paise: ${refundPaise}`);
  }
  const before = taxSplit(creditedBeforePaise, intra);
  const after = taxSplit(creditedBeforePaise + refundPaise, intra);
  return {
    taxablePaise: after.taxablePaise - before.taxablePaise,
    cgstPaise: after.cgstPaise - before.cgstPaise,
    sgstPaise: after.sgstPaise - before.sgstPaise,
    igstPaise: after.igstPaise - before.igstPaise,
  };
}

/** The credit notes a run of refunds against one invoice gets, in the order they came. */
export function creditNoteSplits(refundsPaise: readonly number[], intra: boolean): TaxSplit[] {
  let credited = 0;
  return refundsPaise.map((refund) => {
    const note = creditNoteSplit(credited, refund, intra);
    credited += refund;
    return note;
  });
}

/** The recipient as far as the tax goes: its GSTIN, else its state, and whether it is an SEZ. */
export type TaxRecipient = { gstin: string | null; stateCode: string; isSez: boolean };

/**
 * The place of supply (IGST Act s.12(2)): the state in the GSTIN, else the state of the billing
 * address, else the supplier's (no details at all).
 */
export function placeOfSupply(recipient: TaxRecipient | null, supplierStateCode: string): string {
  return recipient?.gstin?.slice(0, 2) || recipient?.stateCode || supplierStateCode;
}

/** CGST and SGST, rather than IGST: supplied within the supplier's state, and not to an SEZ. */
export function isIntraState(recipient: TaxRecipient | null, supplierStateCode: string): boolean {
  return placeOfSupply(recipient, supplierStateCode) === supplierStateCode && !recipient?.isSez;
}
