// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  creditTaxInvoiceInError,
  recordRefund,
  reissueTaxInvoice,
  sendTaxDocumentAgain,
} from '@/features/invoices/actions';
import {
  CreditNoteTools,
  InvoiceTools,
  REFUND_LOST,
  type ToolsPayment,
} from '@/features/invoices/components/invoice-tools';
import type { ListedCreditNote, ListedInvoice } from '@/features/invoices/restaurant-documents';
import { actionError, actionOk } from '@/lib/action-result';
import { formatINR } from '@/lib/money';

// The team's tools for a restaurant's invoices on its Billing tab (docs/DECISIONS.md SA-107,
// SA-109, SA-110): downloads, the three credit notes (a refund recorded by hand, a correction and
// reissue, a credit for an invoice issued in error) and sending an email again.

vi.mock('@/features/invoices/actions', () => ({
  creditTaxInvoiceInError: vi.fn(),
  recordRefund: vi.fn(),
  reissueTaxInvoice: vi.fn(),
  sendTaxDocumentAgain: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const TODAY = '2026-12-05';

// A ₹499 setup fee (₹588.82 with GST) in Madhya Pradesh, recorded by hand.
function invoiceOf(over: Partial<ListedInvoice> = {}): ListedInvoice {
  return {
    kind: 'invoice',
    id: 'i1',
    number: 'MM/2026-27/00042',
    issueDate: '2026-12-05',
    totalPaise: 58882,
    signingMode: 'pc_batch',
    ready: true,
    email: {
      status: 'sent',
      sentAt: '2026-12-05T06:00:00Z',
      nextAttemptAt: null,
      lastError: null,
      canSendAgain: true,
    },
    financialYear: '2026-27',
    paymentId: 'p1',
    supplyType: 'intra',
    parts: { taxablePaise: 49900, cgstPaise: 4491, sgstPaise: 4491, igstPaise: 0 },
    creditedPaise: 0,
    creditedParts: { taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 },
    replacesNumber: null,
    replacedByNumber: null,
    creditNotes: 0,
    credited: 'none',
    ...over,
  };
}

const MANUAL: ToolsPayment = {
  id: 'p1',
  source: 'manual',
  amountPaise: 58882,
  refundedPaise: 0,
  beforeTaxInvoices: false,
  paidOn: '2026-12-04',
};

function tools(
  over: {
    invoice?: ListedInvoice | null;
    payment?: Partial<ToolsPayment>;
    canRecord?: boolean;
    billingDetails?: string | null;
    today?: string;
  } = {},
) {
  return render(
    <InvoiceTools
      invoice={over.invoice === undefined ? invoiceOf() : over.invoice}
      payment={{ ...MANUAL, ...over.payment }}
      canRecord={over.canRecord ?? true}
      billingDetails={
        over.billingDetails === undefined
          ? 'Sample Kitchen Private Limited, unregistered, Madhya Pradesh (23)'
          : over.billingDetails
      }
      billingDetailsHref="/super/restaurants/r1/billing#section-billing-details"
      today={over.today ?? TODAY}
    />,
  );
}

async function openMenu(name = 'Manage MM/2026-27/00042') {
  fireEvent.click(screen.getByRole('button', { name }));
  return screen.findByRole('menu');
}

async function choose(item: string, name?: string) {
  const menu = await openMenu(name);
  fireEvent.click(within(menu).getByRole('menuitem', { name: item }));
  return screen.findByRole('dialog');
}

beforeEach(() => {
  for (const action of [recordRefund, reissueTaxInvoice, creditTaxInvoiceInError]) {
    vi.mocked(action).mockReset();
  }
  vi.mocked(sendTaxDocumentAgain).mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe('downloads', () => {
  it('give the restaurant’s copy and the unsigned one as plain download links', async () => {
    tools();
    const menu = await openMenu();
    const copy = within(menu).getByRole('menuitem', { name: 'Download the restaurant’s copy' });
    expect(copy.tagName).toBe('A');
    expect(copy).toHaveAttribute('href', '/super/money/documents/i1?variant=signed');
    expect(copy).toHaveAttribute('download');
    const unsigned = within(menu).getByRole('menuitem', { name: 'Download unsigned copy' });
    expect(unsigned).toHaveAttribute('href', '/super/money/documents/i1?variant=unsigned');
    expect(unsigned).toHaveAttribute('download');
  });

  it('give only the unsigned copy while the document is being signed', async () => {
    tools({ invoice: invoiceOf({ ready: false, email: null }) });
    const menu = await openMenu();
    expect(within(menu).queryByRole('menuitem', { name: /restaurant’s copy/ })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: 'Download unsigned copy' })).toBeVisible();
  });

  it('give one copy of a document that isn’t signed', async () => {
    tools({ invoice: invoiceOf({ signingMode: 'none' }) });
    const menu = await openMenu();
    expect(
      within(menu).getByRole('menuitem', { name: 'Download the restaurant’s copy' }),
    ).toHaveAttribute('href', '/super/money/documents/i1?variant=unsigned');
    expect(within(menu).queryByRole('menuitem', { name: 'Download unsigned copy' })).toBeNull();
  });
});

describe('who may issue credit notes', () => {
  it('needs permission to record money, and says so', async () => {
    tools({ canRecord: false });
    const menu = await openMenu();
    expect(within(menu).queryByRole('menuitem', { name: /Record refund/ })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: /Send email again/ })).toBeNull();
    expect(
      within(menu).getByText('Credit notes, refunds and emails need permission to record money.'),
    ).toBeInTheDocument();
  });

  it('acts on the invoice now in force, not one that was replaced', async () => {
    tools({ invoice: invoiceOf({ replacedByNumber: 'MM/2026-27/00051', credited: 'full' }) });
    const menu = await openMenu();
    expect(within(menu).queryByRole('menuitem', { name: /Correct and reissue/ })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: /Credit in error/ })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: 'Download unsigned copy' })).toBeVisible();
  });

  it('offers a payment with no invoice only its refund, and only by hand', async () => {
    const { unmount } = tools({ invoice: null, payment: { beforeTaxInvoices: true } });
    const menu = await openMenu('Manage this payment');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Record refund…']);
    unmount();
    const { container } = tools({ invoice: null, payment: { source: 'razorpay' } });
    expect(container).toBeEmptyDOMElement();
  });
});

describe('Record refund', () => {
  it('sends a Razorpay payment’s refund to Razorpay', async () => {
    tools({ payment: { source: 'razorpay' } });
    const dialog = await choose('Record refund…');
    expect(dialog).toHaveTextContent('refund it in the Razorpay Dashboard');
    expect(dialog).toHaveTextContent('records it and issues its credit note by itself');
    expect(within(dialog).queryByRole('button', { name: 'Continue' })).toBeNull();
  });

  it('previews the credit note, asks before recording, and records it once', async () => {
    vi.mocked(recordRefund).mockResolvedValue(
      actionOk({
        refundId: 'r1',
        creditNoteId: 'c1',
        creditNoteNumber: 'CN/2026-27/00009',
        creditNote: 'issued' as const,
        hold: null,
      }),
    );
    tools();
    const dialog = await choose('Record refund…');
    const amount = within(dialog).getByLabelText('Amount refunded, with GST (₹)');
    // All that is left, to start with.
    expect(amount).toHaveValue('588.82');
    fireEvent.change(amount, { target: { value: '300' } });
    // The same split as the database's: pgTAP 697's case.
    const split = within(dialog).getByLabelText('The refund’s credit note');
    expect(split).toHaveTextContent('ReasonRefund of the payment');
    expect(split).toHaveTextContent(`Taxable value${formatINR(25424)}`);
    expect(split).toHaveTextContent(`CGST${formatINR(2288)}`);
    expect(split).toHaveTextContent(`SGST${formatINR(2288)}`);
    expect(split).toHaveTextContent(`Credit note total${formatINR(30000)}`);
    fireEvent.change(within(dialog).getByLabelText('Given back by'), { target: { value: 'upi' } });
    fireEvent.change(within(dialog).getByLabelText('Why'), { target: { value: 'Paid twice' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));

    await within(dialog).findByRole('button', { name: 'Record refund' });
    expect(dialog).toHaveTextContent(
      `Record a refund of ${formatINR(30000)} by UPI on 5 Dec 2026? This can’t be undone.`,
    );
    expect(recordRefund).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record refund' }));
    await waitFor(() => expect(recordRefund).toHaveBeenCalledTimes(1));
    const [paymentId, input] = vi.mocked(recordRefund).mock.calls[0]!;
    expect(paymentId).toBe('p1');
    expect(input).toMatchObject({
      amount: '300',
      mode: 'upi',
      refundedOn: TODAY,
      reason: 'Paid twice',
    });
    expect(input.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Refund recorded. Credit note CN/2026-27/00009 issued.',
      ),
    );
  });

  it('keeps one request id however often the form is sent', async () => {
    vi.mocked(recordRefund).mockResolvedValue(actionError('Something went wrong. Try again.'));
    tools();
    const dialog = await choose('Record refund…');
    fireEvent.change(within(dialog).getByLabelText('Why'), { target: { value: 'Paid twice' } });
    for (let round = 0; round < 2; round += 1) {
      fireEvent.click(await within(dialog).findByRole('button', { name: 'Continue' }));
      fireEvent.click(await within(dialog).findByRole('button', { name: 'Record refund' }));
      expect(
        await within(dialog).findByText('Something went wrong. Try again.'),
      ).toBeInTheDocument();
    }
    const ids = vi.mocked(recordRefund).mock.calls.map(([, input]) => input.clientRequestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it('says when a request is lost on its way, and tries again with the same details', async () => {
    vi.mocked(recordRefund)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(
        actionOk({
          refundId: 'r1',
          creditNoteId: 'c1',
          creditNoteNumber: 'CN/2026-27/00009',
          creditNote: 'issued' as const,
          hold: null,
        }),
      );
    tools();
    const dialog = await choose('Record refund…');
    fireEvent.change(within(dialog).getByLabelText('Why'), { target: { value: 'Paid twice' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Record refund' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(REFUND_LOST);
    // Its details can't change under the same request: no way back to the form.
    expect(within(dialog).queryByRole('button', { name: 'Back' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Refund recorded. Credit note CN/2026-27/00009 issued.',
      ),
    );
    const calls = vi.mocked(recordRefund).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });

  it('says what is wrong before anything is sent', async () => {
    tools({ payment: { refundedPaise: 30000 } });
    const dialog = await choose('Record refund…');
    const amount = within(dialog).getByLabelText('Amount refunded, with GST (₹)');
    expect(amount).toHaveValue('288.82');
    fireEvent.change(amount, { target: { value: '300' } });
    fireEvent.change(within(dialog).getByLabelText('Refunded on'), {
      target: { value: '2026-12-01' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    expect(await within(dialog).findByText('Say why, for the audit log.')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Why'), { target: { value: 'Paid twice' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    expect(
      await within(dialog).findByText(
        `Only ${formatINR(28882)} of this payment is left to refund.`,
      ),
    ).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Amount refunded, with GST (₹)'), {
      target: { value: '100' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    expect(
      await within(dialog).findByText('Choose 4 Dec 2026 or later: the money came in that day.'),
    ).toBeInTheDocument();
    expect(recordRefund).not.toHaveBeenCalled();
  });

  it('says when there is no credit note, and why', async () => {
    tools({ invoice: null, payment: { beforeTaxInvoices: true } });
    const dialog = await choose('Record refund…', 'Manage this payment');
    expect(dialog).toHaveTextContent(
      'No credit note: Paid before GST invoices began, so there is no MM invoice to credit. Ask the CA.',
    );
  });

  it('has nothing left to refund of a payment refunded in full', async () => {
    tools({ payment: { refundedPaise: 58882 } });
    const dialog = await choose('Record refund…');
    expect(dialog).toHaveTextContent('This payment has been refunded in full already.');
    expect(within(dialog).queryByLabelText('Amount refunded, with GST (₹)')).toBeNull();
  });

  it('shows the database’s refusal on its field', async () => {
    vi.mocked(recordRefund).mockResolvedValue({
      ok: false,
      error: 'This payment came through Razorpay: refund it in the Razorpay Dashboard.',
      fieldErrors: { mode: 'Choose how the money went back.' },
    });
    tools();
    const dialog = await choose('Record refund…');
    fireEvent.change(within(dialog).getByLabelText('Why'), { target: { value: 'Paid twice' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Record refund' }));
    expect(await within(dialog).findByText('Choose how the money went back.')).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('Correct and reissue', () => {
  it('says why it can’t be done: credited, a year ended, or no billing details', async () => {
    const { unmount } = tools({
      invoice: invoiceOf({ creditNotes: 1, credited: 'part', creditedPaise: 30000 }),
    });
    let dialog = await choose('Correct and reissue…');
    expect(dialog).toHaveTextContent(
      'This invoice already has a credit note, so it can’t be reissued.',
    );
    expect(within(dialog).queryByLabelText('Why')).toBeNull();
    unmount();

    const second = tools({ today: '2027-04-01' });
    dialog = await choose('Correct and reissue…');
    expect(dialog).toHaveTextContent(
      'This invoice is from financial year 2026-27, which has ended, so it can’t be reissued here.',
    );
    second.unmount();

    tools({ billingDetails: null });
    dialog = await choose('Correct and reissue…');
    expect(dialog).toHaveTextContent('Add the restaurant’s billing details first');
    expect(within(dialog).getByRole('link', { name: 'Add billing details' })).toHaveAttribute(
      'href',
      '/super/restaurants/r1/billing#section-billing-details',
    );
  });

  it('names who the new invoice is for, credits all of it, and asks why', async () => {
    vi.mocked(reissueTaxInvoice).mockResolvedValue(
      actionOk({
        creditNoteId: 'c2',
        creditNoteNumber: 'CN/2026-27/00010',
        invoiceId: 'i2',
        invoiceNumber: 'MM/2026-27/00051',
      }),
    );
    tools();
    const dialog = await choose('Correct and reissue…');
    expect(dialog).toHaveTextContent(
      'The new invoice is made out to: Sample Kitchen Private Limited, unregistered, Madhya Pradesh (23).',
    );
    expect(within(dialog).getByLabelText('The correction’s credit note')).toHaveTextContent(
      `Credit note total${formatINR(58882)}`,
    );
    expect(within(dialog).getByLabelText('The correction’s credit note')).toHaveTextContent(
      'ReasonInvoice corrected and issued again',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Correct and reissue' }));
    expect(await within(dialog).findByText('Say why, for the audit log.')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Why'), {
      target: { value: 'GSTIN added after the invoice' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Correct and reissue' }));
    await waitFor(() => expect(reissueTaxInvoice).toHaveBeenCalledTimes(1));
    expect(vi.mocked(reissueTaxInvoice).mock.calls[0]![0]).toBe('i1');
    expect(vi.mocked(reissueTaxInvoice).mock.calls[0]![1]).toMatchObject({
      reason: 'GSTIN added after the invoice',
      clientRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Credit note CN/2026-27/00010 and invoice MM/2026-27/00051 issued.',
      ),
    );
  });
});

describe('Credit in error', () => {
  it('says why it can’t be done: credited in full, or past the time limit', async () => {
    const { unmount } = tools({ invoice: invoiceOf({ credited: 'full', creditedPaise: 58882 }) });
    let dialog = await choose('Credit in error…');
    expect(dialog).toHaveTextContent('This invoice has been credited in full already.');
    unmount();
    tools({ today: '2027-12-01' });
    dialog = await choose('Credit in error…');
    expect(dialog).toHaveTextContent(
      'Credit notes against this invoice could be issued until 30 Nov 2027. Ask the CA how to adjust it.',
    );
  });

  it('credits what is left, part by part, once confirmed with a reason', async () => {
    vi.mocked(creditTaxInvoiceInError).mockResolvedValue(
      actionOk({ creditNoteId: 'c3', creditNoteNumber: 'CN/2026-27/00011' }),
    );
    tools({
      invoice: invoiceOf({
        credited: 'part',
        creditNotes: 1,
        creditedPaise: 30000,
        creditedParts: { taxablePaise: 25424, cgstPaise: 2288, sgstPaise: 2288, igstPaise: 0 },
      }),
    });
    const dialog = await choose('Credit in error…');
    const split = within(dialog).getByLabelText('The credit note');
    expect(split).toHaveTextContent('ReasonInvoice issued in error');
    expect(split).toHaveTextContent(`Taxable value${formatINR(24476)}`);
    expect(split).toHaveTextContent(`CGST${formatINR(2203)}`);
    expect(split).toHaveTextContent(`Credit note total${formatINR(28882)}`);
    fireEvent.change(within(dialog).getByLabelText('Why'), {
      target: { value: 'Recorded for the wrong restaurant' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Credit in error' }));
    await waitFor(() =>
      expect(creditTaxInvoiceInError).toHaveBeenCalledWith('i1', {
        reason: 'Recorded for the wrong restaurant',
        clientRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      }),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Credit note CN/2026-27/00011 issued.'),
    );
  });

  it('shows the database’s refusal in words', async () => {
    vi.mocked(creditTaxInvoiceInError).mockResolvedValue({
      ok: false,
      error: 'This invoice has been corrected and reissued. Use the newer invoice.',
      code: 'INVOICE_REPLACED',
    });
    tools();
    const dialog = await choose('Credit in error…');
    fireEvent.change(within(dialog).getByLabelText('Why'), { target: { value: 'Wrong one' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Credit in error' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'This invoice has been corrected and reissued. Use the newer invoice.',
    );
  });
});

describe('a correction whose request is lost', () => {
  it('says so in words, nothing issued as far as the page knows', async () => {
    vi.mocked(creditTaxInvoiceInError).mockRejectedValue(new TypeError('Failed to fetch'));
    tools();
    const dialog = await choose('Credit in error…');
    fireEvent.change(within(dialog).getByLabelText('Why'), { target: { value: 'Wrong one' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Credit in error' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Something went wrong. Try again.',
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('Send email again', () => {
  it('queues the email again, and says so', async () => {
    vi.mocked(sendTaxDocumentAgain).mockResolvedValue(
      actionOk({ kind: 'invoice' as const, id: 'i1', number: 'MM/2026-27/00042', generation: 2 }),
    );
    tools();
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Send email again' }));
    await waitFor(() => expect(sendTaxDocumentAgain).toHaveBeenCalledWith('i1'));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('MM/2026-27/00042 will be emailed again shortly'),
    );
  });

  it('says a request lost on its way in words', async () => {
    vi.mocked(sendTaxDocumentAgain).mockRejectedValue(new TypeError('Failed to fetch'));
    tools();
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Send email again' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Something went wrong. Try again.'),
    );
  });

  it('waits while the email is on its way, and words a refusal', async () => {
    const { unmount } = tools({
      invoice: invoiceOf({
        email: {
          status: 'pending',
          sentAt: null,
          nextAttemptAt: '2026-12-05T06:01:00Z',
          lastError: null,
          canSendAgain: false,
        },
      }),
    });
    let menu = await openMenu();
    expect(within(menu).getByRole('menuitem', { name: 'Email on its way' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    unmount();

    vi.mocked(sendTaxDocumentAgain).mockResolvedValue({
      ok: false,
      error: 'There’s no one to send MM/2026-27/00042 to.',
      code: 'NO_EMAIL_RECIPIENT',
    });
    tools();
    menu = await openMenu();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Send email again' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('There’s no one to send MM/2026-27/00042 to.'),
    );
  });
});

describe('a credit note’s tools', () => {
  const note: ListedCreditNote = {
    kind: 'credit_note',
    id: 'c1',
    number: 'CN/2026-27/00009',
    issueDate: '2026-12-06',
    totalPaise: 30000,
    signingMode: 'pc_batch',
    ready: false,
    email: null,
    invoiceId: 'i1',
    invoiceNumber: 'MM/2026-27/00042',
    paymentId: 'p1',
    reason: 'refund',
    taxablePaise: 25424,
    cgstPaise: 2288,
    sgstPaise: 2288,
    igstPaise: 0,
  };

  it('download its copies and send its email again', async () => {
    vi.mocked(sendTaxDocumentAgain).mockResolvedValue(
      actionOk({ kind: 'credit_note' as const, id: 'c1', number: note.number, generation: 2 }),
    );
    render(
      <CreditNoteTools
        creditNote={{
          ...note,
          ready: true,
          email: {
            status: 'failed',
            sentAt: null,
            nextAttemptAt: null,
            lastError: 'Not sent within 23 hours of its first try.',
            canSendAgain: true,
          },
        }}
        canRecord
      />,
    );
    const menu = await openMenu('Manage CN/2026-27/00009');
    expect(
      within(menu).getByRole('menuitem', { name: 'Download the restaurant’s copy' }),
    ).toHaveAttribute('href', '/super/money/documents/c1?variant=signed');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Send email again' }));
    await waitFor(() => expect(sendTaxDocumentAgain).toHaveBeenCalledWith('c1'));
  });

  it('have only the unsigned copy while it is being signed', async () => {
    render(<CreditNoteTools creditNote={note} canRecord={false} />);
    const menu = await openMenu('Manage CN/2026-27/00009');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Download unsigned copy']);
  });
});
