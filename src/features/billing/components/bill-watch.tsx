'use client';

import { useBillChanges } from '../use-billing';

/** Keeps the bill page current while it is open: it shows nothing itself. */
export function BillWatch(props: { billId: string; updatedAt: string }) {
  useBillChanges(props.billId, props.updatedAt);
  return null;
}
