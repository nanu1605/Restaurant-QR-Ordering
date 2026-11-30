import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Shipping and delivery',
  description:
    'MenuMesh is used in the browser and an account is ready as soon as it is created. When we set up a restaurant, we hand over printed QR codes.',
};

/** What MenuMesh delivers (docs/DECISIONS.md W-21): the service online, and printed QR codes. */
export default function ShippingPage() {
  return (
    <>
      <h1>Shipping and delivery</h1>
      <p>Effective date: 2 December 2026 · Last updated: 2 December 2026</p>
      <section>
        <h2>An online service</h2>
        <p>
          MenuMesh is software used in the browser. A restaurant’s account is ready as soon as it is
          created, and a paid plan takes effect when it is paid for, or at the end of the free trial
          if autopay is set up during it. Apart from the printed QR codes below, nothing is shipped.
        </p>
      </section>
      <section>
        <h2>Printed QR codes</h2>
        <p>
          When we set up a restaurant’s menu and tables with it, for the one-time setup fee, we
          provide printed QR codes for its tables. They are handed over during onboarding.
        </p>
        <p>
          QR stands are not included: the restaurant buys its own stands and places the printed
          codes in them.
        </p>
        <p>
          A restaurant that sets itself up prints its own QR codes from its account (Tables & QR,
          then Print QR cards), and nothing is delivered to it.
        </p>
      </section>
      <section>
        <h2>Contact</h2>
        <p>
          Questions: support@menumesh.in, or +91 92441 17127 by phone or WhatsApp, every day from 10
          am to 10 pm IST.
        </p>
      </section>
    </>
  );
}
