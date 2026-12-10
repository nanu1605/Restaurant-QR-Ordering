import { Download, FileSignature } from 'lucide-react';
import type { Metadata } from 'next';

import { EmptyState } from '@/components/shared/empty-state';
import { Money } from '@/components/shared/money';
import { PageHeader } from '@/components/shared/page-header';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { SignedUploadForm } from '@/features/invoices/components/signed-upload-form';
import { getInvoiceSettings } from '@/features/invoices/queries';
import { teamDocumentHref } from '@/features/invoices/restaurant-documents';
import { listDocumentsToSign } from '@/features/invoices/signing-batch';
import { SIGNING_BATCH_MAX, SIGNING_OVERDUE_DAYS, signingWait } from '@/features/invoices/signing';
import { INVOICE_SIGNING_LABELS, type InvoiceSigningMode } from '@/features/invoices/supplier';
import { Section } from '@/features/platform/components/restaurant-sections';
import { formatDate, formatDateTime } from '@/features/platform/platform';
import { hasPlatformPermission, requirePlatformPermission } from '@/lib/auth/guards';
import { createClient } from '@/lib/supabase/server';

export const metadata: Metadata = {
  title: 'To sign',
};

/** The list shows this many of those waiting, oldest first. */
const LIST_LIMIT = 100;

const KIND_TEXT = { invoice: 'Tax invoice', credit_note: 'Credit note' } as const;

const days = (n: number) => (n === 0 ? 'Under a day' : `${n} ${n === 1 ? 'day' : 'days'}`);

/** What signing is set to, and what that means here. */
const MODE_TEXT: Record<InvoiceSigningMode, string> = {
  pc_batch:
    'New documents wait here until the director signs them on the PC with the DSC on its USB token. Each goes to its restaurant, and its email is sent, once its signed PDF is uploaded.',
  image:
    'New documents are signed with the director’s signature image as their PDFs are drawn, and go to their restaurants at once: none waits here.',
  remote:
    'New documents are to be signed by a signing service, but none is set up yet: they wait unsigned, and their emails don’t go. Choose PC batches in Platform settings.',
  none: 'Signing is off: each document’s unsigned PDF is the copy its restaurant receives, emailed once it is drawn. This is for local testing only.',
};

/**
 * Signing on the PC (docs/DECISIONS.md SA-108; the owner's choice of 4 Dec 2026): what waits, the
 * oldest and whether signing is late (2 days; Rule 47's 30 days is the outer limit), the batch to
 * download, the signed PDFs to upload, and the list of documents waiting. Seeing it needs
 * money.view; downloading a batch and uploading need money.record.
 */
export default async function SigningPage() {
  await requirePlatformPermission('money.view');
  const [waiting, settings, canRecord] = await Promise.all([
    listDocumentsToSign(await createClient(), LIST_LIMIT),
    getInvoiceSettings(),
    hasPlatformPermission('money.record'),
  ]);
  const now = new Date();
  const oldest = waiting.oldestIssuedAt ? signingWait(waiting.oldestIssuedAt, now) : null;
  const batchMode = settings.signing === 'pc_batch';

  return (
    <>
      <PageHeader
        title="To sign"
        description="Tax invoices and credit notes waiting for the director’s digital signature (DSC)."
      />

      <Section title="Signing">
        <p className="text-sm text-ink">
          <span className="font-medium">{INVOICE_SIGNING_LABELS[settings.signing]}.</span>{' '}
          {MODE_TEXT[settings.signing]}
        </p>
        {!batchMode && waiting.waiting > 0 && (
          <p className="text-sm text-ink">
            Documents issued while PC batches were chosen still wait for their signature: sign them
            below.
          </p>
        )}
      </Section>

      {waiting.waiting === 0 ? (
        <EmptyState
          icon={FileSignature}
          title="Nothing to sign"
          description={
            batchMode
              ? 'Every document is signed. New ones appear here as they are issued.'
              : undefined
          }
        />
      ) : (
        <section
          aria-labelledby="signing-waiting"
          className="flex flex-col gap-1 rounded-lg border border-line bg-surface p-4"
        >
          <h2 id="signing-waiting" className="text-lg font-semibold text-ink tabular-nums">
            {waiting.waiting} {waiting.waiting === 1 ? 'document waits' : 'documents wait'} to be
            signed
          </h2>
          {waiting.oldestIssuedAt && oldest && (
            <p className="flex flex-wrap items-center gap-2 text-sm text-ink-muted">
              <span>
                The oldest was issued {formatDateTime(waiting.oldestIssuedAt)},{' '}
                {days(oldest.days).toLowerCase()} ago.
              </span>
              {oldest.overdue && <Badge variant="destructive">Overdue</Badge>}
            </p>
          )}
          <p className="text-sm text-ink-muted">
            Sign each within {SIGNING_OVERDUE_DAYS} days of its issue. Rule 47’s 30 days is the
            outer limit.
          </p>
        </section>
      )}

      {/* With PC batches it stays, nothing left or not: each upload refreshes the page, and the
          last one empties the list, while its lines are still to be read. */}
      {(batchMode || waiting.waiting > 0) && (
        <Section title="Sign a batch">
          {canRecord ? (
            <ol className="flex list-decimal flex-col gap-4 pl-5 text-sm text-ink">
              <li className="flex flex-col gap-2">
                <span>
                  Download the next batch: the oldest {SIGNING_BATCH_MAX} waiting, as a ZIP of their
                  unsigned PDFs with a list of them (manifest.csv).
                </span>
                {/* Only while something waits: with nothing to batch, the route can only answer
                    an error, which a download link shows as a failed download, not in words. */}
                {waiting.waiting > 0 ? (
                  <a
                    href="/super/money/signing/batch"
                    download
                    className={buttonVariants({
                      variant: 'outline',
                      size: 'touch',
                      className: 'w-fit',
                    })}
                  >
                    <Download aria-hidden />
                    Download batch
                  </a>
                ) : (
                  <span className="text-ink-muted">
                    Nothing to download: every document is signed.
                  </span>
                )}
              </li>
              <li>
                Unzip it into a folder directly under your user profile, not in Desktop or Documents
                (they sync to OneDrive). Sign each PDF with the DSC in append mode, the visible
                signature in the box above “Authorised signatory”, adding nothing after signing.
                Keep the file names.
              </li>
              <li className="flex flex-col gap-2">
                <span>Upload the signed PDFs. Then delete the batch’s files from the PC.</span>
                <SignedUploadForm />
              </li>
            </ol>
          ) : (
            <p className="text-sm text-ink-muted">
              Downloading a batch and uploading signed PDFs need permission to record money.
            </p>
          )}
        </Section>
      )}

      {waiting.waiting > 0 && (
        <Section title="Waiting">
          <p className="text-sm text-ink-muted">
            Oldest first: the next batch holds the first {SIGNING_BATCH_MAX}.
            {waiting.waiting > waiting.documents.length &&
              ` Showing the oldest ${waiting.documents.length} of ${waiting.waiting}.`}
          </p>
          <Table label="Waiting to be signed">
            <TableHeader>
              <TableRow>
                <TableHead>Number</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Issued</TableHead>
                <TableHead>Waiting</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead>Unsigned PDF</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {waiting.documents.map((doc) => {
                const wait = signingWait(doc.issuedAt, now);
                return (
                  <TableRow key={doc.id}>
                    <TableCell>
                      <a
                        href={teamDocumentHref(doc.id, 'unsigned')}
                        download
                        className="font-medium text-brand tabular-nums underline underline-offset-4 hover:no-underline"
                        aria-label={`Download ${KIND_TEXT[doc.kind].toLowerCase()} ${doc.number} (unsigned PDF)`}
                      >
                        {doc.number}
                      </a>
                    </TableCell>
                    <TableCell>{KIND_TEXT[doc.kind]}</TableCell>
                    <TableCell>{formatDate(doc.issueDate)}</TableCell>
                    <TableCell>
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        {days(wait.days)}
                        {wait.overdue && <Badge variant="destructive">Overdue</Badge>}
                      </span>
                    </TableCell>
                    <TableCell className="text-right">
                      <Money paise={doc.totalPaise} />
                    </TableCell>
                    <TableCell>{doc.unsigned ? 'Ready' : 'Drawn when downloaded'}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Section>
      )}
    </>
  );
}
