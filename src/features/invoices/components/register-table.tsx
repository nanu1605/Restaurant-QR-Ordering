import Link from 'next/link';
import type { ReactNode } from 'react';

import { Money } from '@/components/shared/money';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDate, formatDateTime } from '@/features/platform/platform';

import { CREDIT_REASON_TEXT } from '../pdf/layout';
import { REGISTER_FLAGS, registerFlags, registerStatus, type RegisterDocument } from '../register';
import {
  emailFailed,
  flagLabel,
  REGISTER_FLAG_LABELS,
  registerCopy,
  REGISTER_TOTALS_ID,
  type RegisterFlag,
  type RegisterKind,
  type RegisterRow,
  type RegisterTotals,
} from '../register-list';
import { EmailState } from './invoice-list';
import { SendAgainButton } from './send-again-button';

/**
 * The GST register's documents (docs/DECISIONS.md SA-112, SA-109): a table from medium screens
 * up, a card each on a phone, as Payments lists its payments. Each number downloads the team's
 * copy with a plain download link (the route reads or draws a PDF: nothing a router may prefetch);
 * the status, the email and the flags are words, never colour alone. A failed email can be sent
 * again by those who record money.
 */

const LINK_CLASS =
  'font-medium text-brand tabular-nums underline underline-offset-4 hover:no-underline';

const KIND_TEXT: Record<RegisterKind, string> = {
  invoice: 'Tax invoice',
  credit_note: 'Credit note',
};

function DocumentNumber({ doc }: { doc: RegisterDocument }) {
  const copy = registerCopy(doc);
  return (
    <a href={copy.href} download className={LINK_CLASS} aria-label={copy.label}>
      {doc.number}
    </a>
  );
}

/** What else a number needs: the kind, what a credit note credits, what an invoice replaces. */
function DocumentNotes({ doc }: { doc: RegisterDocument }) {
  if (doc.kind === 'credit_note') {
    return (
      <span className="text-xs text-ink-muted">
        Credit note against {doc.invoiceNumber}: {CREDIT_REASON_TEXT[doc.reason]}
      </span>
    );
  }
  return (
    <span className="flex flex-col text-xs text-ink-muted">
      <span>Tax invoice</span>
      {doc.replacesNumber && <span>Replaces {doc.replacesNumber}</span>}
      {doc.creditedPaise > 0 && (
        <span>
          {doc.creditedPaise >= doc.totalPaise ? 'Credited in full' : 'Partly credited'} (
          <Money paise={doc.creditedPaise} />)
        </span>
      )}
    </span>
  );
}

function RestaurantCell({ row }: { row: RegisterRow }) {
  const { document: doc } = row;
  return (
    <span className="flex flex-col">
      <Link
        href={`/super/restaurants/${doc.restaurantId}/billing`}
        className="font-medium break-words text-brand underline-offset-4 hover:underline"
      >
        {row.restaurantName}
      </Link>
      {doc.recipient.legalName !== row.restaurantName && (
        <span className="text-xs break-words text-ink-muted">{doc.recipient.legalName}</span>
      )}
    </span>
  );
}

function Gstin({ doc }: { doc: RegisterDocument }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {doc.recipient.gstin ? (
        <span className="font-mono text-xs">{doc.recipient.gstin}</span>
      ) : (
        <span>
          B2C<span className="sr-only"> (no GSTIN)</span>
        </span>
      )}
      {doc.recipient.isSez && <Badge variant="outline">SEZ</Badge>}
    </span>
  );
}

function Status({ doc }: { doc: RegisterDocument }) {
  const status = registerStatus(doc);
  return <Badge variant={status === 'Signed' ? 'outline' : 'secondary'}>{status}</Badge>;
}

function Email({ row, canRecord }: { row: RegisterRow; canRecord: boolean }) {
  const failed = emailFailed(row.email);
  return (
    <span className="flex flex-col items-start gap-1 whitespace-normal">
      <EmailState email={row.email} formatTime={formatDateTime} />
      {failed && canRecord && (
        <SendAgainButton
          document={{ id: row.document.id, number: row.document.number }}
          fallbackFocusId={REGISTER_TOTALS_ID}
        />
      )}
      {failed && !canRecord && (
        <span className="text-xs text-ink-muted">
          Sending again needs permission to record money.
        </span>
      )}
    </span>
  );
}

function Flags({ doc }: { doc: RegisterDocument }) {
  const flags = registerFlags(doc);
  if (flags.length === 0) {
    return (
      <span>
        <span aria-hidden>—</span>
        <span className="sr-only">No flags</span>
      </span>
    );
  }
  return (
    <ul className="flex flex-wrap gap-1">
      {flags.map((flag) => (
        <li key={flag}>
          <Badge variant="outline">{flagLabel(flag)}</Badge>
        </li>
      ))}
    </ul>
  );
}

const placeOfSupply = (doc: RegisterDocument) =>
  `${doc.placeOfSupply.name} (${doc.placeOfSupply.code})`;

export function RegisterTable({ rows, canRecord }: { rows: RegisterRow[]; canRecord: boolean }) {
  return (
    <>
      <ul aria-label="Tax invoices and credit notes" className="flex flex-col gap-3 md:hidden">
        {rows.map((row) => (
          <RegisterCard key={row.document.id} row={row} canRecord={canRecord} />
        ))}
      </ul>
      <div className="hidden rounded-lg border border-line bg-surface md:block">
        <Table label="Tax invoices and credit notes">
          <TableHeader>
            <TableRow>
              <TableHead>Number</TableHead>
              <TableHead>Date</TableHead>
              <TableHead>Restaurant</TableHead>
              <TableHead>GSTIN</TableHead>
              <TableHead>Place of supply</TableHead>
              <TableHead className="text-right">Taxable value</TableHead>
              <TableHead className="text-right">CGST</TableHead>
              <TableHead className="text-right">SGST</TableHead>
              <TableHead className="text-right">IGST</TableHead>
              <TableHead className="text-right">Total</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Flags</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => {
              const doc = row.document;
              return (
                <TableRow key={doc.id}>
                  <TableCell className="align-top">
                    <span className="flex flex-col gap-0.5">
                      <DocumentNumber doc={doc} />
                      <DocumentNotes doc={doc} />
                    </span>
                  </TableCell>
                  <TableCell className="align-top">{formatDate(doc.issueDate)}</TableCell>
                  <TableCell className="max-w-56 align-top whitespace-normal">
                    <RestaurantCell row={row} />
                  </TableCell>
                  <TableCell className="align-top">
                    <Gstin doc={doc} />
                  </TableCell>
                  <TableCell className="align-top">{placeOfSupply(doc)}</TableCell>
                  <TableCell className="text-right align-top">
                    <Money paise={doc.taxablePaise} />
                  </TableCell>
                  <TableCell className="text-right align-top">
                    <Money paise={doc.cgstPaise} />
                  </TableCell>
                  <TableCell className="text-right align-top">
                    <Money paise={doc.sgstPaise} />
                  </TableCell>
                  <TableCell className="text-right align-top">
                    <Money paise={doc.igstPaise} />
                  </TableCell>
                  <TableCell className="text-right align-top font-medium">
                    <Money paise={doc.totalPaise} />
                  </TableCell>
                  <TableCell className="align-top">
                    <Status doc={doc} />
                  </TableCell>
                  <TableCell className="min-w-48 align-top">
                    <Email row={row} canRecord={canRecord} />
                  </TableCell>
                  <TableCell className="max-w-56 align-top whitespace-normal">
                    <Flags doc={doc} />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </>
  );
}

/** A document on a phone: the same facts as a table row, stacked. */
function RegisterCard({ row, canRecord }: { row: RegisterRow; canRecord: boolean }) {
  const doc = row.document;
  const facts: [string, ReactNode][] = [
    ['Restaurant', <RestaurantCell key="r" row={row} />],
    ['GSTIN', <Gstin key="g" doc={doc} />],
    ['Place of supply', placeOfSupply(doc)],
    ['Taxable value', <Money key="t" paise={doc.taxablePaise} />],
    ['CGST', <Money key="c" paise={doc.cgstPaise} />],
    ['SGST', <Money key="s" paise={doc.sgstPaise} />],
    ['IGST', <Money key="i" paise={doc.igstPaise} />],
    ['Status', <Status key="st" doc={doc} />],
    ['Email', <Email key="e" row={row} canRecord={canRecord} />],
    ['Flags', <Flags key="f" doc={doc} />],
  ];
  return (
    <li
      aria-label={`${KIND_TEXT[doc.kind]} ${doc.number}`}
      className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-3"
    >
      <div className="flex items-start justify-between gap-3">
        <span className="flex min-w-0 flex-col gap-0.5">
          <DocumentNumber doc={doc} />
          <DocumentNotes doc={doc} />
        </span>
        <p className="flex shrink-0 flex-col items-end">
          <Money paise={doc.totalPaise} className="font-semibold text-ink" />
          <span className="text-xs text-ink-muted">{formatDate(doc.issueDate)}</span>
        </p>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {facts.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-ink-muted">{term}</dt>
            <dd className="min-w-0 break-words text-ink">{value}</dd>
          </div>
        ))}
      </dl>
    </li>
  );
}

/** The totals of every document the filters match, each kind apart (amounts with GST). */
export function RegisterTotalsTable({ totals }: { totals: Record<RegisterKind, RegisterTotals> }) {
  const rows: [RegisterKind, RegisterTotals][] = [
    ['invoice', totals.invoice],
    ['credit_note', totals.credit_note],
  ];
  return (
    <Table label="Totals">
      <TableHeader>
        <TableRow>
          <TableHead>Kind</TableHead>
          <TableHead className="text-right">Count</TableHead>
          <TableHead className="text-right">Taxable value</TableHead>
          <TableHead className="text-right">CGST</TableHead>
          <TableHead className="text-right">SGST</TableHead>
          <TableHead className="text-right">IGST</TableHead>
          <TableHead className="text-right">Total</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(([kind, total]) => (
          <TableRow key={kind}>
            <TableCell>{KIND_TEXT[kind]}s</TableCell>
            <TableCell className="text-right tabular-nums">{total.count}</TableCell>
            <TableCell className="text-right">
              <Money paise={total.taxablePaise} />
            </TableCell>
            <TableCell className="text-right">
              <Money paise={total.cgstPaise} />
            </TableCell>
            <TableCell className="text-right">
              <Money paise={total.sgstPaise} />
            </TableCell>
            <TableCell className="text-right">
              <Money paise={total.igstPaise} />
            </TableCell>
            <TableCell className="text-right font-medium">
              <Money paise={total.totalPaise} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** What each flag means: the words the CA's README gives them. */
export function RegisterFlagLegend() {
  return (
    <details className="rounded-lg border border-line bg-surface p-3 text-sm">
      <summary className="flex min-h-11 cursor-pointer items-center font-medium text-ink md:min-h-9">
        What the flags mean
      </summary>
      <dl className="mt-2 grid gap-x-4 gap-y-1.5 sm:grid-cols-[auto_1fr]">
        {(Object.keys(REGISTER_FLAGS) as RegisterFlag[]).map((flag) => (
          <div key={flag} className="contents">
            <dt className="font-medium text-ink">{REGISTER_FLAG_LABELS[flag]}</dt>
            <dd className="text-ink-muted">
              {REGISTER_FLAGS[flag].charAt(0).toUpperCase() + REGISTER_FLAGS[flag].slice(1)}.
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
