// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  dismissRazorpayFinding,
  recordFromRazorpay,
  recordRefundFromRazorpay,
} from '@/features/platform/actions';
import {
  FindingActions,
  FindingActionsProvider,
  RecordPaymentByIdForm,
  RecordRefundByIdForm,
} from '@/features/platform/components/razorpay-recovery';
import type { Finding } from '@/features/platform/razorpay-findings';
import type {
  RecordedFromRazorpay,
  RefundRecordedFromRazorpay,
} from '@/features/platform/razorpay-recovery';
import { actionError, actionOk } from '@/lib/action-result';

// The Razorpay check page's tools (docs/DECISIONS.md SA-111): a payment or a refund recorded by
// its Razorpay ID, a finding recorded or dismissed (each asked first), the refunds a recorded
// payment still has to record, and every result and refusal in words.

vi.mock('@/features/platform/actions', () => ({
  dismissRazorpayFinding: vi.fn(),
  recordFromRazorpay: vi.fn(),
  recordRefundFromRazorpay: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const RESTAURANT = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';

const recorded = (over: Partial<RecordedFromRazorpay> = {}): RecordedFromRazorpay => ({
  result: 'applied',
  paymentId: '11111111-1111-4111-8111-111111111111',
  restaurantId: RESTAURANT,
  amountPaise: 106082,
  paidAt: '2026-12-04T10:00:00Z',
  beforeTaxInvoices: false,
  invoice: 'issued',
  invoiceNumber: 'MM/2026-27/00042',
  refundedPaise: 0,
  razorpayRefundedPaise: 0,
  synced: null,
  refundsToRecord: [],
  ...over,
});

const refundRecorded = (
  over: Partial<RefundRecordedFromRazorpay> = {},
): RefundRecordedFromRazorpay => ({
  result: 'applied',
  refundId: '22222222-2222-4222-8222-222222222222',
  paymentId: '11111111-1111-4111-8111-111111111111',
  restaurantId: RESTAURANT,
  amountPaise: 30000,
  refundedAt: '2026-12-05T04:00:00Z',
  creditNoteId: '33333333-3333-4333-8333-333333333333',
  creditNoteNumber: 'CN/2026-27/00007',
  creditNote: 'issued',
  hold: null,
  ...over,
});

function finding(over: Partial<Finding> = {}): Finding {
  return {
    kind: 'unrecorded_payment',
    razorpayId: 'pay_Sample01',
    restaurant: { id: RESTAURANT, name: 'Sample Kitchen', slug: 'sample-kitchen' },
    flagKind: 'payment_link',
    razorpaySubscriptionId: null,
    razorpayInvoiceId: null,
    razorpayPaymentLinkId: 'plink_Sample01',
    razorpayPaymentId: null,
    amountPaise: 58882,
    at: '2026-12-04T10:00:00Z',
    foundAt: '2026-12-04T21:30:00Z',
    paidCount: null,
    recorded: null,
    ...over,
  };
}

beforeEach(() => {
  vi.mocked(recordFromRazorpay).mockReset();
  vi.mocked(recordRefundFromRazorpay).mockReset();
  vi.mocked(dismissRazorpayFinding).mockReset();
  vi.mocked(toast.success).mockClear();
});

describe('a payment by its ID', () => {
  const form = () => screen.getByRole('form', { name: 'Record a Razorpay payment by its ID' });
  const submit = (id: string) => {
    fireEvent.change(within(form()).getByLabelText('Razorpay payment ID'), {
      target: { value: id },
    });
    fireEvent.click(within(form()).getByRole('button', { name: 'Record payment' }));
  };

  it('asks for a payment ID before any call', async () => {
    render(<RecordPaymentByIdForm disabled={null} />);
    submit('rfnd_Sample01');
    expect(
      await screen.findByText('Enter the Razorpay payment ID: it starts with pay_.'),
    ).toBeInTheDocument();
    expect(recordFromRazorpay).not.toHaveBeenCalled();
  });

  it('records it and says what it did, with the refunds still to record', async () => {
    vi.mocked(recordFromRazorpay).mockResolvedValue(
      actionOk(
        recorded({
          synced: true,
          refundsToRecord: [{ id: 'rfnd_Sample09', amountPaise: 30000, refundedAt: 1764900000 }],
        }),
      ),
    );
    vi.mocked(recordRefundFromRazorpay).mockResolvedValue(actionOk(refundRecorded()));
    render(<RecordPaymentByIdForm disabled={null} />);
    submit(' pay_Sample01 ');

    const status = await screen.findByRole('status');
    expect(recordFromRazorpay).toHaveBeenCalledWith({ paymentId: 'pay_Sample01' });
    expect(toast.success).toHaveBeenCalledWith('Payment recorded');
    expect(status).toHaveTextContent('Recorded ₹1,060.82, paid 4 Dec 2026.');
    expect(status).toHaveTextContent('Tax invoice MM/2026-27/00042 issued.');
    expect(status).toHaveTextContent('What Razorpay says of the autopay now is saved too.');
    expect(
      within(status).getByRole('link', { name: 'Open the restaurant’s Billing tab' }),
    ).toHaveAttribute('href', `/super/restaurants/${RESTAURANT}/billing#section-payments`);
    expect(within(form()).getByLabelText('Razorpay payment ID')).toHaveValue('');

    const refunds = within(status).getByRole('list', { name: 'Refunds to record' });
    expect(refunds).toHaveTextContent('rfnd_Sample09');
    fireEvent.click(
      within(refunds).getByRole('button', { name: 'Record refund rfnd_Sample09 from Razorpay' }),
    );
    await waitFor(() =>
      expect(refunds).toHaveTextContent(
        'Recorded the refund of ₹300.00, made 5 Dec 2026. Credit note CN/2026-27/00007 issued.',
      ),
    );
    expect(within(refunds).queryByRole('button')).not.toBeInTheDocument();
    expect(recordRefundFromRazorpay).toHaveBeenCalledWith({ refundId: 'rfnd_Sample09' });
  });

  it('says why a refund of it couldn’t be recorded', async () => {
    vi.mocked(recordFromRazorpay).mockResolvedValue(
      actionOk(
        recorded({
          refundsToRecord: [{ id: 'rfnd_Sample09', amountPaise: 100, refundedAt: null }],
        }),
      ),
    );
    vi.mocked(recordRefundFromRazorpay).mockResolvedValue(
      actionError('This refund is recorded already. Refresh the page to see it.'),
    );
    render(<RecordPaymentByIdForm disabled={null} />);
    submit('pay_Sample01');
    const refunds = await screen.findByRole('list', { name: 'Refunds to record' });
    fireEvent.click(within(refunds).getByRole('button', { name: /Record refund/ }));
    expect(await within(refunds).findByRole('alert')).toHaveTextContent(
      'This refund is recorded already. Refresh the page to see it.',
    );
  });

  it('gives a refusal on the ID in words, and others under the form', async () => {
    vi.mocked(recordFromRazorpay)
      .mockResolvedValueOnce(
        actionError('This payment is recorded already. Refresh the page to see it.', {
          paymentId: 'This payment is recorded already. Refresh the page to see it.',
        }),
      )
      .mockResolvedValueOnce(actionError('Razorpay isn’t answering. Try again in a few minutes.'));
    render(<RecordPaymentByIdForm disabled={null} />);
    submit('pay_Sample01');
    expect(
      await screen.findByText('This payment is recorded already. Refresh the page to see it.'),
    ).toBeInTheDocument();
    expect(within(form()).getByLabelText('Razorpay payment ID')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    submit('pay_Sample01');
    expect(
      await screen.findByText('Razorpay isn’t answering. Try again in a few minutes.'),
    ).toHaveAttribute('role', 'alert');
    expect(
      screen.queryByText('This payment is recorded already. Refresh the page to see it.'),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('says a request lost on its way in words', async () => {
    vi.mocked(recordFromRazorpay).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<RecordPaymentByIdForm disabled={null} />);
    submit('pay_Sample01');
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong. Try again.');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('is off, saying why, without the keys or the permission', () => {
    render(<RecordPaymentByIdForm disabled="Add the Razorpay keys to the environment first." />);
    expect(within(form()).getByLabelText('Razorpay payment ID')).toBeDisabled();
    expect(within(form()).getByRole('button', { name: 'Record payment' })).toBeDisabled();
  });
});

describe('a refund by its ID', () => {
  it('records it with its credit note, or says why not on the ID', async () => {
    vi.mocked(recordRefundFromRazorpay)
      .mockResolvedValueOnce(
        actionError('x', {
          refundId:
            'The payment this refunds (pay_Sample02) isn’t recorded in MenuMesh. Record it from Razorpay first, then the refund.',
        }),
      )
      .mockResolvedValueOnce(
        actionOk(
          refundRecorded({
            creditNote: 'held',
            hold: 'time_limit',
            creditNoteId: null,
            creditNoteNumber: null,
          }),
        ),
      );
    render(<RecordRefundByIdForm disabled={null} />);
    const form = screen.getByRole('form', { name: 'Record a Razorpay refund by its ID' });
    const input = within(form).getByLabelText('Razorpay refund ID');
    fireEvent.change(input, { target: { value: 'rfnd_Sample03' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Record refund' }));
    expect(
      await screen.findByText(
        'The payment this refunds (pay_Sample02) isn’t recorded in MenuMesh. Record it from Razorpay first, then the refund.',
      ),
    ).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'rfnd_Sample03' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Record refund' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Recorded the refund of ₹300.00, made 5 Dec 2026. No credit note: Past 30 November after the invoice’s financial year. Ask the CA.',
    );
    expect(recordRefundFromRazorpay).toHaveBeenLastCalledWith({ refundId: 'rfnd_Sample03' });
    expect(toast.success).toHaveBeenCalledWith('Refund recorded');
  });
});

describe('a finding’s actions', () => {
  it('need permission to record money', () => {
    render(
      <FindingActionsProvider>
        <FindingActions finding={finding()} canRecord={false} razorpayReady />
      </FindingActionsProvider>,
    );
    expect(screen.getByText('Needs permission to record money')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('record a payment after asking, and show what was recorded', async () => {
    vi.mocked(recordFromRazorpay).mockResolvedValue(
      actionOk(recorded({ invoice: 'none', invoiceNumber: null, beforeTaxInvoices: true })),
    );
    render(
      <FindingActionsProvider>
        <FindingActions finding={finding()} canRecord razorpayReady />
      </FindingActionsProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Record from Razorpay: pay_Sample01' }));
    const dialog = await screen.findByRole('dialog', { name: 'Record a payment from Razorpay' });
    expect(dialog).toHaveTextContent('Its tax invoice is issued as it is recorded');
    expect(dialog).toHaveTextContent('Sample Kitchen');
    expect(recordFromRazorpay).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      'No MM tax invoice: the money came before GST invoices began, so it was invoiced by hand (MMH series).',
    );
    expect(recordFromRazorpay).toHaveBeenCalledWith({ paymentId: 'pay_Sample01' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('keep the dialog and what it recorded when the refreshed list drops the row', async () => {
    vi.mocked(recordFromRazorpay).mockResolvedValue(
      actionOk(
        recorded({
          refundsToRecord: [{ id: 'rfnd_Sample09', amountPaise: 30000, refundedAt: null }],
        }),
      ),
    );
    const list = (rows: Finding[]) => (
      <FindingActionsProvider>
        <ul>
          {rows.map((row) => (
            <li key={row.razorpayId}>
              <FindingActions finding={row} canRecord razorpayReady />
            </li>
          ))}
        </ul>
      </FindingActionsProvider>
    );
    const { rerender } = render(list([finding()]));
    fireEvent.click(screen.getByRole('button', { name: 'Record from Razorpay: pay_Sample01' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    await within(dialog).findByRole('status');
    // The action refreshed the page: the finding is recorded, so its row is gone.
    rerender(list([]));
    expect(screen.queryByRole('button', { name: /pay_Sample01/ })).not.toBeInTheDocument();
    const still = screen.getByRole('dialog', { name: 'Record a payment from Razorpay' });
    expect(within(still).getByRole('status')).toHaveTextContent(
      'Tax invoice MM/2026-27/00042 issued.',
    );
    expect(within(still).getByRole('list', { name: 'Refunds to record' })).toHaveTextContent(
      'rfnd_Sample09',
    );
  });

  it('hand the focus to the list’s tab when the row that opened the dialog is gone', async () => {
    vi.mocked(recordFromRazorpay).mockResolvedValue(actionOk(recorded()));
    vi.mocked(dismissRazorpayFinding).mockResolvedValue(actionOk());
    const list = (rows: Finding[]) => (
      <>
        <nav id="findings" aria-label="Razorpay check">
          <a href="/super/money/razorpay" aria-current="page">
            Payments not recorded
          </a>
        </nav>
        <FindingActionsProvider returnFocusTo="#findings [aria-current=page]">
          <ul>
            {rows.map((row) => (
              <li key={row.razorpayId}>
                <FindingActions finding={row} canRecord razorpayReady />
              </li>
            ))}
          </ul>
        </FindingActionsProvider>
      </>
    );
    const second = finding({ razorpayId: 'pay_Sample02' });
    const { rerender } = render(list([finding(), second]));
    const tab = screen.getByRole('link', { name: 'Payments not recorded' });

    // Recorded: its row goes with the refresh, and Done hands the focus to the tab.
    fireEvent.click(screen.getByRole('button', { name: 'Record from Razorpay: pay_Sample01' }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    await within(dialog).findByRole('status');
    rerender(list([second]));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(tab).toHaveFocus());

    // Dismissed: the same.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss pay_Sample02' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Why'), {
      target: { value: 'Recorded by hand' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    rerender(list([]));
    await waitFor(() => expect(tab).toHaveFocus());
  });

  it('say why a payment can’t be recorded, in the dialog', async () => {
    vi.mocked(recordFromRazorpay).mockResolvedValue(
      actionError('x', {
        paymentId:
          'This payment didn’t come through a MenuMesh autopay or payment link, so it isn’t recorded here.',
      }),
    );
    render(
      <FindingActionsProvider>
        <FindingActions finding={finding()} canRecord razorpayReady />
      </FindingActionsProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Record from Razorpay: pay_Sample01' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'This payment didn’t come through a MenuMesh autopay or payment link, so it isn’t recorded here.',
    );
  });

  it('record a refund flagged by the nightly check', async () => {
    vi.mocked(recordRefundFromRazorpay).mockResolvedValue(actionOk(refundRecorded()));
    render(
      <FindingActionsProvider>
        <FindingActions
          finding={finding({
            kind: 'unrecorded_refund',
            razorpayId: 'rfnd_Sample04',
            razorpayPaymentId: 'pay_Sample05',
            flagKind: null,
          })}
          canRecord
          razorpayReady
        />
      </FindingActionsProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Record from Razorpay: rfnd_Sample04' }));
    const dialog = await screen.findByRole('dialog', { name: 'Record a refund from Razorpay' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record refund' }));
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      'Credit note CN/2026-27/00007 issued.',
    );
    expect(recordRefundFromRazorpay).toHaveBeenCalledWith({ refundId: 'rfnd_Sample04' });
  });

  it('record the payment a refund matching none names', async () => {
    vi.mocked(recordFromRazorpay).mockResolvedValue(actionOk(recorded({ refundedPaise: 500 })));
    render(
      <FindingActionsProvider>
        <FindingActions
          finding={finding({
            kind: 'unmatched_refund',
            razorpayId: 'rfnd_Sample06',
            razorpayPaymentId: 'pay_Sample07',
            restaurant: null,
            flagKind: null,
            amountPaise: 500,
          })}
          canRecord
          razorpayReady
        />
      </FindingActionsProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Record its payment: pay_Sample07' }));
    const dialog = await screen.findByRole('dialog', { name: 'Record a payment from Razorpay' });
    expect(dialog).toHaveTextContent('rfnd_Sample06');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      'Refunds Razorpay reported before it was recorded (₹5.00) are now matched to it',
    );
    expect(recordFromRazorpay).toHaveBeenCalledWith({ paymentId: 'pay_Sample07' });
  });

  it('can’t record without the keys, but can still dismiss', () => {
    render(
      <FindingActionsProvider>
        <FindingActions finding={finding()} canRecord razorpayReady={false} />
      </FindingActionsProvider>,
    );
    expect(
      screen.getByRole('button', { name: 'Record from Razorpay: pay_Sample01' }),
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Dismiss pay_Sample01' })).toBeEnabled();
  });

  it('dismiss with a reason, after saying it can’t be undone', async () => {
    vi.mocked(dismissRazorpayFinding).mockResolvedValue(actionOk());
    render(
      <FindingActionsProvider>
        <FindingActions finding={finding()} canRecord razorpayReady />
      </FindingActionsProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss pay_Sample01' }));
    const dialog = await screen.findByRole('dialog', { name: 'Dismiss: Payment not recorded' });
    expect(dialog).toHaveTextContent('This can’t be undone');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }));
    expect(
      await within(dialog).findByText('Say why: the team reads this later.'),
    ).toBeInTheDocument();
    expect(dismissRazorpayFinding).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByLabelText('Why'), {
      target: { value: 'Paid again by bank transfer, recorded by hand' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(dismissRazorpayFinding).toHaveBeenCalledWith({
        kind: 'unrecorded_payment',
        id: 'pay_Sample01',
        reason: 'Paid again by bank transfer, recorded by hand',
      }),
    );
    expect(toast.success).toHaveBeenCalledWith('pay_Sample01 dismissed');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('say why a dismissal was refused', async () => {
    vi.mocked(dismissRazorpayFinding).mockResolvedValue(
      actionError('That no longer exists. Refresh the page and try again.'),
    );
    render(
      <FindingActionsProvider>
        <FindingActions finding={finding()} canRecord razorpayReady />
      </FindingActionsProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss pay_Sample01' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Why'), {
      target: { value: 'Recorded by hand' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'That no longer exists. Refresh the page and try again.',
    );
  });

  it('only dismiss a charge count gap, accepting the charges it runs ahead by', async () => {
    render(
      <FindingActionsProvider>
        <FindingActions
          finding={finding({
            kind: 'paid_count_gap',
            razorpayId: 'sub_Sample08',
            flagKind: null,
            razorpayPaymentLinkId: null,
            razorpaySubscriptionId: 'sub_Sample08',
            amountPaise: null,
            paidCount: 3,
            recorded: 1,
          })}
          canRecord
          razorpayReady
        />
      </FindingActionsProvider>,
    );
    expect(screen.queryByRole('button', { name: /^Record/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss sub_Sample08' }));
    const dialog = await screen.findByRole('dialog', {
      name: 'Dismiss: Autopay charges not recorded',
    });
    expect(dialog).toHaveTextContent(
      'Accept the gap of sub_Sample08: the 2 charges Razorpay counts beyond those recorded are taken as recorded another way.',
    );
  });
});
