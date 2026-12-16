import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sendTaxDocumentAgain } from '@/features/invoices/actions';
import {
  EMAIL_WINDOW_MS,
  runTaxDocumentJobs,
  startTaxDocumentJobs,
  TAX_DOCUMENT_RUN_LIMITS,
} from '@/features/invoices/document-jobs';
import { taxDocumentEmail, taxDocumentEmailKey } from '@/features/invoices/email';
import { renderTaxDocumentPdf } from '@/features/invoices/pdf/render';
import type { TaxDocumentSnapshot } from '@/features/invoices/pdf/snapshot';
import { dbErrorMessage, GENERIC_ERROR } from '@/lib/db-errors';
import { sendEmail, type EmailConfig, type EmailSend } from '@/lib/email/resend';
import { jobRun } from '@/lib/jobs';
import type { Database } from '@/types/database';

import { fakeSignaturePng } from '../fake-signature-image';
import {
  documentRow,
  intraInvoice,
  interInvoice,
  refundCreditNote,
  setupFeeInvoice,
} from './tax-document-fixtures';

// Emailing GST tax invoices and credit notes (docs/DECISIONS.md SA-109; the plan's issue 19): the
// Resend request with the PDF attached, the two emails' words and their escaping, and the job's
// rounds: issuing again, drawing, then the emails due one at a time and paced, what each of
// Resend's answers leaves, the 23 hours, the budgets, and one summary line a round. The database's
// side (what is due, the schedule, skip locked) is pgTAP 700's and 701's.

const next = vi.hoisted(() => ({ tasks: [] as (() => Promise<unknown>)[] }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => next.tasks.push(task),
}));
const cache = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/cache', () => cache);
const guards = vi.hoisted(() => ({
  requirePlatformPermission: vi.fn<(permission: string) => Promise<{ id: string }>>(async () => ({
    id: 'u1',
  })),
}));
vi.mock('@/lib/auth/guards', () => guards);
const db = vi.hoisted(() => ({ memberRpc: vi.fn(), admin: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: db.memberRpc }) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.admin }));
const mail = vi.hoisted(() => ({ config: null as unknown }));
vi.mock('@/lib/email/resend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/resend')>()),
  emailConfig: () => mail.config,
}));
vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env')>()),
  getPublicEnv: () => ({ NEXT_PUBLIC_APP_URL: APP }),
}));
// The renderer as it is, unless a case makes it throw for a document (a bug, say).
const renderer = vi.hoisted(() => ({ throwFor: new Map<string, Error>() }));
vi.mock('@/features/invoices/pdf/render', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/invoices/pdf/render')>();
  return {
    ...actual,
    renderTaxDocumentPdf: async (
      doc: TaxDocumentSnapshot,
      signature?: Parameters<typeof actual.renderTaxDocumentPdf>[1],
    ) => {
      const error = renderer.throwFor.get(doc.id);
      if (error) throw error;
      return actual.renderTaxDocumentPdf(doc, signature);
    },
  };
});

const APP = 'https://menumesh.test';
const OWNERS = ['accounts@example.test', 'owner@example.test'];
const PDF = Buffer.from('%PDF-1.7\nSample\n%%EOF\n');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// ─── Fakes ──────────────────────────────────────────────────────────────────

type Retried = { kind: 'invoice' | 'credit_note'; outcome: string };
type ToDraw = { kind: 'invoice' | 'credit_note'; id: string; number: string };
type Claimed = {
  id: string;
  kind: 'invoice' | 'credit_note';
  document_id: string;
  number: string;
  generation: number;
  attempt: number;
  first_attempt_at: string;
  recipients: string[];
  reply_to: string | null;
  sha256: string;
  pdf: string;
};
type Claim = { failed: number; no_recipient: number; email: Claimed | null };

/** An email the database gives for its try: the document's, first tried now, the PDF above. */
function claim(doc: TaxDocumentSnapshot, overrides: Partial<Claimed> = {}): Claim {
  return {
    failed: 0,
    no_recipient: 0,
    email: {
      id: `e${doc.id.slice(1)}`,
      kind: doc.kind,
      document_id: doc.id,
      number: doc.number,
      generation: 1,
      attempt: 1,
      first_attempt_at: new Date(Date.now()).toISOString(),
      recipients: OWNERS,
      reply_to: 'support@menumesh.in',
      sha256: sha256(PDF),
      pdf: PDF.toString('base64'),
      ...overrides,
    },
  };
}

/**
 * The service role's database: the job's four functions, answering in turn from what is given,
 * the documents' copies, the signature image's versions (`signatures`, by id), and storing a
 * PDF. `fail` gives a function an error; `unreadable` the reads of those documents' copies, and
 * `refuseStore` the storing of their PDFs. Each outcome answers as the database would (sent,
 * refused, pending for a try again, failed, no one).
 */
function fakeDb({
  retries = [],
  toDraw = [],
  documents = [],
  claims = [],
  signatures = {},
  fail,
  unreadable = [],
  refuseStore = [],
}: {
  retries?: (Retried | null)[];
  toDraw?: ToDraw[];
  documents?: TaxDocumentSnapshot[];
  claims?: Claim[];
  signatures?: Record<string, Uint8Array>;
  fail?: string;
  unreadable?: string[];
  refuseStore?: string[];
} = {}) {
  const rows = new Map(documents.map((doc) => [doc.id, { kind: doc.kind, row: documentRow(doc) }]));
  const waiting = { retries: [...retries], claims: [...claims] };
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown> = {}) => {
    if (fn === fail) return { data: null, error: { message: 'connection refused' } };
    switch (fn) {
      case 'tax_document_pending_retry':
        return { data: waiting.retries.shift() ?? null, error: null };
      case 'tax_documents_to_draw': {
        const left = toDraw.filter((doc) => !(args.p_exclude as string[]).includes(doc.id));
        return { data: left.slice(0, args.p_limit as number), error: null };
      }
      case 'invoice_signature_image': {
        const png = signatures[args.p_id as string];
        return {
          data: png
            ? { id: args.p_id, sha256: sha256(png), png: Buffer.from(png).toString('base64') }
            : null,
          error: null,
        };
      }
      case 'store_unsigned_tax_document': {
        if (refuseStore.includes(args.p_id as string)) {
          return { data: null, error: { code: '23514', message: 'violates check constraint' } };
        }
        const bytes = Buffer.from(args.p_pdf as string, 'base64');
        return { data: { stored: true, sha256: sha256(bytes), email_queued: true }, error: null };
      }
      case 'tax_document_email_claim':
        return {
          data: waiting.claims.shift() ?? { failed: 0, no_recipient: 0, email: null },
          error: null,
        };
      case 'tax_document_email_outcome': {
        const status = {
          sent: 'sent',
          refused: 'refused',
          retry: 'pending',
          expired: 'failed',
          no_recipient: 'no_recipient',
        };
        return { data: status[args.p_outcome as keyof typeof status], error: null };
      }
    }
    throw new Error(`Unexpected call: ${fn}`);
  });
  const from = (table: string) => ({
    select: () => ({
      eq: (_column: string, id: string) => ({
        maybeSingle: async () => {
          if (unreadable.includes(id))
            return { data: null, error: { message: 'connection reset' } };
          const found = rows.get(id);
          const kind = table === 'tax_invoices' ? 'invoice' : 'credit_note';
          return { data: found?.kind === kind ? found.row : null, error: null };
        },
      }),
    }),
  });
  const calls = (fn: string) =>
    rpc.mock.calls.filter(([name]) => name === fn).map(([, args]) => args ?? {});
  return { admin: { rpc, from } as unknown as SupabaseClient<Database>, rpc, calls };
}

/** One of Resend's answers. */
const answer = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as Response;
const accepted = () => answer(200, { id: 'email_1' });

type Reply = (init: RequestInit) => Response | Promise<Response>;

/** Resend, answering each call in turn from `replies`, then accepting. */
function resend(...replies: Reply[]) {
  const left = [...replies];
  return vi.fn(async (_url: RequestInfo | URL, init: RequestInit = {}) =>
    (left.shift() ?? accepted)(init),
  );
}
const sentBody = (fetchImpl: ReturnType<typeof resend>, call = 0) =>
  JSON.parse(fetchImpl.mock.calls[call]![1]!.body as string) as Record<string, unknown>;
const keySent = (fetchImpl: ReturnType<typeof resend>, call = 0) =>
  (fetchImpl.mock.calls[call]![1]!.headers as Record<string, string>)['Idempotency-Key'];

const config = (fetchImpl: typeof fetch): EmailConfig => ({
  apiKey: 're_test',
  from: 'MenuMesh <billing@menumesh.test>',
  baseUrl: 'https://resend.test',
  fetchImpl,
});

/** A round of the job, with no pause between sends unless the case gives one. */
const round = (
  admin: SupabaseClient<Database>,
  fetchImpl: typeof fetch | null,
  options: Partial<Parameters<typeof runTaxDocumentJobs>[1]> = {},
) =>
  runTaxDocumentJobs(admin, {
    email: fetchImpl ? config(fetchImpl) : null,
    appUrl: APP,
    run: jobRun(60_000),
    pauseMs: 0,
    ...options,
  });

let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[Symbol.for('menumesh.drain')];
  delete holder[Symbol.for('menumesh.jobGates')];
  delete holder[Symbol.for('menumesh.taxDocumentJobs')];
  renderer.throwFor.clear();
  next.tasks = [];
  cache.refresh.mockReset();
  db.memberRpc.mockReset();
  guards.requirePlatformPermission.mockClear();
  info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  // No pause outlives its run.
  if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

/** The round's one summary line, parsed. */
function summary(spy: ReturnType<typeof vi.spyOn>) {
  expect(spy).toHaveBeenCalledTimes(1);
  const [tag, line] = spy.mock.calls[0] as [string, string];
  expect(tag).toBe('[tax-documents]');
  expect(line).not.toContain('\n');
  return JSON.parse(line) as Record<string, unknown>;
}

// ─── Resend's request ───────────────────────────────────────────────────────

describe('the request to Resend', () => {
  it('carries the PDF as base64 under its file name, the reply address and the key', async () => {
    const fetchImpl = resend();
    const logged: EmailSend[] = [];
    const id = await sendEmail(
      { ...config(fetchImpl), log: async (send) => void logged.push(send) },
      {
        to: OWNERS,
        subject: 'Tax invoice MM/2026-27/00001 from MenuMesh',
        html: '<p>Hi</p>',
        text: 'Hi',
        replyTo: 'support@menumesh.in',
        attachments: [{ filename: 'MM-2026-27-00001.pdf', content: PDF }],
        idempotencyKey: 'tax_invoice/0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10/2',
      },
    );
    expect(id).toBe('email_1');
    expect(keySent(fetchImpl)).toBe('tax_invoice/0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10/2');
    expect(sentBody(fetchImpl)).toEqual({
      from: 'MenuMesh <billing@menumesh.test>',
      to: OWNERS,
      reply_to: 'support@menumesh.in',
      subject: 'Tax invoice MM/2026-27/00001 from MenuMesh',
      html: '<p>Hi</p>',
      text: 'Hi',
      attachments: [{ filename: 'MM-2026-27-00001.pdf', content: PDF.toString('base64') }],
    });
    // The log keeps the key's first part as the kind, and none of the PDF.
    expect(logged).toEqual([
      {
        kind: 'tax_invoice',
        to: OWNERS,
        status: 'sent',
        provider_id: 'email_1',
        http_status: null,
        error: null,
      },
    ]);
  });

  it('sends no attachments key when there are none, as every other email', async () => {
    for (const attachments of [undefined, []]) {
      const fetchImpl = resend();
      await sendEmail(config(fetchImpl), {
        to: OWNERS,
        subject: 'Hi',
        html: '<p>Hi</p>',
        text: 'Hi',
        attachments,
        idempotencyKey: 'lead/l1',
      });
      expect(sentBody(fetchImpl)).not.toHaveProperty('attachments');
    }
  });

  it('keys a document’s email by its kind and id, with the generation from the second', () => {
    const id = '0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10';
    expect(taxDocumentEmailKey('invoice', id, 1)).toBe(`tax_invoice/${id}`);
    expect(taxDocumentEmailKey('credit_note', id, 1)).toBe(`credit_note/${id}`);
    expect(taxDocumentEmailKey('invoice', id, 2)).toBe(`tax_invoice/${id}/2`);
    expect(taxDocumentEmailKey('credit_note', id, 7)).toBe(`credit_note/${id}/7`);
  });
});

// ─── The emails' words ──────────────────────────────────────────────────────

describe('the emails', () => {
  it('say what a tax invoice is for, paid when, with the Razorpay note', () => {
    const email = taxDocumentEmail(intraInvoice(), APP);
    expect(email.subject).toBe('Tax invoice MM/2026-27/00001 from MenuMesh');
    expect(email.text).toBe(
      [
        'MenuMesh has issued tax invoice MM/2026-27/00001 to Sample Kitchen Private Limited, dated 4 Dec 2026.',
        'It is for ₹1,060.82, paid on 4 Dec 2026: MenuMesh Growth plan subscription (monthly), 4 Dec 2026 to 3 Jan 2027.',
        'The invoice is attached as a PDF, and it is also on your Subscription page.',
        'Razorpay’s payment receipt is not a tax invoice.',
        'Reply to this email with questions.',
        'Subscription page: https://menumesh.test/admin/subscription',
        '— MenuMesh',
      ].join('\n\n'),
    );
    expect(email.html).toContain('>Tax invoice MM/2026-27/00001</h1>');
    expect(email.html).toContain(
      [
        '<p>MenuMesh has issued tax invoice MM/2026-27/00001 to Sample Kitchen Private Limited, dated 4 Dec 2026.</p>',
        '<p>It is for ₹1,060.82, paid on 4 Dec 2026: MenuMesh Growth plan subscription (monthly), 4 Dec 2026 to 3 Jan 2027.</p>',
        '<p>The invoice is attached as a PDF, and it is also on your Subscription page.</p>',
        '<p>Razorpay’s payment receipt is not a tax invoice.</p>',
        '<p>Reply to this email with questions.</p>',
      ].join('\n'),
    );
    expect(email.html).toContain(
      'class="mm-button" href="https://menumesh.test/admin/subscription"',
    );
    expect(email.html).toContain('>Open the subscription page</a>');
  });

  it('leave out the Razorpay note for money recorded by hand, and the day paid when unknown', () => {
    const { text } = taxDocumentEmail(
      setupFeeInvoice({ paymentSource: 'manual', paymentMode: 'upi', paidAt: null }),
      `${APP}/`,
    );
    expect(text).toContain(
      'It is for ₹588.82: MenuMesh setup fee (onboarding and printed QR codes).',
    );
    expect(text).not.toContain('Razorpay');
    expect(text).toContain('Subscription page: https://menumesh.test/admin/subscription');
  });

  it('say which invoice a credit note credits, how much, and when the refund went back', () => {
    const email = taxDocumentEmail(refundCreditNote(), APP);
    expect(email.subject).toBe('Credit note CN/2026-27/00001 from MenuMesh');
    expect(email.text).toBe(
      [
        'MenuMesh has issued credit note CN/2026-27/00001 to Sample Kitchen Private Limited, dated 9 Dec 2026.',
        'It credits ₹300.00 against tax invoice MM/2026-27/00003 dated 4 Dec 2026, for the refund made on 9 Dec 2026.',
        'The credit note is attached as a PDF, and it is also on your Subscription page.',
        'Reply to this email with questions.',
        'Subscription page: https://menumesh.test/admin/subscription',
        '— MenuMesh',
      ].join('\n\n'),
    );
    expect(email.html).toContain('>Credit note CN/2026-27/00001</h1>');
    expect(email.html).toContain(
      [
        '<p>MenuMesh has issued credit note CN/2026-27/00001 to Sample Kitchen Private Limited, dated 9 Dec 2026.</p>',
        '<p>It credits ₹300.00 against tax invoice MM/2026-27/00003 dated 4 Dec 2026, for the refund made on 9 Dec 2026.</p>',
        '<p>The credit note is attached as a PDF, and it is also on your Subscription page.</p>',
        '<p>Reply to this email with questions.</p>',
      ].join('\n'),
    );
    expect(email.html).toContain(
      'class="mm-button" href="https://menumesh.test/admin/subscription"',
    );
  });

  it('say why a credit note with no refund was issued', () => {
    const reissue = taxDocumentEmail(refundCreditNote({ reason: 'reissue', refund: null }), APP);
    expect(reissue.text).toContain(
      'It credits ₹300.00 against tax invoice MM/2026-27/00003 dated 4 Dec 2026, because that invoice was corrected and issued again.',
    );
    const inError = taxDocumentEmail(
      refundCreditNote({ reason: 'invoice_error', refund: null }),
      APP,
    );
    expect(inError.text).toContain('because that invoice was issued in error.');
  });

  it('escape every value in the HTML, and keep the text as it is', () => {
    const doc = interInvoice({
      recipient: { ...interInvoice().recipient, legalName: 'Sample <Foods> & "Sons" LLP\'s' },
      description: 'MenuMesh <b>Growth</b> plan',
    });
    const { html, text } = taxDocumentEmail(doc, `${APP}/?a="b"&c=<d>`);
    expect(html).toContain('to Sample &lt;Foods&gt; &amp; &quot;Sons&quot; LLP&#39;s, dated');
    expect(html).toContain('MenuMesh &lt;b&gt;Growth&lt;/b&gt; plan.</p>');
    expect(html).toContain(
      'href="https://menumesh.test/?a=&quot;b&quot;&amp;c=&lt;d&gt;/admin/subscription"',
    );
    // None of the values' own tags reach the HTML.
    expect(html).not.toMatch(/<\/?(?:b|d|foods)\b/i);
    expect(text).toContain('to Sample <Foods> & "Sons" LLP\'s, dated');
  });
});

// ─── The job's rounds ───────────────────────────────────────────────────────

describe('a round of the tax documents job', () => {
  it('issues again what is due, draws what has no PDF, then sends what is due, logging one line', async () => {
    const drawn = interInvoice();
    const invoice = intraInvoice();
    const { admin, rpc, calls } = fakeDb({
      retries: [
        { kind: 'invoice', outcome: 'issued' },
        { kind: 'credit_note', outcome: 'pending' },
        { kind: 'credit_note', outcome: 'held' },
      ],
      toDraw: [{ kind: 'invoice', id: drawn.id, number: drawn.number }],
      documents: [drawn, invoice],
      claims: [claim(invoice)],
    });
    const fetchImpl = resend();

    await expect(round(admin, fetchImpl)).resolves.toEqual({
      issued: { tried: 3, issued: 1, pending: 1, held: 1 },
      pdfs: { drawn: 1, failed: [] },
      emails: { sent: 1, alreadySent: 0, refused: 0, retried: 0, failed: 0, noRecipient: 0 },
    });
    expect(rpc.mock.calls.map(([fn]) => fn)).toEqual([
      'tax_document_pending_retry',
      'tax_document_pending_retry',
      'tax_document_pending_retry',
      'tax_document_pending_retry',
      'tax_documents_to_draw',
      'store_unsigned_tax_document',
      'tax_document_email_claim',
      'tax_document_email_outcome',
      'tax_document_email_claim',
    ]);
    expect(calls('tax_documents_to_draw')).toEqual([{ p_limit: 20, p_exclude: [] }]);
    const [stored] = calls('store_unsigned_tax_document');
    expect(stored).toMatchObject({ p_kind: 'invoice', p_id: drawn.id });
    expect(
      Buffer.from(stored!.p_pdf as string, 'base64')
        .subarray(0, 5)
        .toString(),
    ).toBe('%PDF-');

    // The email: to the addresses the claim gave, replies to support, the PDF under its number.
    expect(keySent(fetchImpl)).toBe(`tax_invoice/${invoice.id}`);
    expect(sentBody(fetchImpl)).toEqual({
      from: 'MenuMesh <billing@menumesh.test>',
      to: OWNERS,
      reply_to: 'support@menumesh.in',
      ...taxDocumentEmail(invoice, APP),
      attachments: [{ filename: 'MM-2026-27-00001.pdf', content: PDF.toString('base64') }],
    });
    expect(calls('tax_document_email_outcome')).toEqual([
      {
        p_email_id: `e${invoice.id.slice(1)}`,
        p_generation: 1,
        p_attempt: 1,
        p_outcome: 'sent',
        p_provider_id: 'email_1',
      },
    ]);

    // One line for the round, of counts and numbers: no addresses, names or bytes.
    expect(summary(info)).toEqual({
      issued: { tried: 3, issued: 1, pending: 1, held: 1 },
      pdfs: { drawn: 1, failed: [] },
      emails: { sent: 1, alreadySent: 0, refused: 0, retried: 0, failed: 0, noRecipient: 0 },
    });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/@|Sample|JVBER/);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('draws a document signed with the signature image with the version it names, and sends that PDF', async () => {
    const imageId = '9b1f3c2d-4e5a-4b6c-8d7e-0f1a2b3c4d5e';
    const png = fakeSignaturePng();
    const signed = interInvoice({ signingMode: 'image', signatureImageId: imageId });
    const { admin, rpc, calls } = fakeDb({
      toDraw: [{ kind: 'invoice', id: signed.id, number: signed.number }],
      documents: [signed],
      signatures: { [imageId]: png },
    });
    await expect(round(admin, null)).resolves.toMatchObject({ pdfs: { drawn: 1, failed: [] } });
    expect(rpc.mock.calls.map(([fn]) => fn)).toEqual([
      'tax_document_pending_retry',
      'tax_documents_to_draw',
      'invoice_signature_image',
      'store_unsigned_tax_document',
    ]);
    expect(calls('invoice_signature_image')).toEqual([{ p_id: imageId }]);
    // The PDF stored is the one drawn with that version: the copy the restaurant receives, whose
    // email the database queues as it stores it (pgTAP 706), as for one that isn't signed.
    const [stored] = calls('store_unsigned_tax_document');
    expect(Buffer.from(stored!.p_pdf as string, 'base64')).toEqual(
      Buffer.from(await renderTaxDocumentPdf(signed, { id: imageId, png })),
    );

    // Its version missing: not drawn, left alone, named; never drawn without it.
    const missing = fakeDb({
      toDraw: [{ kind: 'invoice', id: signed.id, number: signed.number }],
      documents: [signed],
    });
    await expect(round(missing.admin, null)).resolves.toMatchObject({
      pdfs: { drawn: 0, failed: [signed.number] },
    });
    expect(missing.calls('store_unsigned_tax_document')).toEqual([]);
  });

  it('sends a second queueing under its generation’s key', async () => {
    const invoice = intraInvoice();
    const { admin } = fakeDb({ documents: [invoice], claims: [claim(invoice, { generation: 2 })] });
    const fetchImpl = resend();
    await round(admin, fetchImpl);
    expect(keySent(fetchImpl)).toBe(`tax_invoice/${invoice.id}/2`);

    const note = refundCreditNote();
    const second = fakeDb({ documents: [note], claims: [claim(note)] });
    const noteFetch = resend();
    await round(second.admin, noteFetch);
    expect(keySent(noteFetch)).toBe(`credit_note/${note.id}`);
    expect(sentBody(noteFetch)).toMatchObject({
      subject: 'Credit note CN/2026-27/00001 from MenuMesh',
      attachments: [{ filename: 'CN-2026-27-00001.pdf' }],
    });
  });

  it.each([
    [
      '400',
      'refused',
      () => answer(400, { name: 'validation_error', message: 'Invalid `from` field' }),
    ],
    [
      '422',
      'refused',
      () =>
        answer(422, {
          name: 'validation_error',
          message: 'Invalid `to` field: owner@example.test',
        }),
    ],
    [
      '409 for a key it sent under',
      'sent',
      () => answer(409, { name: 'invalid_idempotent_request', message: 'The key was used before' }),
    ],
    [
      '409 while still busy with the key',
      'retry',
      () => answer(409, { name: 'concurrent_idempotent_requests', message: 'In progress' }),
    ],
    ['429', 'retry', () => answer(429, { name: 'rate_limit_exceeded' })],
    ['500', 'retry', () => answer(500, { name: 'application_error' })],
    ['503', 'retry', () => answer(503, { name: 'service_unavailable' })],
    [
      'silence (a network error)',
      'retry',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ] as [string, string, Reply][])('records Resend’s %s as %s', async (_case, outcome, reply) => {
    const invoice = intraInvoice();
    const { admin, calls } = fakeDb({ documents: [invoice], claims: [claim(invoice)] });
    const result = await round(admin, resend(reply));

    const [recorded] = calls('tax_document_email_outcome');
    expect(recorded).toMatchObject({ p_outcome: outcome, p_attempt: 1, p_generation: 1 });
    if (outcome === 'sent') {
      // Resend held an email for the key: sent, with no id of its own and no error.
      expect(recorded).not.toHaveProperty('p_provider_id');
      expect(recorded).not.toHaveProperty('p_error');
      expect(result.emails).toMatchObject({ sent: 0, alreadySent: 1 });
    } else {
      expect(recorded!.p_error).toMatch(/^Resend (answered|could not be reached)/);
      // Resend's answer may name an address: the database scrubs it (scrub_email_error), and the
      // log line never has it.
      expect(result.emails).toMatchObject(outcome === 'refused' ? { refused: 1 } : { retried: 1 });
    }
    expect(JSON.stringify(info.mock.calls)).not.toContain('@');
  });

  it('never sends an email 23 hours or more after its first try: it fails instead', async () => {
    const invoice = intraInvoice();
    const late = new Date(Date.now() - EMAIL_WINDOW_MS).toISOString();
    const { admin, calls } = fakeDb({
      documents: [invoice],
      claims: [claim(invoice, { first_attempt_at: late, attempt: 7 })],
    });
    const fetchImpl = resend();

    const result = await round(admin, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(calls('tax_document_email_outcome')).toEqual([
      expect.objectContaining({ p_outcome: 'expired', p_attempt: 7 }),
    ]);
    expect(result.emails).toMatchObject({ failed: 1, sent: 0 });

    const inTime = new Date(Date.now() - EMAIL_WINDOW_MS + 60_000).toISOString();
    const second = fakeDb({
      documents: [invoice],
      claims: [claim(invoice, { first_attempt_at: inTime, attempt: 7 })],
    });
    const lastFetch = resend();
    await round(second.admin, lastFetch);
    expect(lastFetch).toHaveBeenCalledOnce();
  });

  it('counts what the claim failed or found no one to send to', async () => {
    const { admin } = fakeDb({ claims: [{ failed: 2, no_recipient: 1, email: null }] });
    await expect(round(admin, resend())).resolves.toMatchObject({
      emails: { failed: 2, noRecipient: 1, sent: 0 },
    });
    expect(summary(info)).toMatchObject({ emails: { failed: 2, noRecipient: 1 } });
  });

  it('starts sends at least 600 ms apart, and adds no pause after a slow one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const docs = [intraInvoice(), interInvoice(), setupFeeInvoice()];
    const { admin } = fakeDb({ documents: docs, claims: docs.map((doc) => claim(doc)) });
    const starts: number[] = [];
    const fetchImpl = resend(
      async () => {
        starts.push(Date.now());
        // The first answers after a second.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return accepted();
      },
      () => (starts.push(Date.now()), accepted()),
      () => (starts.push(Date.now()), accepted()),
    );

    const running = round(admin, fetchImpl, { pauseMs: 600, run: jobRun(60_000) });
    await vi.runAllTimersAsync();
    await expect(running).resolves.toMatchObject({ emails: { sent: 3 } });
    expect(starts.map((at) => at - starts[0]!)).toEqual([0, 1_000, 1_600]);
  });

  it('takes at most its count of each step a round, and leaves the rest to the next', async () => {
    const docs = [intraInvoice(), interInvoice(), setupFeeInvoice()];
    const { admin, calls } = fakeDb({
      retries: [
        { kind: 'invoice', outcome: 'pending' },
        { kind: 'invoice', outcome: 'pending' },
        { kind: 'invoice', outcome: 'pending' },
      ],
      documents: docs,
      claims: docs.map((doc) => claim(doc)),
    });
    const fetchImpl = resend();
    const result = await round(admin, fetchImpl, {
      limits: { ...TAX_DOCUMENT_RUN_LIMITS, retries: 2, sends: 2 },
    });
    expect(result.issued.tried).toBe(2);
    expect(calls('tax_document_pending_retry')).toHaveLength(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // The third email isn't even taken: it stays due for the next round.
    expect(calls('tax_document_email_claim')).toHaveLength(2);
    expect(TAX_DOCUMENT_RUN_LIMITS).toEqual({ retries: 20, draws: 20, sends: 50 });
  });

  it('starts nothing once its time is up, and finishes the send it started', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const docs = [intraInvoice(), interInvoice(), setupFeeInvoice()];
    const { admin, calls } = fakeDb({ documents: docs, claims: docs.map((doc) => claim(doc)) });
    const fetchImpl = resend();

    // Sends start at 0 and 600 ms; the third would start at 1,200 ms, past the budget.
    const running = round(admin, fetchImpl, { pauseMs: 600, run: jobRun(1_000) });
    await vi.runAllTimersAsync();
    await expect(running).resolves.toMatchObject({ emails: { sent: 2 } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(calls('tax_document_email_claim')).toHaveLength(2);
    expect(calls('tax_document_email_outcome')).toHaveLength(2);
  });

  it('ends its sends after three of Resend’s failures in a row, for the next round', async () => {
    const docs = [intraInvoice(), interInvoice(), setupFeeInvoice(), refundCreditNote()];
    const { admin, calls } = fakeDb({ documents: docs, claims: docs.map((doc) => claim(doc)) });
    const failing = () => answer(503, { name: 'service_unavailable' });
    const result = await round(admin, resend(failing, failing, failing));

    expect(result).toMatchObject({ stopped: 'unavailable', emails: { retried: 3, sent: 0 } });
    expect(calls('tax_document_email_claim')).toHaveLength(3);
    expect(summary(info)).toMatchObject({ stopped: 'unavailable' });
    expect(error).not.toHaveBeenCalled();
  });

  it('pauses the emails for 30 minutes after three refusals in a row: the setup, not addresses', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const docs = [intraInvoice(), interInvoice(), setupFeeInvoice(), refundCreditNote()];
    const { admin, calls } = fakeDb({ documents: docs, claims: docs.map((doc) => claim(doc)) });
    const refusing = () =>
      answer(422, { name: 'validation_error', message: 'Invalid `from` field' });
    const result = await round(admin, resend(refusing, refusing, refusing));

    expect(result).toMatchObject({ stopped: 'refused', emails: { refused: 3 } });
    expect(summary(error)).toMatchObject({ stopped: 'refused' });
    expect(info).not.toHaveBeenCalled();

    // The next round, still within the 30 minutes, issues and draws but takes no email.
    const later = fakeDb({ documents: docs, claims: [claim(docs[3]!)] });
    vi.setSystemTime(Date.now() + 29 * 60_000);
    await round(later.admin, resend());
    expect(later.calls('tax_document_pending_retry')).toHaveLength(1);
    expect(later.calls('tax_document_email_claim')).toHaveLength(0);
    vi.setSystemTime(Date.now() + 60_000);
    await expect(round(later.admin, resend())).resolves.toMatchObject({ emails: { sent: 1 } });
    expect(calls('tax_document_email_claim')).toHaveLength(3);
  });

  it('leaves alone a document it can’t draw for six hours, naming it in an error line', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const broken = interInvoice({ description: 'MenuMesh Growth plan \u0007' });
    const toDraw = [{ kind: 'invoice' as const, id: broken.id, number: broken.number }];
    const { admin, calls } = fakeDb({ toDraw, documents: [broken] });

    await expect(round(admin, null)).resolves.toMatchObject({
      pdfs: { drawn: 0, failed: ['MM/2026-27/00002'] },
    });
    expect(calls('store_unsigned_tax_document')).toHaveLength(0);
    expect(summary(error)).toMatchObject({ pdfs: { failed: ['MM/2026-27/00002'] } });

    // Left out of the next rounds' lists, and asked for again after six hours.
    error.mockClear();
    await expect(round(admin, null)).resolves.toMatchObject({ pdfs: { drawn: 0, failed: [] } });
    expect(calls('tax_documents_to_draw')[1]).toEqual({ p_limit: 20, p_exclude: [broken.id] });
    expect(error).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 6 * 60 * 60_000);
    await round(admin, null);
    expect(calls('tax_documents_to_draw')[2]).toEqual({ p_limit: 20, p_exclude: [] });
  });

  it('issues and draws without Resend, and leaves the emails waiting', async () => {
    const drawn = interInvoice();
    const { admin, rpc } = fakeDb({
      retries: [{ kind: 'invoice', outcome: 'issued' }],
      toDraw: [{ kind: 'invoice', id: drawn.id, number: drawn.number }],
      documents: [drawn],
    });
    await expect(round(admin, null)).resolves.toMatchObject({
      issued: { issued: 1 },
      pdfs: { drawn: 1 },
    });
    expect(rpc.mock.calls.map(([fn]) => fn)).not.toContain('tax_document_email_claim');
  });

  it('logs nothing for a round with nothing to do', async () => {
    const { admin } = fakeDb();
    await round(admin, resend());
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('ends a step at a database failure, and still goes on to the steps after it', async () => {
    for (const fail of ['tax_document_pending_retry', 'tax_documents_to_draw']) {
      error.mockClear();
      const invoice = intraInvoice();
      const { admin, rpc } = fakeDb({
        retries: [{ kind: 'invoice', outcome: 'issued' }],
        documents: [invoice],
        claims: [claim(invoice)],
        fail,
      });
      const fetchImpl = resend();
      await expect(round(admin, fetchImpl)).resolves.toMatchObject({
        stopped: 'database',
        emails: { sent: 1 },
      });
      expect(summary(error)).toMatchObject({ stopped: 'database', emails: { sent: 1 } });
      // The failing step asked once; the next ones went on, and the due email went.
      expect(rpc.mock.calls.filter(([fn]) => fn === fail)).toHaveLength(1);
      expect(rpc.mock.calls.map(([fn]) => fn)).toContain('tax_documents_to_draw');
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it('ends its sends at a database failure, with one error line, leaving the rest to the next round', async () => {
    for (const fail of ['tax_document_email_claim', 'tax_document_email_outcome']) {
      error.mockClear();
      const invoice = intraInvoice();
      const { admin, rpc } = fakeDb({
        retries: [{ kind: 'invoice', outcome: 'issued' }],
        documents: [invoice],
        claims: [claim(invoice), claim(invoice)],
        fail,
      });
      const fetchImpl = resend();
      await expect(round(admin, fetchImpl)).resolves.toMatchObject({ stopped: 'database' });
      expect(summary(error)).toMatchObject({ stopped: 'database' });
      // Nothing after the failing call.
      expect(rpc.mock.calls.at(-1)![0]).toBe(fail);
      // A send that couldn't be recorded goes again under its key: Resend sends no other.
      expect(fetchImpl).toHaveBeenCalledTimes(fail === 'tax_document_email_outcome' ? 1 : 0);
    }
  });

  it('holds back no other document for one it couldn’t draw, whatever stopped it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // A bug in the renderer for one, the database refusing to store another's PDF, a copy that
    // can't be read for a third; the fourth is drawn, and the email due goes.
    const buggy = interInvoice();
    const refused = setupFeeInvoice();
    const unread = refundCreditNote();
    const fine = intraInvoice({
      id: '4d5e6f7a-8b9c-4d1e-8f2a-6b7c8d9e0f1a',
      number: 'MM/2026-27/00004',
    });
    const due = intraInvoice();
    renderer.throwFor.set(
      buggy.id,
      new TypeError("Cannot read properties of undefined (reading 'width')"),
    );
    const toDraw = [buggy, refused, unread, fine].map(({ kind, id, number }) => ({
      kind,
      id,
      number,
    }));
    const { admin, calls } = fakeDb({
      toDraw,
      documents: [buggy, refused, unread, fine, due],
      claims: [claim(due)],
      refuseStore: [refused.id],
      unreadable: [unread.id],
    });
    const fetchImpl = resend();

    const result = await round(admin, fetchImpl);
    expect(result).toEqual({
      issued: { tried: 0, issued: 0, pending: 0, held: 0 },
      pdfs: { drawn: 1, failed: [buggy.number, refused.number, unread.number] },
      emails: { sent: 1, alreadySent: 0, refused: 0, retried: 0, failed: 0, noRecipient: 0 },
    });
    expect(calls('store_unsigned_tax_document').map((args) => args.p_id)).toEqual([
      refused.id,
      fine.id,
    ]);
    expect(fetchImpl).toHaveBeenCalledOnce();
    // One error line for the round, naming the documents and nothing of what went wrong.
    expect(summary(error)).toMatchObject({
      pdfs: { failed: [buggy.number, refused.number, unread.number] },
      emails: { sent: 1 },
    });
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/width|constraint|reset|Sample/);
    expect(info).not.toHaveBeenCalled();

    // Left out of the next rounds for six hours, and quiet meanwhile.
    error.mockClear();
    await round(admin, null);
    expect(calls('tax_documents_to_draw')[1]).toEqual({
      p_limit: 20,
      p_exclude: [buggy.id, refused.id, unread.id],
    });
    expect(error).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 6 * 60 * 60_000);
    await round(admin, null);
    expect(calls('tax_documents_to_draw')[2]).toEqual({ p_limit: 20, p_exclude: [] });
  });

  it('sends only to addresses, and records no one to send to when none is left', async () => {
    const invoice = intraInvoice();
    const note = refundCreditNote();
    const { admin, calls } = fakeDb({
      documents: [invoice, note],
      claims: [
        claim(invoice, { recipients: ['a,b<x>@example.test', 'owner@example.test'] }),
        claim(note, { recipients: ['a,b<x>@example.test', 'kitchen'] }),
      ],
    });
    const fetchImpl = resend();

    await expect(round(admin, fetchImpl)).resolves.toMatchObject({
      emails: { sent: 1, noRecipient: 1, refused: 0 },
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(sentBody(fetchImpl).to).toEqual(['owner@example.test']);
    expect(calls('tax_document_email_outcome').map((args) => args.p_outcome)).toEqual([
      'sent',
      'no_recipient',
    ]);
    expect(JSON.stringify(info.mock.calls)).not.toContain('@');
  });

  it('tries again later an email whose copy can’t be read, and sends the next', async () => {
    const unread = intraInvoice();
    const other = interInvoice();
    const { admin, calls } = fakeDb({
      documents: [unread, other],
      claims: [claim(unread), claim(other)],
      unreadable: [unread.id],
    });
    const fetchImpl = resend();

    await expect(round(admin, fetchImpl)).resolves.toMatchObject({
      emails: { sent: 1, retried: 1 },
    });
    expect(
      calls('tax_document_email_outcome').map((args) => [args.p_outcome, args.p_error ?? null]),
    ).toEqual([
      ['retry', 'The document’s copy could not be read'],
      ['sent', null],
    ]);
    expect(keySent(fetchImpl)).toBe(`tax_invoice/${other.id}`);
  });

  it('doesn’t send a PDF that didn’t arrive whole, or an email whose copy can’t be read', async () => {
    const invoice = intraInvoice();
    const { admin, calls } = fakeDb({
      documents: [invoice],
      claims: [claim(invoice, { sha256: sha256(Buffer.from('other')) }), claim(interInvoice())],
    });
    const fetchImpl = resend();
    await expect(round(admin, fetchImpl)).resolves.toMatchObject({ emails: { retried: 2 } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(
      calls('tax_document_email_outcome').map((args) => [args.p_outcome, args.p_error]),
    ).toEqual([
      ['retry', 'The PDF did not arrive whole'],
      ['retry', 'The document’s copy could not be read'],
    ]);
  });

  it('sends no reply address that isn’t one', async () => {
    const invoice = intraInvoice();
    for (const replyTo of [null, 'support', 'a@b.test\r\nBcc: x@y.test']) {
      const { admin } = fakeDb({
        documents: [invoice],
        claims: [claim(invoice, { reply_to: replyTo })],
      });
      const fetchImpl = resend();
      await round(admin, fetchImpl);
      expect(sentBody(fetchImpl)).not.toHaveProperty('reply_to');
    }
  });
});

// ─── Starting a run, and "Send again" ───────────────────────────────────────

describe('starting the job from an action', () => {
  it('runs a round after the answer, through the same job', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const invoice = intraInvoice();
    const fake = fakeDb({ documents: [invoice], claims: [claim(invoice)] });
    db.admin = fake.admin;
    const fetchImpl = resend();
    mail.config = config(fetchImpl);

    startTaxDocumentJobs();
    expect(next.tasks).toHaveLength(1);
    expect(fake.rpc).not.toHaveBeenCalled();
    const running = next.tasks[0]!();
    await vi.runAllTimersAsync();
    await running;
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fake.calls('tax_document_email_outcome')).toHaveLength(1);
  });
});

describe('Send again', () => {
  const ID = '0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10';

  it('queues the email again under a new key, and starts the job (money.record)', async () => {
    db.memberRpc.mockResolvedValue({
      data: { kind: 'invoice', id: ID, number: 'MM/2026-27/00001', generation: 2 },
      error: null,
    });
    await expect(sendTaxDocumentAgain(ID)).resolves.toEqual({
      ok: true,
      data: { kind: 'invoice', id: ID, number: 'MM/2026-27/00001', generation: 2 },
    });
    expect(guards.requirePlatformPermission).toHaveBeenCalledWith('money.record');
    expect(db.memberRpc).toHaveBeenCalledWith('platform_send_tax_document_again', {
      p_document_id: ID,
    });
    expect(next.tasks).toHaveLength(1);
    expect(cache.refresh).toHaveBeenCalled();
  });

  it('asks nothing for an id that isn’t one', async () => {
    await expect(sendTaxDocumentAgain('MM/2026-27/00001')).resolves.toEqual({
      ok: false,
      error: GENERIC_ERROR,
      fieldErrors: undefined,
    });
    expect(db.memberRpc).not.toHaveBeenCalled();
    expect(next.tasks).toHaveLength(0);
  });

  it('says why the database refused, and starts nothing', async () => {
    db.memberRpc.mockResolvedValue({
      data: null,
      error: { code: 'P0001', message: 'EMAIL_PENDING', details: 'MM/2026-27/00001' },
    });
    await expect(sendTaxDocumentAgain(ID)).resolves.toMatchObject({
      ok: false,
      error:
        'The email of MM/2026-27/00001 is on its way already: it is being sent, or will be within 5 minutes. Refresh the page then.',
      code: 'EMAIL_PENDING',
    });
    expect(next.tasks).toHaveLength(0);
  });

  it('has words for every refusal the database gives', () => {
    const migrations = readdirSync('supabase/migrations')
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .map((name) => readFileSync(`supabase/migrations/${name}`, 'utf8'));
    const latest = [...migrations]
      .reverse()
      .find((text) => text.includes('function public.platform_send_tax_document_again('))!;
    const start = latest.indexOf('function public.platform_send_tax_document_again(');
    const body = latest.slice(start, latest.indexOf('\n$$;', start));
    const codes = [...body.matchAll(/private\.fail\('([A-Z_]+)'/g)].map((m) => m[1]!);
    expect(codes.sort()).toEqual([
      'EMAIL_NOT_QUEUED',
      'EMAIL_PENDING',
      'NOT_FOUND',
      'NO_EMAIL_RECIPIENT',
    ]);
    for (const code of codes) {
      expect(
        dbErrorMessage({ code: 'P0001', message: code, details: 'MM/2026-27/00001' }),
        code,
      ).toBeTruthy();
    }
    expect(
      dbErrorMessage({ code: 'P0001', message: 'NO_EMAIL_RECIPIENT', details: 'CN/2026-27/00004' }),
    ).toBe(
      'There’s no one to send CN/2026-27/00004 to: the restaurant has no active owner, and no email address or not a valid one. Add or correct its address first, or download the PDF and send it yourself.',
    );
  });
});
