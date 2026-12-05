// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sendTaxDocumentAgain } from '@/features/invoices/actions';
import { RegisterFilterForm } from '@/features/invoices/components/register-filters';
import {
  RegisterFlagLegend,
  RegisterTable,
  RegisterTotalsTable,
} from '@/features/invoices/components/register-table';
import {
  parseRegisterList,
  readRegisterFilters,
  REGISTER_TOTALS_ID,
  registerMonths,
} from '@/features/invoices/register-list';
import { actionError, actionOk } from '@/lib/action-result';

import { decemberRegisterRows, REGISTER_RESTAURANT, registerId } from './tax-document-fixtures';

// The GST register page's parts (docs/DECISIONS.md SA-112, SA-109): its filters, the documents
// with their downloads, status, email and flags, sending a failed email again, and the totals.

vi.mock('@/features/invoices/actions', () => ({ sendTaxDocumentAgain: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('next/form', () => ({
  default: ({ action, children, ...rest }: { action: string; children: ReactNode }) => (
    <form action={action} {...rest}>
      {children}
    </form>
  ),
}));

const TODAY = '2026-12-05';

beforeEach(() => {
  vi.mocked(sendTaxDocumentAgain).mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe('the filters', () => {
  const months = registerMonths('2026-10-17', TODAY);

  it('offer the months GST invoices were issued in, every month, the kinds and a search', () => {
    render(<RegisterFilterForm filters={readRegisterFilters({}, TODAY)} months={months} />);
    const form = screen.getByRole('search', { name: 'GST register' });
    expect(form).toHaveAttribute('action', '/super/money/register');
    const month = within(form).getByLabelText('Month');
    expect(
      within(month)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['December 2026', 'November 2026', 'October 2026', 'Every month']);
    expect(month).toHaveValue('2026-12');
    const kind = within(form).getByLabelText('Kind');
    expect(
      within(kind)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Tax invoices and credit notes', 'Tax invoices', 'Credit notes']);
    expect(kind).toHaveValue('');
    expect(within(form).getByLabelText('Search')).toHaveAttribute(
      'placeholder',
      'Number, restaurant or GSTIN',
    );
    expect(within(form).getByLabelText('Only documents whose email failed')).not.toBeChecked();
    expect(within(form).getByRole('link', { name: 'Clear' })).toHaveAttribute(
      'href',
      '/super/money/register',
    );
  });

  it('show the filters asked for', () => {
    const filters = readRegisterFilters(
      { month: 'all', kind: 'credit_note', q: 'Sample', email: 'failing' },
      TODAY,
    );
    render(<RegisterFilterForm filters={filters} months={months} />);
    expect(screen.getByLabelText('Month')).toHaveValue('all');
    expect(screen.getByLabelText('Kind')).toHaveValue('credit_note');
    expect(screen.getByLabelText('Search')).toHaveValue('Sample');
    expect(screen.getByLabelText('Only documents whose email failed')).toBeChecked();
    expect(screen.getByLabelText('Only documents whose email failed')).toHaveAttribute(
      'name',
      'email',
    );
  });
});

// The worked December, its first document signed and emailed, the second's email failed.
function rows() {
  const documents = decemberRegisterRows();
  return parseRegisterList(
    {
      page: 1,
      page_size: 50,
      total: documents.length,
      totals: {
        invoice: {
          count: 0,
          taxable_paise: 0,
          cgst_paise: 0,
          sgst_paise: 0,
          igst_paise: 0,
          total_paise: 0,
        },
        credit_note: {
          count: 0,
          taxable_paise: 0,
          cgst_paise: 0,
          sgst_paise: 0,
          igst_paise: 0,
          total_paise: 0,
        },
      },
      rows: documents.map((document, index) => ({
        document,
        restaurant_name: index === 0 ? 'Sample Kitchen' : `Sample Restaurant ${index}`,
        restaurant_slug: `sample-${index}`,
        email:
          index === 0
            ? {
                status: 'sent',
                next_attempt_at: null,
                last_error: null,
                sent_at: '2026-12-01T05:00:00Z',
              }
            : index === 1
              ? {
                  status: 'refused',
                  next_attempt_at: null,
                  last_error: 'Resend refused it (422 validation_error)',
                  sent_at: null,
                }
              : null,
      })),
    },
    new Date('2026-12-05T10:00:00Z'),
  ).rows;
}

const table = () => screen.getByRole('table', { name: 'Tax invoices and credit notes' });
const rowOf = (number: string) =>
  within(table())
    .getAllByRole('row')
    .find((row) => row.textContent?.includes(number))!;

describe('the documents', () => {
  it('have a column for each part the CA reads', () => {
    render(<RegisterTable rows={rows()} canRecord />);
    expect(
      within(table())
        .getAllByRole('columnheader')
        .map((head) => head.textContent),
    ).toEqual([
      'Number',
      'Date',
      'Restaurant',
      'GSTIN',
      'Place of supply',
      'Taxable value',
      'CGST',
      'SGST',
      'IGST',
      'Total',
      'Status',
      'Email',
      'Flags',
    ]);
  });

  it('download their copy with a plain download link, never a prefetching one', () => {
    render(<RegisterTable rows={rows()} canRecord />);
    const signed = within(rowOf('MM/2026-27/00011')).getByRole('link', {
      name: 'Download tax invoice MM/2026-27/00011 (PDF)',
    });
    expect(signed).toHaveAttribute(
      'href',
      `/super/money/documents/${registerId(11)}?variant=signed`,
    );
    expect(signed).toHaveAttribute('download');
    const unsigned = within(rowOf('MM/2026-27/00012')).getByRole('link', {
      name: 'Download tax invoice MM/2026-27/00012 (unsigned PDF)',
    });
    expect(unsigned).toHaveAttribute(
      'href',
      `/super/money/documents/${registerId(12)}?variant=unsigned`,
    );
    expect(unsigned).toHaveAttribute('download');
  });

  it('say how each stands, in words', () => {
    render(<RegisterTable rows={rows()} canRecord />);
    const first = rowOf('MM/2026-27/00011');
    expect(first).toHaveTextContent('Signed');
    expect(first).toHaveTextContent('Partly credited');
    expect(first).toHaveTextContent('Email:Sent');
    expect(first).toHaveTextContent('Madhya Pradesh (23)');
    expect(first).toHaveTextContent('B2C');
    expect(within(first).getByRole('link', { name: 'Sample Kitchen' })).toHaveAttribute(
      'href',
      `/super/restaurants/${REGISTER_RESTAURANT}/billing`,
    );
    const second = rowOf('MM/2026-27/00012');
    expect(second).toHaveTextContent('Being signed');
    expect(second).toHaveTextContent('Credited in full');
    expect(second).toHaveTextContent('27AAPFU0939F1ZV');
    expect(second).toHaveTextContent('Paid in another month');
    expect(second).toHaveTextContent('Email:RefusedResend refused it (422 validation_error)');
    const sez = rowOf('MM/2026-27/00013');
    expect(sez).toHaveTextContent('SEZ');
    expect(sez).toHaveTextContent('Email: goes once the restaurant’s copy is ready');
    expect(within(sez).getByText('No flags')).toBeInTheDocument();
    const note = within(table())
      .getAllByRole('row')
      .find((row) => row.textContent?.startsWith('CN/'))!;
    expect(note).toHaveTextContent('Credit note against MM/2026-27/00011: Refund of the payment');
  });

  it('flag what the CA should look at', () => {
    render(<RegisterTable rows={rows()} canRecord />);
    expect(table()).toHaveTextContent('Needs review (no billing details)');
    expect(table()).toHaveTextContent('Odd amount');
  });

  it('send a failed email again for those who record money', async () => {
    vi.mocked(sendTaxDocumentAgain).mockResolvedValue(
      actionOk({ kind: 'invoice', id: registerId(12), number: 'MM/2026-27/00012', generation: 2 }),
    );
    render(<RegisterTable rows={rows()} canRecord />);
    expect(
      within(rowOf('MM/2026-27/00011')).queryByRole('button', { name: /again/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(rowOf('MM/2026-27/00012')).getByRole('button', {
        name: 'Send again: MM/2026-27/00012',
      }),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('MM/2026-27/00012 will be emailed again shortly'),
    );
    expect(sendTaxDocumentAgain).toHaveBeenCalledWith(registerId(12));
  });

  it('keep a keyboard user’s place once the sent email’s button goes', async () => {
    vi.mocked(sendTaxDocumentAgain).mockResolvedValue(
      actionOk({ kind: 'invoice', id: registerId(12), number: 'MM/2026-27/00012', generation: 2 }),
    );
    const page = (list: ReturnType<typeof rows>) => (
      <>
        <h2 id={REGISTER_TOTALS_ID} tabIndex={-1}>
          December 2026: 2 documents
        </h2>
        <RegisterTable rows={list} canRecord />
      </>
    );
    const { rerender } = render(page(rows()));
    const button = within(rowOf('MM/2026-27/00012')).getByRole('button', {
      name: 'Send again: MM/2026-27/00012',
    });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    // The refreshed list of failed emails no longer has it: the focus goes to the totals.
    rerender(page(rows().filter((row) => row.document.number !== 'MM/2026-27/00012')));
    expect(screen.getByRole('heading', { name: 'December 2026: 2 documents' })).toHaveFocus();
  });

  it('say why an email can’t go again', async () => {
    vi.mocked(sendTaxDocumentAgain).mockResolvedValue(
      actionError('There’s no one to send MM/2026-27/00012 to.'),
    );
    render(<RegisterTable rows={rows()} canRecord />);
    fireEvent.click(
      within(rowOf('MM/2026-27/00012')).getByRole('button', {
        name: 'Send again: MM/2026-27/00012',
      }),
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('There’s no one to send MM/2026-27/00012 to.'),
    );
  });

  it('offer nothing to send for those who only see money, and say why', () => {
    render(<RegisterTable rows={rows()} canRecord={false} />);
    expect(screen.queryByRole('button', { name: /again/ })).not.toBeInTheDocument();
    expect(rowOf('MM/2026-27/00012')).toHaveTextContent(
      'Sending again needs permission to record money.',
    );
    // Only where an email failed.
    expect(rowOf('MM/2026-27/00011')).not.toHaveTextContent('Sending again needs permission');
  });

  it('come as a card each on a phone', () => {
    render(<RegisterTable rows={rows()} canRecord />);
    const cards = within(screen.getByRole('list', { name: 'Tax invoices and credit notes' }));
    const card = cards.getByRole('listitem', { name: 'Tax invoice MM/2026-27/00012' });
    expect(within(card).getByRole('link', { name: /MM\/2026-27\/00012/ })).toHaveAttribute(
      'download',
    );
    expect(card).toHaveTextContent('Place of supplyMaharashtra (27)');
    expect(card).toHaveTextContent('StatusBeing signed');
  });
});

describe('the totals and the flags’ legend', () => {
  it('give each kind’s count and parts', () => {
    render(
      <RegisterTotalsTable
        totals={{
          invoice: {
            count: 2,
            taxablePaise: 179800,
            cgstPaise: 8091,
            sgstPaise: 8091,
            igstPaise: 16182,
            totalPaise: 212164,
          },
          credit_note: {
            count: 1,
            taxablePaise: 25424,
            cgstPaise: 2288,
            sgstPaise: 2288,
            igstPaise: 0,
            totalPaise: 30000,
          },
        }}
      />,
    );
    const totals = screen.getByRole('table', { name: 'Totals' });
    const [, invoices, notes] = within(totals).getAllByRole('row');
    expect(invoices).toHaveTextContent('Tax invoices2₹1,798.00₹80.91₹80.91₹161.82₹2,121.64');
    expect(notes).toHaveTextContent('Credit notes1₹254.24₹22.88₹22.88₹0.00₹300.00');
  });

  it('explain each flag', () => {
    render(<RegisterFlagLegend />);
    expect(screen.getByText('What the flags mean')).toBeInTheDocument();
    expect(screen.getByText('Issued late')).toBeInTheDocument();
    expect(
      screen.getByText('Dated more than 30 days after the money came (Rule 47).'),
    ).toBeInTheDocument();
  });
});
