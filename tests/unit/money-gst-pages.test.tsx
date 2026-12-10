// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PendingPage from '@/app/super/(panel)/money/pending/page';
import SigningPage from '@/app/super/(panel)/money/signing/page';
import { parsePendingDocuments } from '@/features/invoices/pending-documents';
import { getInvoiceSettings, listPendingTaxDocuments } from '@/features/invoices/queries';
import type { DocumentsToSign } from '@/features/invoices/signing-batch';
import { listDocumentsToSign } from '@/features/invoices/signing-batch';
import type { InvoiceSettings, InvoiceSigningMode } from '@/features/invoices/supplier';
import { hasPlatformPermission, requirePlatformPermission } from '@/lib/auth/guards';

// The To sign and Pending and held pages in the Money group (docs/DECISIONS.md SA-108, SA-101,
// SA-110), drawn as the server draws them, with their reads and guards faked: what each signing
// mode says, the batch and the upload only with money.record, the empty states, and each list's
// columns and words.

vi.mock('@/lib/auth/guards', () => ({
  requirePlatformPermission: vi.fn(),
  hasPlatformPermission: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }));
vi.mock('@/features/invoices/queries', () => ({
  getInvoiceSettings: vi.fn(),
  listPendingTaxDocuments: vi.fn(),
}));
vi.mock('@/features/invoices/signing-batch', () => ({ listDocumentsToSign: vi.fn() }));
vi.mock('@/features/invoices/actions', () => ({ uploadSignedTaxDocument: vi.fn() }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const NOW = new Date('2026-12-05T06:00:00Z');
const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.mocked(requirePlatformPermission).mockReset();
  vi.mocked(hasPlatformPermission).mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── To sign ───────────────────────────────────────────────────────────────────

function signing(mode: InvoiceSigningMode) {
  vi.mocked(getInvoiceSettings).mockResolvedValue({ signing: mode } as InvoiceSettings);
}

const WAITING: DocumentsToSign = {
  waiting: 2,
  oldestIssuedAt: ago(60 * HOUR),
  documents: [
    {
      kind: 'invoice',
      id: '6f1d2c3b-4a59-4e8f-9b7a-0c1d2e3f4a51',
      number: 'MM/2026-27/00041',
      issueDate: '2026-12-02',
      issuedAt: ago(60 * HOUR),
      totalPaise: 106082,
      unsigned: { size: 41000, sha256: 'a'.repeat(64) },
    },
    {
      kind: 'credit_note',
      id: '6f1d2c3b-4a59-4e8f-9b7a-0c1d2e3f4a52',
      number: 'CN/2026-27/00009',
      issueDate: '2026-12-05',
      issuedAt: ago(HOUR),
      totalPaise: 30000,
      unsigned: null,
    },
  ],
};
const NONE_WAITING: DocumentsToSign = { waiting: 0, oldestIssuedAt: null, documents: [] };

async function toSign(waiting: DocumentsToSign) {
  vi.mocked(listDocumentsToSign).mockResolvedValue(waiting);
  render(await SigningPage());
}

describe('To sign', () => {
  it('lists what waits, the oldest and whether it is late, with the batch and the upload', async () => {
    signing('pc_batch');
    await toSign(WAITING);
    expect(requirePlatformPermission).toHaveBeenCalledWith('money.view');
    expect(screen.getByText(/New documents wait here until the director signs them/)).toBeVisible();
    expect(
      screen.getByRole('heading', { name: '2 documents wait to be signed' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/The oldest was issued .*, 2 days ago\./)).toBeInTheDocument();
    // Late, in words: past 2 days.
    expect(screen.getAllByText('Overdue').length).toBeGreaterThan(0);

    const batch = screen.getByRole('link', { name: 'Download batch' });
    expect(batch).toHaveAttribute('href', '/super/money/signing/batch');
    expect(batch).toHaveAttribute('download');
    expect(screen.getByRole('form', { name: 'Upload signed PDFs' })).toBeInTheDocument();

    const table = screen.getByRole('table', { name: 'Waiting to be signed' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((head) => head.textContent),
    ).toEqual(['Number', 'Kind', 'Issued', 'Waiting', 'Total', 'Unsigned PDF']);
    const first = within(table).getByRole('link', {
      name: 'Download tax invoice MM/2026-27/00041 (unsigned PDF)',
    });
    expect(first).toHaveAttribute(
      'href',
      '/super/money/documents/6f1d2c3b-4a59-4e8f-9b7a-0c1d2e3f4a51?variant=unsigned',
    );
    expect(first).toHaveAttribute('download');
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('2 daysOverdue');
    expect(rows[1]).toHaveTextContent('Ready');
    expect(rows[2]).toHaveTextContent('Credit note');
    expect(rows[2]).toHaveTextContent('Under a day');
    expect(rows[2]).toHaveTextContent('Drawn when downloaded');
  });

  it('offers no batch when nothing waits, and keeps the upload for the lines just written', async () => {
    signing('pc_batch');
    await toSign(NONE_WAITING);
    expect(screen.getByText('Nothing to sign')).toBeInTheDocument();
    expect(
      screen.getByText('Every document is signed. New ones appear here as they are issued.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download batch' })).toBeNull();
    expect(screen.getByText('Nothing to download: every document is signed.')).toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'Upload signed PDFs' })).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Waiting to be signed' })).toBeNull();
  });

  it('says why a member who only sees money can neither download nor upload', async () => {
    signing('pc_batch');
    vi.mocked(hasPlatformPermission).mockResolvedValue(false);
    await toSign(WAITING);
    expect(
      screen.getByText(
        'Downloading a batch and uploading signed PDFs need permission to record money.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download batch' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Upload signed PDFs' })).toBeNull();
    // The list is still theirs to see.
    expect(screen.getByRole('table', { name: 'Waiting to be signed' })).toBeInTheDocument();
  });

  it('says what each other mode means, and still signs what PC batches left', async () => {
    signing('none');
    await toSign(WAITING);
    expect(screen.getByText(/Signing is off: each document’s unsigned PDF/)).toBeInTheDocument();
    expect(
      screen.getByText(/Documents issued while PC batches were chosen still wait/),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download batch' })).toBeInTheDocument();
  });

  it('has no batch to sign in a mode that isn’t PC batches when nothing is left', async () => {
    signing('remote');
    await toSign(NONE_WAITING);
    expect(screen.getByText(/to be signed by a signing service, but none is set up/)).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Sign a batch' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Upload signed PDFs' })).toBeNull();
  });

  it('says nothing waits with the signature image, and still signs what PC batches left', async () => {
    signing('image');
    await toSign(NONE_WAITING);
    expect(screen.getByText('Signed with the director’s signature image (no DSC).')).toBeVisible();
    expect(
      screen.getByText(
        /New documents are signed with the director’s signature image as their PDFs are drawn, and go to their restaurants at once: none waits here\./,
      ),
    ).toBeVisible();
    expect(screen.getByText('Nothing to sign')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Sign a batch' })).toBeNull();
    cleanup();

    signing('image');
    await toSign(WAITING);
    expect(
      screen.getByText(/Documents issued while PC batches were chosen still wait/),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download batch' })).toBeInTheDocument();
  });
});

// ─── Pending and held ──────────────────────────────────────────────────────────

const RESTAURANT = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';

function row(over: Record<string, unknown>) {
  return {
    pending_id: null,
    payment_id: '0b3f6c1e-2d4a-4c5b-8e9f-1a2b3c4d5e61',
    refund_id: null,
    restaurant_id: RESTAURANT,
    restaurant_name: 'Sample Kitchen',
    restaurant_slug: 'sample-kitchen',
    payment: {
      amount_paise: 106082,
      source: 'manual',
      manual_mode: 'upi',
      razorpay_payment_id: null,
      paid_at: ago(5 * HOUR),
    },
    refund: null,
    invoice_number: null,
    error: null,
    hold: null,
    attempts: null,
    since: ago(5 * HOUR),
    last_attempt_at: null,
    next_attempt_at: null,
    ...over,
  };
}

function pending(list: string, rows: Record<string, unknown>[]) {
  vi.mocked(listPendingTaxDocuments).mockResolvedValue(
    parsePendingDocuments({
      list,
      page: 1,
      page_size: 50,
      total: rows.length,
      counts: { invoices: 2, credit_notes: 0, held: 1, refunds: 0 },
      rows,
    }),
  );
}

async function pendingPage(params: Record<string, string>) {
  render(
    await PendingPage({
      params: Promise.resolve({}),
      searchParams: Promise.resolve(params),
    } as Parameters<typeof PendingPage>[0]),
  );
}

describe('Pending and held', () => {
  it('says who acts on what, and lists the invoices not issued with their tries', async () => {
    pending('invoices', [
      row({ since: ago(6 * HOUR) }),
      row({
        pending_id: '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e62',
        payment_id: '0b3f6c1e-2d4a-4c5b-8e9f-1a2b3c4d5e62',
        error: 'SERIES_FULL (MM/2026-27)',
        attempts: 2,
        last_attempt_at: ago(HOUR),
        next_attempt_at: ago(-HOUR),
      }),
    ]);
    await pendingPage({});
    expect(requirePlatformPermission).toHaveBeenCalledWith('money.view');
    expect(
      screen.getByText(
        /Read-only: invoices and credit notes waiting are tried again by the tax documents job; held credit notes are for the CA; anything nothing tries again is for the developer\./,
      ),
    ).toBeInTheDocument();
    const tabs = screen.getByRole('navigation', { name: 'Pending and held' });
    expect(within(tabs).getByRole('link', { name: 'Invoices not issued (2)' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(tabs).getByRole('link', { name: 'Credit notes held (1)' })).toHaveAttribute(
      'href',
      '/super/money/pending?list=held',
    );

    const table = screen.getByRole('table', { name: 'Invoices not issued' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((head) => head.textContent),
    ).toEqual(['Restaurant', 'Payment', 'Why', 'Tries', 'Waiting since', 'Next try']);
    const [, lost, waiting] = within(table).getAllByRole('row');
    expect(lost).toHaveTextContent('Nothing will try it again: ask the developer.');
    expect(lost).toHaveTextContent('Not queued');
    expect(waiting).toHaveTextContent(
      'The MM/2026-27 series has used all 99,999 numbers. Contact the developer to add a series.',
    );
    // A code is never shown alone.
    expect(waiting).not.toHaveTextContent('SERIES_FULL');
    expect(within(waiting).getByRole('link', { name: 'Sample Kitchen' })).toHaveAttribute(
      'href',
      `/super/restaurants/${RESTAURANT}/billing#section-payments`,
    );
  });

  it('lists credit notes held for the CA, never tried again', async () => {
    pending('held', [
      row({
        pending_id: '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e63',
        refund_id: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a81',
        refund: {
          amount_paise: 5000,
          source: 'manual',
          manual_mode: 'upi',
          razorpay_refund_id: null,
          refunded_at: ago(2 * HOUR),
        },
        error: 'NO_TAX_INVOICE',
        hold: 'no_tax_invoice',
        attempts: 1,
      }),
    ]);
    await pendingPage({ list: 'held' });
    const table = screen.getByRole('table', { name: 'Credit notes held' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((head) => head.textContent),
    ).toEqual(['Restaurant', 'Refund', 'Against invoice', 'Why it is held', 'Waiting since']);
    const held = within(table).getAllByRole('row')[1]!;
    expect(held).toHaveTextContent('None: invoiced by hand (MMH)');
    expect(held).toHaveTextContent(
      'Paid before GST invoices began, so there is no MM invoice to credit. Ask the CA.',
    );
    expect(screen.getByText(/Nothing tries them again: ask the CA/)).toBeInTheDocument();
  });

  it('says when a list is empty', async () => {
    pending('credit_notes', []);
    await pendingPage({ list: 'credit_notes' });
    expect(screen.getByText('No credit notes waiting')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
