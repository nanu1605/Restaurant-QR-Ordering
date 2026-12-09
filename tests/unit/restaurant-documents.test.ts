import { describe, expect, it } from 'vitest';

import { creditNoteSplit, taxSplit } from '@/features/invoices/tax';
import {
  refundCreditNotePreview,
  remainingParts,
  type CreditableInvoice,
} from '@/features/invoices/credit-notes';
import {
  deliverableVariant,
  ownerDocumentHref,
  pendingIssueText,
  restaurantTaxDocuments,
  SEND_AGAIN_AFTER_MS,
  teamDocumentHref,
  waitingLabel,
  type TaxDocumentRows,
} from '@/features/invoices/restaurant-documents';
import { refusalMessage } from '@/lib/db-errors';

// A restaurant's tax invoices and credit notes as its screens list them (docs/DECISIONS.md SA-103,
// SA-109, SA-110): each payment's invoices, what is credited, and each document's email.

const NOW = new Date('2026-12-05T06:00:00Z');

function payment(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    source: 'manual',
    amount_paise: 58882,
    before_tax_invoices: false,
    paid_at: '2026-12-04T18:30:00+00:00',
    created_at: '2026-12-05T04:00:00+00:00',
    ...over,
  };
}

function invoice(id: string, paymentId: string, over: Record<string, unknown> = {}) {
  return {
    id,
    number: `MM/2026-27/${id.replace(/\D/g, '').padStart(5, '0')}`,
    financial_year: '2026-27',
    issue_date: '2026-12-05',
    issued_at: '2026-12-05T04:00:01+00:00',
    payment_id: paymentId,
    replaces_invoice_id: null,
    supply_type: 'intra',
    total_paise: 58882,
    taxable_paise: 49900,
    cgst_paise: 4491,
    sgst_paise: 4491,
    igst_paise: 0,
    signing_mode: 'pc_batch',
    ...over,
  };
}

function creditNote(
  id: string,
  invoiceRow: ReturnType<typeof invoice>,
  over: Record<string, unknown>,
) {
  return {
    id,
    number: `CN/2026-27/${id.replace(/\D/g, '').padStart(5, '0')}`,
    issue_date: '2026-12-06',
    issued_at: '2026-12-06T04:00:00+00:00',
    invoice_id: invoiceRow.id,
    invoice_number: invoiceRow.number,
    payment_id: invoiceRow.payment_id,
    reason: 'refund',
    refund_id: `refund-${id}`,
    signing_mode: 'pc_batch',
    ...over,
  };
}

function rows(over: Partial<TaxDocumentRows>): TaxDocumentRows {
  return {
    payments: [],
    invoices: [],
    creditNotes: [],
    emails: [],
    refunds: [],
    pending: [],
    ...over,
  };
}

describe('restaurantTaxDocuments', () => {
  it('lists a payment’s invoices oldest first, the one that replaced a corrected one last', () => {
    const first = invoice('i1', 'p1');
    const second = invoice('i2', 'p1', {
      issued_at: '2026-12-07T04:00:00+00:00',
      issue_date: '2026-12-07',
      replaces_invoice_id: 'i1',
    });
    const reissue = creditNote('c1', first, {
      reason: 'reissue',
      refund_id: null,
      total_paise: 58882,
      taxable_paise: 49900,
      cgst_paise: 4491,
      sgst_paise: 4491,
      igst_paise: 0,
    });
    const listed = restaurantTaxDocuments(
      rows({ payments: [payment('p1')], invoices: [second, first], creditNotes: [reissue] }),
      NOW,
    );
    const docs = listed.payments.p1!;
    expect(docs.invoices.map((i) => i.id)).toEqual(['i1', 'i2']);
    expect(docs.current?.id).toBe('i2');
    expect(docs.invoices[0]).toMatchObject({
      replacedByNumber: second.number,
      replacesNumber: null,
      credited: 'full',
      creditNotes: 1,
    });
    expect(docs.invoices[1]).toMatchObject({
      replacedByNumber: null,
      replacesNumber: first.number,
      credited: 'none',
      creditedPaise: 0,
    });
    expect(docs.missing).toBeNull();
  });

  it('adds up what credit notes credit, part by part, and says part or full', () => {
    const inv = invoice('i1', 'p1');
    const refund = creditNote('c1', inv, {
      total_paise: 30000,
      taxable_paise: 25424,
      cgst_paise: 2288,
      sgst_paise: 2288,
      igst_paise: 0,
    });
    const listed = restaurantTaxDocuments(
      rows({
        payments: [payment('p1')],
        invoices: [inv],
        creditNotes: [refund],
        refunds: [{ payment_id: 'p1', amount_paise: 30000 }],
      }),
      NOW,
    );
    const docs = listed.payments.p1!;
    expect(docs.current).toMatchObject({
      credited: 'part',
      creditedPaise: 30000,
      creditedParts: { taxablePaise: 25424, cgstPaise: 2288, sgstPaise: 2288, igstPaise: 0 },
      parts: { taxablePaise: 49900, cgstPaise: 4491, sgstPaise: 4491, igstPaise: 0 },
    });
    expect(docs.refundedPaise).toBe(30000);
    // The credit note carries its own parts, and the invoice's number and payment.
    expect(listed.creditNotes[0]).toMatchObject({
      kind: 'credit_note',
      invoiceNumber: inv.number,
      paymentId: 'p1',
      reason: 'refund',
      taxablePaise: 25424,
      totalPaise: 30000,
    });
  });

  it('is ready once the copy the restaurant receives is stored, which its email row says', () => {
    const signed = invoice('i1', 'p1');
    const waiting = invoice('i2', 'p2', { signing_mode: 'pc_batch' });
    const listed = restaurantTaxDocuments(
      rows({
        payments: [payment('p1'), payment('p2')],
        invoices: [signed, waiting],
        emails: [
          {
            invoice_id: 'i1',
            credit_note_id: null,
            status: 'sent',
            next_attempt_at: null,
            last_error: null,
            sent_at: '2026-12-05T05:00:00+00:00',
          },
        ],
      }),
      NOW,
    );
    expect(listed.payments.p1!.current).toMatchObject({
      ready: true,
      email: { status: 'sent', sentAt: '2026-12-05T05:00:00+00:00', canSendAgain: true },
    });
    expect(listed.payments.p2!.current).toMatchObject({ ready: false, email: null });
  });

  it('lets an email be sent again unless it goes within 5 minutes', () => {
    const email = (status: string, next: string | null) => ({
      invoice_id: 'i1',
      credit_note_id: null,
      status,
      next_attempt_at: next,
      last_error: status === 'refused' ? 'Refused by the mail service' : null,
      sent_at: null,
    });
    const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
    const canSend = (row: ReturnType<typeof email>) =>
      restaurantTaxDocuments(
        rows({ payments: [payment('p1')], invoices: [invoice('i1', 'p1')], emails: [row] }),
        NOW,
      ).payments.p1!.current!.email!.canSendAgain;
    expect(canSend(email('pending', at(60_000)))).toBe(false);
    expect(canSend(email('pending', at(SEND_AGAIN_AFTER_MS)))).toBe(false);
    expect(canSend(email('pending', at(SEND_AGAIN_AFTER_MS + 1_000)))).toBe(true);
    expect(canSend(email('refused', null))).toBe(true);
    expect(canSend(email('failed', null))).toBe(true);
    expect(canSend(email('no_recipient', null))).toBe(true);
  });

  it('says why a payment has no invoice: before GST invoices, or one still to be issued', () => {
    const listed = restaurantTaxDocuments(
      rows({
        payments: [
          payment('p1', { before_tax_invoices: true }),
          payment('p2'),
          payment('p3', { paid_at: null }),
        ],
        pending: [
          { kind: 'invoice', payment_id: 'p2', error: 'SERIES_FULL (MM/2026-27)', hold: null },
          {
            kind: 'credit_note',
            payment_id: 'p1',
            error: 'NO_TAX_INVOICE',
            hold: 'no_tax_invoice',
          },
          { kind: 'credit_note', payment_id: 'p3', error: 'INVOICE_PENDING', hold: null },
        ],
      }),
      NOW,
    );
    expect(listed.payments.p1).toMatchObject({
      missing: 'before_tax_invoices',
      current: null,
      creditNotesHeld: ['no_tax_invoice'],
      creditNotesWaiting: 0,
    });
    expect(listed.payments.p2).toMatchObject({
      missing: 'pending',
      pendingError: 'SERIES_FULL (MM/2026-27)',
    });
    expect(listed.payments.p3).toMatchObject({
      missing: null,
      creditNotesWaiting: 1,
      // Paid on falls back to when it was recorded.
      paidAt: '2026-12-05T04:00:00+00:00',
    });
  });

  it('lists credit notes newest first', () => {
    const inv = invoice('i1', 'p1');
    const older = creditNote('c1', inv, {
      total_paise: 1000,
      taxable_paise: 847,
      cgst_paise: 76,
      sgst_paise: 77,
      igst_paise: 0,
    });
    const newer = creditNote('c2', inv, {
      issued_at: '2026-12-08T04:00:00+00:00',
      total_paise: 1000,
      taxable_paise: 848,
      cgst_paise: 76,
      sgst_paise: 76,
      igst_paise: 0,
    });
    const listed = restaurantTaxDocuments(
      rows({ payments: [payment('p1')], invoices: [inv], creditNotes: [older, newer] }),
      NOW,
    );
    expect(listed.creditNotes.map((note) => note.id)).toEqual(['c2', 'c1']);
  });

  it('refuses rows it doesn’t know rather than show them wrongly', () => {
    expect(() =>
      restaurantTaxDocuments(
        rows({
          payments: [payment('p1')],
          invoices: [invoice('i1', 'p1')],
          emails: [
            {
              invoice_id: 'i1',
              credit_note_id: null,
              status: 'bounced',
              next_attempt_at: null,
              last_error: null,
              sent_at: null,
            },
          ],
        }),
      ),
    ).toThrow();
  });
});

describe('downloads', () => {
  it('give the restaurant the copy it receives, and the team either copy', () => {
    expect(deliverableVariant('pc_batch')).toBe('signed');
    expect(deliverableVariant('remote')).toBe('signed');
    expect(deliverableVariant('none')).toBe('unsigned');
    // Signed with the director's signature image as it is drawn: the drawn copy is final (SA-113).
    expect(deliverableVariant('image')).toBe('unsigned');
    expect(ownerDocumentHref('i1')).toBe('/admin/subscription/documents/i1');
    expect(teamDocumentHref('i1', 'unsigned')).toBe('/super/money/documents/i1?variant=unsigned');
    expect(waitingLabel('pc_batch')).toBe('Being signed');
    expect(waitingLabel('remote')).toBe('Being signed');
    expect(waitingLabel('none')).toBe('Being prepared');
    // Never "Being signed": nothing signs it after it is drawn, a minute or so after it is issued.
    expect(waitingLabel('image')).toBe('Being prepared');
  });

  it('read a document signed with the signature image, ready once its drawn copy queued its email', () => {
    const drawing = restaurantTaxDocuments(
      rows({
        payments: [payment('p1')],
        invoices: [invoice('i1', 'p1', { signing_mode: 'image' })],
      }),
      NOW,
    );
    expect(drawing.payments.p1!.invoices[0]).toMatchObject({ signingMode: 'image', ready: false });
    const drawn = restaurantTaxDocuments(
      rows({
        payments: [payment('p1')],
        invoices: [invoice('i1', 'p1', { signing_mode: 'image' })],
        emails: [
          {
            invoice_id: 'i1',
            credit_note_id: null,
            status: 'pending',
            next_attempt_at: NOW.toISOString(),
            last_error: null,
            sent_at: null,
          },
        ],
      }),
      NOW,
    );
    expect(drawn.payments.p1!.invoices[0]).toMatchObject({ signingMode: 'image', ready: true });
    expect(() =>
      restaurantTaxDocuments(
        rows({ invoices: [invoice('i1', 'p1', { signing_mode: 'stamp' })] }),
        NOW,
      ),
    ).toThrow();
  });
});

// The same cases as pgTAP 697: a refund of Rs 300 of a Rs 588.82 setup fee in Madhya Pradesh, then
// the rest.
describe('what a refund’s credit note will credit', () => {
  const invoiceOf = (over: Partial<CreditableInvoice> = {}): CreditableInvoice => ({
    financialYear: '2026-27',
    totalPaise: 58882,
    supplyType: 'intra',
    parts: { taxablePaise: 49900, cgstPaise: 4491, sgstPaise: 4491, igstPaise: 0 },
    creditedPaise: 0,
    creditedParts: { taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 },
    ...over,
  });
  const today = '2026-12-05';

  it('is the cumulative split, as the database issues it', () => {
    expect(
      refundCreditNotePreview({
        invoice: invoiceOf(),
        beforeTaxInvoices: false,
        refundPaise: 30000,
        today,
      }),
    ).toEqual({
      kind: 'issued',
      split: { taxablePaise: 25424, cgstPaise: 2288, sgstPaise: 2288, igstPaise: 0 },
    });
    const after = invoiceOf({
      creditedPaise: 30000,
      creditedParts: { taxablePaise: 25424, cgstPaise: 2288, sgstPaise: 2288, igstPaise: 0 },
    });
    expect(
      refundCreditNotePreview({
        invoice: after,
        beforeTaxInvoices: false,
        refundPaise: 28882,
        today,
      }),
    ).toEqual({
      kind: 'issued',
      split: { taxablePaise: 24476, cgstPaise: 2203, sgstPaise: 2203, igstPaise: 0 },
    });
    // The same as the forms' own copy of the split.
    expect(creditNoteSplit(30000, 28882, true)).toEqual({
      taxablePaise: 24476,
      cgstPaise: 2203,
      sgstPaise: 2203,
      igstPaise: 0,
    });
    // Crediting the rest in error takes exactly what is left, part by part.
    expect(remainingParts(after)).toEqual({
      taxablePaise: 24476,
      cgstPaise: 2203,
      sgstPaise: 2203,
      igstPaise: 0,
    });
    expect(remainingParts(invoiceOf())).toEqual(taxSplit(58882, true));
  });

  it('is IGST only outside the state', () => {
    const inter = invoiceOf({
      supplyType: 'inter',
      parts: { taxablePaise: 49900, cgstPaise: 0, sgstPaise: 0, igstPaise: 8982 },
    });
    expect(
      refundCreditNotePreview({
        invoice: inter,
        beforeTaxInvoices: false,
        refundPaise: 30000,
        today,
      }),
    ).toEqual({
      kind: 'issued',
      split: { taxablePaise: 25424, cgstPaise: 0, sgstPaise: 0, igstPaise: 4576 },
    });
  });

  it('is held, or waits, where the database holds it or waits', () => {
    const preview = (over: Partial<Parameters<typeof refundCreditNotePreview>[0]>) =>
      refundCreditNotePreview({
        invoice: invoiceOf(),
        beforeTaxInvoices: false,
        refundPaise: 30000,
        today,
        ...over,
      });
    expect(preview({ beforeTaxInvoices: true, invoice: null })).toEqual({
      kind: 'held',
      hold: 'no_tax_invoice',
    });
    expect(preview({ invoice: null })).toEqual({ kind: 'waits' });
    // 30 November after the invoice's year is the last day.
    expect(preview({ today: '2027-11-30' }).kind).toBe('issued');
    expect(preview({ today: '2027-12-01' })).toEqual({ kind: 'held', hold: 'time_limit' });
    expect(
      preview({
        invoice: invoiceOf({
          creditedPaise: 58882,
          creditedParts: { taxablePaise: 49900, cgstPaise: 4491, sgstPaise: 4491, igstPaise: 0 },
        }),
        refundPaise: 1,
      }),
    ).toEqual({ kind: 'held', hold: 'fully_credited' });
  });
});

describe('refusalMessage', () => {
  it('gives a foreseen refusal the database’s own words, dates as the screens print them', () => {
    expect(refusalMessage('INVOICE_FULLY_CREDITED')).toBe(
      'This invoice has been credited in full already.',
    );
    expect(refusalMessage('RECEIVED_BEFORE_TAX_INVOICES', '2026-12-17')).toBe(
      'Money received before 17 Dec 2026 was invoiced by hand (the MMH series). Record it as invoiced by hand.',
    );
    expect(refusalMessage('NOT_A_CODE')).toBe('Something went wrong. Try again.');
  });
});

describe('pendingIssueText', () => {
  it('words the codes a pending row keeps, and names the rest for the developer', () => {
    expect(pendingIssueText('SERIES_FULL (MM/2026-27)')).toBe(
      'The MM/2026-27 series has used all 99,999 numbers. Contact the developer to add a series.',
    );
    expect(pendingIssueText('INVOICE_PENDING')).toBe(
      'Its invoice isn’t issued yet: the credit note follows it.',
    );
    expect(pendingIssueText('NO_TAX_INVOICE')).toBe(
      'Paid before GST invoices began, so there is no MM invoice to credit. Ask the CA.',
    );
    expect(pendingIssueText('CREDIT_NOTE_TIME_LIMIT (2027-11-30)')).toBe(
      'Past 30 November after the invoice’s financial year. Ask the CA.',
    );
    expect(pendingIssueText('SQLSTATE 23514 (tax_invoices_printable)')).toBe(
      'Issuing it failed (SQLSTATE 23514 (tax_invoices_printable)). It is tried again by itself; if it keeps failing, ask the developer.',
    );
    expect(pendingIssueText('SOMETHING_NEW')).toMatch(/^Issuing it failed \(SOMETHING_NEW\)/);
  });
});
