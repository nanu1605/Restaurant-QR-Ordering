import { createHmac } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
  cancelSubscription,
  createPaymentLink,
  createPlan,
  createSubscription,
  fetchInvoice,
  fetchPayment,
  fetchPaymentLink,
  fetchPaymentRefunds,
  fetchRefund,
  fetchSubscriptionDetail,
  findPaymentLinks,
  isNotFound,
  listRefunds,
  listSubscriptionInvoices,
  listSubscriptions,
  RazorpayError,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  type RazorpayConfig,
} from '@/lib/razorpay/razorpay';

// Razorpay client and signature checks (spec §14.3–14.4, docs/DECISIONS.md P8-1).

const hmac = (message: string, secret: string) =>
  createHmac('sha256', secret).update(message).digest('hex');

function config(fetchImpl: typeof fetch): RazorpayConfig {
  return {
    keyId: 'rzp_test_key',
    keySecret: 'secret',
    baseUrl: 'https://api.razorpay.test/v1/',
    fetchImpl,
  };
}

function reply(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }));
}

describe('verifyWebhookSignature', () => {
  const body = '{"event":"subscription.charged","payload":{}}';

  it('accepts the signature of the raw body', () => {
    expect(verifyWebhookSignature(body, hmac(body, 'whsec'), 'whsec')).toBe(true);
  });

  it('rejects a changed body, another secret, a missing or short signature', () => {
    const signature = hmac(body, 'whsec');
    expect(verifyWebhookSignature(`${body} `, signature, 'whsec')).toBe(false);
    expect(verifyWebhookSignature(body, signature, 'other')).toBe(false);
    expect(verifyWebhookSignature(body, null, 'whsec')).toBe(false);
    expect(verifyWebhookSignature(body, signature.slice(0, 10), 'whsec')).toBe(false);
  });
});

describe('verifyCheckoutSignature', () => {
  it('checks payment id | subscription id with the key secret', () => {
    const signature = hmac('pay_1|sub_1', 'secret');
    expect(
      verifyCheckoutSignature({ paymentId: 'pay_1', subscriptionId: 'sub_1', signature }, 'secret'),
    ).toBe(true);
    expect(
      verifyCheckoutSignature({ paymentId: 'pay_1', subscriptionId: 'sub_2', signature }, 'secret'),
    ).toBe(false);
  });
});

describe('requests', () => {
  it('creates a subscription that starts later, with basic auth', async () => {
    const fetchImpl = reply(200, {
      id: 'sub_Abc1',
      status: 'created',
      short_url: 'https://rzp.io/x',
    });
    const entity = await createSubscription(config(fetchImpl), {
      planId: 'plan_Growth1',
      totalCount: 120,
      startAt: new Date('2026-10-10T09:30:00Z'),
      notes: { restaurant_id: 'r1', plan_code: 'growth', billing_cycle: 'monthly' },
    });
    expect(entity.id).toBe('sub_Abc1');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.razorpay.test/v1/subscriptions');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('rzp_test_key:secret').toString('base64')}`,
    );
    expect(JSON.parse(init.body as string)).toEqual({
      plan_id: 'plan_Growth1',
      total_count: 120,
      customer_notify: true,
      notes: { restaurant_id: 'r1', plan_code: 'growth', billing_cycle: 'monthly' },
      start_at: 1791624600,
    });
  });

  it('starts now when there is no start time', async () => {
    const fetchImpl = reply(200, { id: 'sub_Abc1', status: 'created' });
    await createSubscription(config(fetchImpl), {
      planId: 'plan_Growth1',
      totalCount: 10,
      startAt: null,
      notes: {},
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).not.toHaveProperty('start_at');
  });

  it('cancels at the end of the cycle', async () => {
    const fetchImpl = reply(200, { id: 'sub_Abc1', status: 'active' });
    await cancelSubscription(config(fetchImpl), 'sub_Abc1', true);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.razorpay.test/v1/subscriptions/sub_Abc1/cancel');
    expect(JSON.parse(init.body as string)).toEqual({ cancel_at_cycle_end: true });
  });

  it('creates a plan and a payment link', async () => {
    const plan = await createPlan(config(reply(200, { id: 'plan_New1' })), {
      cycle: 'yearly',
      name: 'MenuMesh Pro — yearly',
      amountPaise: 1799000,
      notes: { plan_code: 'pro' },
    });
    expect(plan.id).toBe('plan_New1');

    const fetchImpl = reply(200, {
      id: 'plink_1',
      short_url: 'https://rzp.io/l',
      status: 'created',
    });
    const link = await createPaymentLink(config(fetchImpl), {
      amountPaise: 149900,
      description: 'Setup fee',
      notes: { restaurant_id: 'r1', purpose: 'setup_fee' },
      customer: { name: 'Tandoor', email: 'owner@example.com' },
    });
    expect(link.short_url).toBe('https://rzp.io/l');
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      amount: 149900,
      currency: 'INR',
      notify: { email: true, sms: false },
    });
  });

  it('turns failures into RazorpayError with Razorpay’s description', async () => {
    const failing = reply(400, {
      error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' },
    });
    await expect(cancelSubscription(config(failing), 'sub_X1', false)).rejects.toMatchObject({
      kind: 'http',
      status: 400,
      message: 'Razorpay answered 400: The id provided does not exist',
    });

    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(cancelSubscription(config(down), 'sub_X1', false)).rejects.toMatchObject({
      kind: 'network',
    });

    const odd = reply(200, { id: 'not-a-subscription' });
    await expect(cancelSubscription(config(odd), 'sub_X1', false)).rejects.toBeInstanceOf(
      RazorpayError,
    );
  });
});

// Reads for payments the webhook missed (docs/DECISIONS.md SA-111).
describe('reads', () => {
  const urlOf = (fetchImpl: ReturnType<typeof reply>) =>
    (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[0];
  const methodOf = (fetchImpl: ReturnType<typeof reply>) =>
    (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].method;

  it('fetches a payment: what it paid for, how much, and whether money was taken', async () => {
    const fetchImpl = reply(200, {
      id: 'pay_Rec1',
      entity: 'payment',
      amount: 106082,
      currency: 'INR',
      status: 'captured',
      order_id: 'order_Rec1',
      invoice_id: 'inv_Rec1',
      method: 'card',
      captured: true,
      amount_refunded: 0,
      email: 'payer@example.test',
      created_at: 1791624600,
    });
    const payment = await fetchPayment(config(fetchImpl), 'pay_Rec1');
    expect(urlOf(fetchImpl)).toBe('https://api.razorpay.test/v1/payments/pay_Rec1');
    expect(methodOf(fetchImpl)).toBe('GET');
    expect(payment).toMatchObject({ amount: 106082, status: 'captured', invoice_id: 'inv_Rec1' });
    // A payment with no amount or time isn't one MenuMesh understands.
    await expect(
      fetchPayment(config(reply(200, { id: 'pay_Rec1', status: 'captured' })), 'pay_Rec1'),
    ).rejects.toMatchObject({ kind: 'response' });
  });

  it('fetches an invoice, a subscription with its notes, and a payment link', async () => {
    const invoiceFetch = reply(200, {
      id: 'inv_Rec1',
      subscription_id: 'sub_Rec1',
      payment_id: 'pay_Rec1',
      status: 'paid',
      amount: 106082,
      amount_paid: 106082,
      billing_start: 1791624600,
      billing_end: 1794303000,
      paid_at: 1791624700,
    });
    expect(await fetchInvoice(config(invoiceFetch), 'inv_Rec1')).toMatchObject({
      subscription_id: 'sub_Rec1',
      billing_start: 1791624600,
    });
    expect(urlOf(invoiceFetch)).toBe('https://api.razorpay.test/v1/invoices/inv_Rec1');

    const subscriptionFetch = reply(200, {
      id: 'sub_Rec1',
      status: 'active',
      paid_count: 2,
      notes: { restaurant_id: 'r1' },
    });
    expect(await fetchSubscriptionDetail(config(subscriptionFetch), 'sub_Rec1')).toMatchObject({
      paid_count: 2,
      notes: { restaurant_id: 'r1' },
    });
    // Razorpay sends empty notes as [].
    const bare = reply(200, { id: 'sub_Rec2', status: 'created', notes: [] });
    expect((await fetchSubscriptionDetail(config(bare), 'sub_Rec2')).notes).toEqual({});

    const linkFetch = reply(200, {
      id: 'plink_Rec1',
      short_url: 'https://rzp.io/l/x',
      status: 'paid',
      amount: 58882,
      amount_paid: 58882,
      order_id: 'order_Link1',
      notes: { restaurant_id: 'r1', purpose: 'setup_fee' },
      payments: [{ payment_id: 'pay_Link1', amount: 58882, status: 'captured', created_at: 1 }],
    });
    expect(await fetchPaymentLink(config(linkFetch), 'plink_Rec1')).toMatchObject({
      payments: [{ payment_id: 'pay_Link1' }],
    });
    expect(urlOf(linkFetch)).toBe('https://api.razorpay.test/v1/payment_links/plink_Rec1');
  });

  it('finds the payment links of a payment', async () => {
    const fetchImpl = reply(200, {
      payment_links: [
        { id: 'plink_Rec1', short_url: 'https://rzp.io/l/x', status: 'paid', amount: 58882 },
      ],
    });
    expect(await findPaymentLinks(config(fetchImpl), 'pay_Link1')).toHaveLength(1);
    expect(urlOf(fetchImpl)).toBe(
      'https://api.razorpay.test/v1/payment_links?payment_id=pay_Link1',
    );
    expect(await findPaymentLinks(config(reply(200, { payment_links: [] })), 'pay_X1')).toEqual([]);
  });

  it('lists subscriptions and a subscription’s invoices a page at a time', async () => {
    const subscriptionsFetch = reply(200, {
      entity: 'collection',
      count: 2,
      items: [
        { id: 'sub_Rec1', status: 'active', paid_count: 3, notes: { restaurant_id: 'r1' } },
        // An odd field is dropped, not the page.
        { id: 'sub_Rec2', status: 'created', paid_count: 'none', notes: 'x' },
      ],
    });
    const listed = await listSubscriptions(config(subscriptionsFetch), { count: 100, skip: 200 });
    expect(urlOf(subscriptionsFetch)).toBe(
      'https://api.razorpay.test/v1/subscriptions?count=100&skip=200',
    );
    expect(listed).toMatchObject([
      { id: 'sub_Rec1', paid_count: 3, notes: { restaurant_id: 'r1' } },
      { id: 'sub_Rec2', paid_count: null, notes: {} },
    ]);

    const invoicesFetch = reply(200, {
      entity: 'collection',
      count: 1,
      items: [{ id: 'inv_Rec1', status: 'paid', amount: 106082, payment_id: 'pay_Rec1' }],
    });
    expect(
      await listSubscriptionInvoices(config(invoicesFetch), 'sub_Rec1', { count: 100, skip: 0 }),
    ).toHaveLength(1);
    expect(urlOf(invoicesFetch)).toBe(
      'https://api.razorpay.test/v1/invoices?subscription_id=sub_Rec1&count=100&skip=0',
    );
  });

  it('fetches a refund, a payment’s refunds, and the account’s refunds a page at a time', async () => {
    const refundFetch = reply(200, {
      id: 'rfnd_Rec1',
      entity: 'refund',
      amount: 30000,
      currency: 'INR',
      payment_id: 'pay_Rec1',
      notes: [],
      status: 'processed',
      created_at: 1791711000,
    });
    expect(await fetchRefund(config(refundFetch), 'rfnd_Rec1')).toMatchObject({
      amount: 30000,
      payment_id: 'pay_Rec1',
      status: 'processed',
    });
    expect(urlOf(refundFetch)).toBe('https://api.razorpay.test/v1/refunds/rfnd_Rec1');
    expect(methodOf(refundFetch)).toBe('GET');
    // A refund with no payment or amount isn't one MenuMesh understands.
    await expect(
      fetchRefund(config(reply(200, { id: 'rfnd_Rec1', status: 'processed' })), 'rfnd_Rec1'),
    ).rejects.toMatchObject({ kind: 'response' });

    const collection = {
      entity: 'collection',
      count: 2,
      items: [
        {
          id: 'rfnd_Rec1',
          amount: 30000,
          currency: 'INR',
          payment_id: 'pay_Rec1',
          status: 'processed',
          created_at: 1791711000,
        },
        // An odd field is dropped, not the page.
        { id: 'rfnd_Rec2', amount: 'some', payment_id: 7, status: 'processed' },
      ],
    };
    const paymentRefunds = reply(200, collection);
    expect(await fetchPaymentRefunds(config(paymentRefunds), 'pay_Rec1')).toMatchObject([
      { id: 'rfnd_Rec1', amount: 30000 },
      { id: 'rfnd_Rec2', amount: 0, payment_id: '' },
    ]);
    expect(urlOf(paymentRefunds)).toBe(
      'https://api.razorpay.test/v1/payments/pay_Rec1/refunds?count=100',
    );

    const accountRefunds = reply(200, collection);
    expect(
      await listRefunds(config(accountRefunds), {
        from: 1791000000,
        to: 1791900000,
        count: 100,
        skip: 100,
      }),
    ).toHaveLength(2);
    expect(urlOf(accountRefunds)).toBe(
      'https://api.razorpay.test/v1/refunds?from=1791000000&to=1791900000&count=100&skip=100',
    );
  });

  it('tells an id Razorpay doesn’t know from other failures', async () => {
    const unknown = reply(400, {
      error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' },
    });
    const error = await fetchPayment(config(unknown), 'pay_Nope1').catch((e: unknown) => e);
    expect(isNotFound(error)).toBe(true);
    expect(isNotFound(new RazorpayError('Razorpay answered 404: Not found', 'http', 404))).toBe(
      true,
    );
    expect(isNotFound(new RazorpayError('Razorpay answered 401: Bad key', 'http', 401))).toBe(
      false,
    );
    expect(isNotFound(new RazorpayError('Razorpay did not answer in time', 'timeout'))).toBe(false);
    expect(isNotFound(new Error('does not exist'))).toBe(false);
  });
});
