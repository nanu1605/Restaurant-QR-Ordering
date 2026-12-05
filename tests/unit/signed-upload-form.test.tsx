// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { uploadSignedTaxDocument } from '@/features/invoices/actions';
import { SignedUploadForm } from '@/features/invoices/components/signed-upload-form';
import { SIGNED_PDF_MAX_BYTES, SIGNING_BATCH_MAX, signingWait } from '@/features/invoices/signing';
import {
  fileProblem,
  notSentLine,
  selectionProblem,
  uploadLine,
  uploadSummary,
} from '@/features/invoices/upload-checks';
import { actionError, actionOk } from '@/lib/action-result';
import { SIGNED_PDF_MESSAGES } from '@/lib/db-errors';

// Uploading the PDFs signed on the PC (docs/DECISIONS.md SA-108): the browser's checks before any
// call (a batch at most, 1.5 MB a file, no empty file), one call a file, and one line a file with
// its number and how it went, in words.

vi.mock('@/features/invoices/actions', () => ({ uploadSignedTaxDocument: vi.fn() }));

const pdf = (name: string, size = 30_000) => new File([new Uint8Array(size)], name);

const stored = (number: string, emailQueued = true) =>
  actionOk({
    kind: 'invoice' as const,
    id: '0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10',
    number,
    alreadySigned: false,
    emailQueued,
  });

beforeEach(() => {
  vi.mocked(uploadSignedTaxDocument).mockReset();
});

describe('the browser’s checks', () => {
  it('want some files, and at most a batch of them', () => {
    expect(selectionProblem([])).toBe('Choose the signed PDFs to upload.');
    expect(selectionProblem(Array.from({ length: SIGNING_BATCH_MAX }, () => ({ size: 1 })))).toBe(
      null,
    );
    expect(
      selectionProblem(Array.from({ length: SIGNING_BATCH_MAX + 1 }, () => ({ size: 1 }))),
    ).toBe('Choose at most 50 files: upload one batch at a time.');
  });

  it('send no empty file and none over 1.5 MB', () => {
    expect(fileProblem({ size: 0 })).toBe(
      'This file is empty. Upload the signed PDF the signing tool saved.',
    );
    expect(fileProblem({ size: SIGNED_PDF_MAX_BYTES })).toBeNull();
    expect(fileProblem({ size: SIGNED_PDF_MAX_BYTES + 1 })).toBe(SIGNED_PDF_MESSAGES.too_large);
  });
});

describe('a file’s line', () => {
  it('names the document stored, and its email queued', () => {
    expect(uploadLine('MM-2026-27-00001_signed.pdf', stored('MM/2026-27/00001'))).toEqual({
      name: 'MM/2026-27/00001',
      outcome: 'stored',
      text: 'Stored, email queued.',
    });
    expect(uploadLine('x.pdf', stored('CN/2026-27/00002', false)).text).toBe('Stored.');
  });

  it('says a file uploaded before changed nothing', () => {
    const again = actionOk({
      kind: 'invoice' as const,
      id: '0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10',
      number: 'MM/2026-27/00001',
      alreadySigned: true,
      emailQueued: false,
    });
    expect(uploadLine('MM-2026-27-00001.pdf', again)).toEqual({
      name: 'MM/2026-27/00001',
      outcome: 'already',
      text: 'This file was uploaded before: nothing changed.',
    });
  });

  it('gives a refusal in the server’s words, by the number in the name or else the name', () => {
    expect(
      uploadLine('MM-2026-27-00003.pdf', actionError(SIGNED_PDF_MESSAGES.no_signature!)),
    ).toEqual({
      name: 'MM/2026-27/00003',
      outcome: 'refused',
      text: SIGNED_PDF_MESSAGES.no_signature,
    });
    expect(notSentLine('scan.pdf', 'Too big')).toEqual({
      name: 'scan.pdf',
      outcome: 'not_sent',
      text: 'Too big',
    });
  });

  it('adds up to a summary', () => {
    expect(
      uploadSummary([
        { name: 'a', outcome: 'stored', text: '' },
        { name: 'b', outcome: 'refused', text: '' },
        { name: 'c', outcome: 'stored', text: '' },
        { name: 'd', outcome: 'not_sent', text: '' },
      ]),
    ).toBe('2 stored, 1 refused, 1 not uploaded');
  });
});

describe('how long a document has waited', () => {
  const now = new Date('2026-12-05T10:00:00Z');

  it('is whole days, overdue after two', () => {
    expect(signingWait('2026-12-05T09:00:00Z', now)).toEqual({ days: 0, overdue: false });
    expect(signingWait('2026-12-03T10:00:00Z', now)).toEqual({ days: 2, overdue: false });
    expect(signingWait('2026-12-03T09:59:59Z', now)).toEqual({ days: 2, overdue: true });
    expect(signingWait('2026-11-25T10:00:00Z', now)).toEqual({ days: 10, overdue: true });
    expect(signingWait('2026-12-06T10:00:00Z', now)).toEqual({ days: 0, overdue: false });
  });
});

function choose(files: File[]) {
  const input = screen.getByLabelText('Signed PDFs');
  fireEvent.change(input, { target: { files } });
  return input;
}

const upload = () => fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

describe('the form', () => {
  it('asks for files before any call', async () => {
    render(<SignedUploadForm />);
    upload();
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose the signed PDFs to upload.');
    expect(screen.getByLabelText('Signed PDFs')).toHaveAttribute('aria-invalid', 'true');
    expect(uploadSignedTaxDocument).not.toHaveBeenCalled();
  });

  it('takes several PDFs at once', () => {
    render(<SignedUploadForm />);
    const input = screen.getByLabelText('Signed PDFs');
    expect(input).toHaveAttribute('type', 'file');
    expect(input).toHaveAttribute('multiple');
    expect(input).toHaveAttribute('accept', '.pdf,application/pdf');
  });

  it('refuses more than a batch without sending one', async () => {
    render(<SignedUploadForm />);
    choose(Array.from({ length: SIGNING_BATCH_MAX + 1 }, (_, i) => pdf(`MM-2026-27-${i}.pdf`)));
    upload();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Choose at most 50 files: upload one batch at a time.',
    );
    expect(uploadSignedTaxDocument).not.toHaveBeenCalled();
  });

  it('sends each file on its own, skips one too large, and gives a line each', async () => {
    vi.mocked(uploadSignedTaxDocument)
      .mockResolvedValueOnce(stored('MM/2026-27/00001'))
      .mockResolvedValueOnce(actionError(SIGNED_PDF_MESSAGES.signature_box!));
    render(<SignedUploadForm />);
    const files = [
      pdf('MM-2026-27-00001.pdf'),
      pdf('MM-2026-27-00002.pdf', SIGNED_PDF_MAX_BYTES + 1),
      pdf('MM-2026-27-00003_signed.pdf'),
    ];
    choose(files);
    upload();

    const list = await screen.findByRole('list', { name: 'Uploaded files' });
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(3));
    expect(uploadSignedTaxDocument).toHaveBeenCalledTimes(2);
    const sent = vi.mocked(uploadSignedTaxDocument).mock.calls.map(([form]) => form.get('file'));
    expect(sent).toEqual([files[0], files[2]]);

    const [first, second, third] = within(list).getAllByRole('listitem');
    expect(first).toHaveTextContent('MM/2026-27/00001StoredStored, email queued.');
    expect(second).toHaveTextContent(
      `MM/2026-27/00002Not uploaded${SIGNED_PDF_MESSAGES.too_large}`,
    );
    expect(third).toHaveTextContent(`MM/2026-27/00003Refused${SIGNED_PDF_MESSAGES.signature_box}`);
    expect(await screen.findByText('1 stored, 1 refused, 1 not uploaded.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled();
  });

  it('says which file didn’t reach the server, and goes on with the rest', async () => {
    vi.mocked(uploadSignedTaxDocument)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(stored('CN/2026-27/00004'));
    render(<SignedUploadForm />);
    choose([pdf('signed-by-tool.pdf'), pdf('CN-2026-27-00004.pdf')]);
    upload();

    const list = await screen.findByRole('list', { name: 'Uploaded files' });
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2));
    const [first, second] = within(list).getAllByRole('listitem');
    expect(first).toHaveTextContent(
      'signed-by-tool.pdfRefusedThe upload didn’t reach MenuMesh. Check the connection, then upload this file again.',
    );
    expect(second).toHaveTextContent('CN/2026-27/00004Stored');
  });

  it('shows how far it is while it uploads, and takes no second click', async () => {
    let finish: (value: Awaited<ReturnType<typeof uploadSignedTaxDocument>>) => void = () => {};
    vi.mocked(uploadSignedTaxDocument).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(<SignedUploadForm />);
    choose([pdf('MM-2026-27-00005.pdf')]);
    upload();
    const busy = await screen.findByRole('button', { name: 'Uploading 1 of 1…' });
    expect(busy).toBeDisabled();
    expect(screen.getByLabelText('Signed PDFs')).toBeDisabled();
    finish(stored('MM/2026-27/00005'));
    expect(await screen.findByRole('button', { name: 'Upload' })).toBeEnabled();
    expect(uploadSignedTaxDocument).toHaveBeenCalledTimes(1);
  });
});
