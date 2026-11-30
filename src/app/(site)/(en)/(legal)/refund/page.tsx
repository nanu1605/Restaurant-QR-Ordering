import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Refunds and cancellation',
  description: 'How the free trial, cancelling a plan and refunds work.',
};

/** Drawn from the owner's Terms of Service, Sections 6.2 and 7.4 to 7.6 (docs/DECISIONS.md W-21). */
export default function RefundPage() {
  return (
    <>
      <h1>Refunds and cancellation</h1>
      <p>Effective date: 2 December 2026 · Last updated: 2 December 2026</p>
      <p>
        This page summarises how cancelling and refunds work for restaurants that pay for MenuMesh,
        a service of JAINAV INFOTECH PRIVATE LIMITED. The Terms of Service (menumesh.in/terms)
        govern; Diners pay restaurants directly and are never charged by MenuMesh.
      </p>
      <section>
        <h2>Free trial</h2>
        <p>
          A new restaurant can try MenuMesh free for 14 days on the Growth plan. No payment details
          are needed, and nothing is charged during the trial. If you set up autopay during the
          trial, the first charge is made when the trial ends; stop autopay before then and nothing
          is charged.
        </p>
      </section>
      <section>
        <h2>Cancelling a plan</h2>
        <p>
          The owner can cancel a subscription at any time on the Subscription page in MenuMesh, or
          by writing to support@menumesh.in. Cancelling takes effect at the end of the period
          already paid for: access continues until then, and autopay stops. You may also revoke the
          mandate in your bank or UPI app. To close your restaurant’s account itself, write to us.
        </p>
      </section>
      <section>
        <h2>Refunds</h2>
        <p>Except as the Terms of Service state or the law requires:</p>
        <p>
          (a) all fees are non-refundable, and no refund or credit is given for part of a billing
          period, unused tables or logins, downgrades, time in read-only mode or suspension caused
          by the restaurant, or not using the service;
        </p>
        <p>
          (b) the one-time setup fee is non-refundable once onboarding has begun or the printed QR
          codes have been handed over;
        </p>
        <p>
          (c) if we end a restaurant’s account without cause, or withdraw a core feature of a paid
          plan during a prepaid period, we refund the unused part of the prepaid subscription fees
          pro rata;
        </p>
        <p>
          (d) an amount charged in error, such as a duplicate charge, is refunded after we check it,
          normally within 7 to 10 business days, to the original payment method.
        </p>
      </section>
      <section>
        <h2>How to ask for a refund</h2>
        <p>
          Write to support@menumesh.in within 30 days of the charge, with your restaurant’s name and
          the date and amount of the payment. GST on a refunded amount is adjusted by a credit note,
          as the GST laws require.
        </p>
      </section>
      <section>
        <h2>Contact</h2>
        <p>
          Billing questions: support@menumesh.in, or +91 92441 17127 by phone or WhatsApp, every day
          from 10 am to 10 pm IST.
          <br />
          JAINAV INFOTECH PRIVATE LIMITED, 8A Brejeshwary Annex, Near Bangali Square, Indore, Madhya
          Pradesh 452016.
        </p>
      </section>
    </>
  );
}
