import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Shipping and delivery',
  description:
    'MenuMesh is used in the browser and an account is ready as soon as it is created. Nothing is shipped: restaurants print their own QR codes.',
};

/**
 * What MenuMesh delivers (docs/DECISIONS.md W-21, W-23): the service online, setup on a call, and
 * nothing shipped.
 */
export default function ShippingPage() {
  return (
    <>
      <h1>Shipping and delivery</h1>
      <p>Effective date: 2 December 2026 · Last updated: 18 December 2026</p>
      <section>
        <h2>An online service</h2>
        <p>
          MenuMesh is software used in the browser. A restaurant’s account is ready as soon as it is
          created, and a paid plan takes effect when it is paid for, or at the end of the free trial
          if autopay is set up during it. Nothing is shipped.
        </p>
      </section>
      <section>
        <h2>Setup and QR codes</h2>
        <p>
          When we set up a restaurant’s menu and tables with it, for the one-time setup fee, we do
          it online, on a Google Meet video call, without visiting the restaurant.
        </p>
        <p>
          Every restaurant, including one we set up, prints its own QR codes from its account
          (Tables & QR, then Print QR cards). We do not print or deliver QR codes.
        </p>
        <p>
          QR stands are not included: the restaurant buys its own stands and places the printed
          codes in them.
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
