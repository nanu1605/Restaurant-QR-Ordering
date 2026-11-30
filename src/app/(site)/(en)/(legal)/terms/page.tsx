import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Terms of service',
  description: 'The terms for restaurants using MenuMesh and for their guests.',
};

/** The owner's Terms of Service (docs/DECISIONS.md W-21), fitted to what the app does. */
export default function TermsPage() {
  return (
    <>
      <h1>Terms of service</h1>
      <p>Effective date: 2 December 2026 · Last updated: 2 December 2026</p>

      <section>
        <h2>1. Preamble and acceptance</h2>
        <p>
          1.1 These Terms of Service (the “Terms”) govern access to and use of the MenuMesh
          software-as-a-service platform, available at menumesh.in and its sub-domains, QR-code
          ordering pages, staff and administrator dashboards, and related services (together, the
          “Service”).
        </p>
        <p>
          1.2 The Service is owned and operated by JAINAV INFOTECH PRIVATE LIMITED, a company
          incorporated under the Companies Act, 2013, having its registered office at 8A Brejeshwary
          Annex, Near Bangali Square, Indore, Madhya Pradesh 452016, India, CIN
          U62099MP2026PTC087972, GSTIN 23AAHCJ6800H1ZS (“MenuMesh”, “Company”, “we”, “us” or “our”).
        </p>
        <p>
          1.3 Restaurants. A Restaurant accepts these Terms by signing an order form, clicking “I
          agree” (or a similar button), making any payment, activating a free trial, or using the
          Service in any manner, whichever is earliest. The person accepting on behalf of a
          Restaurant represents and warrants that he or she is at least 18 years of age, competent
          to contract under the Indian Contract Act, 1872, and duly authorized to bind the
          Restaurant and its proprietor, partners, directors or members.
        </p>
        <p>
          1.4 Diners. A Diner accepts the Diner Terms in Section 4 by scanning a MenuMesh QR code
          and placing an order, calling a waiter or requesting a bill through the Service. A Diner
          who does not agree should not use the Service and may order directly from restaurant
          staff.
        </p>
        <p>
          1.5 Electronic record. These Terms are an electronic record under the Information
          Technology Act, 2000 and the rules made under it. They are published in accordance with
          Rule 3(1) of the Information Technology (Intermediary Guidelines and Digital Media Ethics
          Code) Rules, 2021, and do not require a physical or digital signature to be binding.
        </p>
        <p>
          1.6 Other documents. These Terms incorporate by reference the MenuMesh Privacy Policy
          (menumesh.in/privacy), the Data Processing Addendum in Schedule 1, and any order form,
          plan description or invoice issued to a Restaurant (each, an “Order Form”). If there is a
          conflict, the order of priority is: (a) a signed Order Form, only for the commercial terms
          it expressly states; (b) Schedule 1, only for the processing of personal data; (c) these
          Terms; and (d) the Privacy Policy.
        </p>
        <p>
          1.7 Changes to these Terms. We may amend these Terms from time to time. We will post the
          amended Terms on this page with a new “Last updated” date. For material changes that
          adversely affect Restaurants, we will give at least 15 days’ notice by email or in-app
          notice before they take effect, except where a change is required by law, a regulator or a
          court, or is needed to address a security risk, in which case it may take effect
          immediately. Continued use of the Service after the effective date constitutes acceptance.
          A Restaurant that does not accept a material change may cancel its subscription under
          Section 7 before the change takes effect.
        </p>
      </section>

      <section>
        <h2>2. Definitions and interpretation</h2>
        <p>2.1 In these Terms:</p>
        <p>
          “Account” means the account of a Restaurant on the Service, created by its owner at
          sign-up or by MenuMesh at onboarding, including all Staff Logins under it.
        </p>
        <p>
          “Applicable Law” means all laws, rules, regulations, notifications, orders and guidelines
          in force in India, including the Information Technology Act, 2000, the Digital Personal
          Data Protection Act, 2023 (“DPDP Act”) and the Digital Personal Data Protection Rules,
          2025 (“DPDP Rules”), the Consumer Protection Act, 2019, the Food Safety and Standards Act,
          2006, the Legal Metrology Act, 2009, and the Central Goods and Services Tax Act, 2017 and
          corresponding State laws (“GST Laws”).
        </p>
        <p>
          “Diner” means any member of the public who scans a MenuMesh QR code or accesses a
          Restaurant’s ordering page.
        </p>
        <p>
          “Diner Data” means orders, order notes, waiter-call and bill requests, device identifiers
          and other data generated by Diners through the Service.
        </p>
        <p>
          “Fees” means subscription fees, setup fees and any other charges payable by a Restaurant
          under Section 6.
        </p>
        <p>
          “Personal Data”, “Data Principal”, “Data Fiduciary”, “Data Processor” and “Personal Data
          Breach” have the meanings given in the DPDP Act.
        </p>
        <p>
          “Restaurant” means the business (whether a sole proprietorship, partnership, LLP, company
          or other entity) that subscribes to the Service, and includes its owner(s).
        </p>
        <p>
          “Restaurant Content” means menus, dish names and descriptions, prices, food-type marks
          (veg, non-veg, egg), photographs, logos, trade names, tax and service-charge settings,
          GSTIN, FSSAI licence number, and any other material uploaded or entered by or for a
          Restaurant.
        </p>
        <p>
          “Restaurant Data” means Restaurant Content, Diner Data, Staff Data, bills, invoices,
          payment records and reports held in a Restaurant’s Account.
        </p>
        <p>
          “Staff” means managers, waiters, kitchen staff and other personnel of a Restaurant,
          whether or not they hold a Staff Login.
        </p>
        <p>
          “Staff Data” means names, usernames, mobile numbers, employee codes, joining dates, notes
          and activity records relating to Staff.
        </p>
        <p>“Staff Login” means a username and password issued under a Restaurant’s Account.</p>
        <p>
          “Subscription Period” means the monthly or annual billing period of the Restaurant’s plan.
        </p>
        <p>“User” means a Restaurant, Staff member or Diner.</p>
        <p>
          2.2 Headings are for convenience only. “Including” means “including without limitation”.
          The singular includes the plural. References to a law include its amendments and
          re-enactments and any rules made under it.
        </p>
      </section>

      <section>
        <h2>3. Nature of the Service and MenuMesh’s role</h2>
        <p>
          3.1 Technology platform only. MenuMesh provides software that lets Restaurants display
          menus, receive table orders from Diners, route them to Staff screens, track preparation
          and generate bills. MenuMesh is a technology service provider. It is not a restaurant,
          food business operator, seller, e-commerce marketplace, food aggregator, delivery service,
          payment aggregator or agent of any Restaurant or Diner.
        </p>
        <p>
          3.2 Contract for food is between Restaurant and Diner. Every order for food or beverages
          is an offer by the Diner to the Restaurant, and a contract for the sale of those goods and
          services arises only between the Diner and the Restaurant when the Restaurant accepts it.
          The Restaurant alone is the seller, and is solely responsible for the food, its quality,
          safety, hygiene, quantity, allergens, price, taxes, service, bill and any refund,
          replacement or compensation.
        </p>
        <p>
          3.3 No handling of money for food. MenuMesh does not collect, hold, route or settle any
          payment for food or beverages. Diners pay the Restaurant directly by cash, the
          Restaurant’s own UPI, card or other method. The Service only records the payment method
          selected by Staff. Any dispute about a payment for food is solely between the Diner and
          the Restaurant.
        </p>
        <p>
          3.4 Revenue. MenuMesh earns revenue only from Fees paid by Restaurants. MenuMesh does not
          charge Diners and does not earn commission on orders.
        </p>
        <p>
          3.5 Sign-up and onboarding. A Restaurant may sign up on menumesh.in, or MenuMesh may set
          it up (onboarding). MenuMesh may decline any Restaurant, or refuse or close a sign-up, at
          its discretion and without giving reasons.
        </p>
        <p>
          3.6 Changes to the Service. MenuMesh may add, modify, suspend or withdraw any feature of
          the Service at any time. If MenuMesh withdraws a core feature of a paid plan (menu
          display, ordering, Staff screens or billing) during a prepaid Subscription Period, the
          Restaurant may cancel and receive a pro-rata refund of the unused prepaid Fees for that
          plan, as its sole remedy.
        </p>
      </section>

      <section>
        <h2>4. Terms for Diners</h2>
        <p>
          4.1 No account needed. Diners do not need to register or give their name, phone number or
          email to order.
        </p>
        <p>
          4.2 The Restaurant is the seller. The menu, prices, taxes, service charge, dish
          descriptions, food-type marks, photographs and availability are set by the Restaurant, not
          by MenuMesh. Photographs are illustrative. Questions about ingredients, allergens, dietary
          suitability, quantity, quality, the bill or a refund must be raised with the Restaurant,
          which is solely responsible for them.
        </p>
        <p>
          4.3 Placing orders. An order placed through the Service is a request to the Restaurant.
          The Restaurant may accept, modify or decline it. By default a Diner’s first order at a
          table waits for approval by Staff. The prices on the bill issued by the Restaurant prevail
          over any price shown on screen.
        </p>
        <p>
          4.4 Cancelling a dish. A Diner may cancel a dish from his or her own device within the
          time the Restaurant allows (2 minutes after ordering, unless the Restaurant changes it or
          turns cancelling off), if Staff have not already begun preparing it. After that,
          cancellation is at the Restaurant’s discretion.
        </p>
        <p>
          4.5 Payment. Diners pay the Restaurant directly. MenuMesh does not accept payment from
          Diners and is not responsible for any payment made to a Restaurant.
        </p>
        <p>
          4.6 Proper use. Diners must not place false, prank or excessive orders; order from a table
          they are not seated at; interfere with the Service or another person’s order; attempt to
          bypass order limits; or use the Service for any unlawful purpose. MenuMesh and the
          Restaurant may block orders from a device that breaches this clause.
        </p>
        <p>
          4.7 Order notes. Diners should use order notes only for instructions about their food (for
          example, “less spicy”). Please do not enter health details, phone numbers, or other
          personal or sensitive information in notes. Notes are visible to Restaurant Staff.
        </p>
        <p>
          4.8 Minors. A person under 18 years of age should place orders only with the involvement
          of a parent or guardian, or of the adult who will pay the bill.
        </p>
        <p>
          4.9 Privacy. The Privacy Policy explains how data from ordering is handled. On ordering
          pages MenuMesh uses only the cookies needed to order and those that remember a Diner’s
          choice of language or look, and no advertising or analytics cookies.
        </p>
        <p>
          4.10 Liability to Diners. The Service is provided to Diners free of charge. To the extent
          permitted by law, MenuMesh is not liable to any Diner for the food, service, bill or
          conduct of a Restaurant or its Staff, or for any unavailability of the Service. Nothing in
          these Terms limits any right a Diner has against a Restaurant under the Consumer
          Protection Act, 2019 or other Applicable Law.
        </p>
        <p>
          4.11 Complaints. Complaints about food or service should be addressed to the Restaurant.
          Complaints about the Service itself may be sent to the Grievance Officer named in Section
          16.
        </p>
      </section>

      <section>
        <h2>5. Restaurant Accounts, onboarding and Staff Logins</h2>
        <p>
          5.1 Accurate information. The Restaurant shall provide true, complete and current
          information at sign-up or onboarding and thereafter, including its legal name, address,
          contact details, GSTIN (if registered) and FSSAI licence or registration number, and shall
          update it promptly on any change.
        </p>
        <p>
          5.2 Owner login. The owner’s login is created when the Restaurant signs up, or by MenuMesh
          at onboarding. The owner is responsible for keeping credentials confidential and for all
          activity under the Account, whether or not authorised.
        </p>
        <p>
          5.3 Staff Logins. The owner or a manager creates, manages and deactivates Staff Logins.
          The Restaurant shall: (a) issue Staff Logins only to its own genuine Staff; (b) not share
          one login among several persons; (c) deactivate a login promptly when a person leaves or
          no longer needs access; and (d) ensure Staff comply with these Terms. The acts and
          omissions of Staff, and of anyone using a Staff Login, are deemed to be the acts and
          omissions of the Restaurant.
        </p>
        <p>
          5.4 Activity logs. The Service records sensitive actions (including removing dishes,
          deleting orders, applying discounts, voiding bills and recording payments) with the
          identity of the login and any reason entered. The Restaurant agrees that these logs, as
          maintained by MenuMesh, are prima facie evidence of the actions recorded, and consents to
          their use in resolving disputes and investigating misuse.
        </p>
        <p>
          5.5 Security incidents. The Restaurant shall notify MenuMesh immediately at
          support@menumesh.in on becoming aware of any unauthorised use of the Account, lost
          credentials or suspected breach.
        </p>
        <p>
          5.6 Platform administrator access. Authorised MenuMesh personnel may access a read-only
          support view of the Restaurant’s Account to provide support, investigate issues, ensure
          security, enforce these Terms or comply with law. When the owner allows it, in the Service
          or in person while MenuMesh sets the Restaurant up, and for the time allowed, they may
          also work in the Account as a manager would (for example, to set up the menu and tables),
          but not create or void bills, record payments, act on orders, or change tax, invoice or
          payment settings or the subscription. Every such access is logged. The Restaurant consents
          to this access.
        </p>
      </section>

      <section>
        <h2>6. Plans, free trial, Fees and payment</h2>
        <p>
          6.1 Plans. The plans on the date of these Terms are set out below. The plan descriptions
          published on menumesh.in or stated in the Order Form from time to time prevail.
        </p>
        <p>
          Starter: ₹399 a month or ₹3,990 a year, excluding GST; up to 8 tables and up to 3 Staff
          Logins; “Powered by MenuMesh” branding shown.
        </p>
        <p>
          Growth: ₹899 a month or ₹8,990 a year, excluding GST; unlimited tables and up to 15 Staff
          Logins; “Powered by MenuMesh” branding shown.
        </p>
        <p>
          Pro: ₹1,799 a month or ₹17,990 a year, excluding GST; unlimited tables and Staff Logins;
          “Powered by MenuMesh” branding removed.
        </p>
        <p>
          6.2 Free trial. A new Restaurant may receive a free trial of 14 days on the Growth plan,
          or such other trial as MenuMesh offers, once per restaurant. No payment details are
          required, and nothing is charged during the trial: a Restaurant that sets up autopay
          during the trial is first charged when the trial ends. MenuMesh may modify, shorten or end
          any trial, or refuse a trial, at its discretion. The Service during a trial is provided
          “as is”, without any warranty or liability. At the end of the trial, the Account continues
          only if the Restaurant subscribes to a paid plan; otherwise it becomes read-only under
          Section 7.2 from the start of the Restaurant’s next business day.
        </p>
        <p>
          6.3 Setup fee. A Restaurant that signs up and sets itself up pays no setup fee. Where
          MenuMesh sets up a Restaurant’s menu and tables with it, MenuMesh may charge a one-time
          setup fee, at the amount shown on our pricing page (menumesh.in/pricing) or stated in the
          payment link or Order Form sent to the Restaurant, plus GST, collected by a Razorpay
          payment link or as in Section 6.6. The setup fee covers onboarding and printed QR codes
          for the Restaurant’s tables, which MenuMesh hands over during onboarding. It does not
          cover QR stands, which the Restaurant buys itself. The printed QR codes become the
          property of the Restaurant when they are handed over, and risk passes then.
        </p>
        <p>
          6.4 Taxes. All Fees are exclusive of Goods and Services Tax and other applicable taxes,
          which are payable in addition at the prevailing rate (18% GST on the date of these Terms).
          MenuMesh issues tax invoices as required by GST Laws (Section 6.7). A Restaurant
          registered under GST that wishes to claim input tax credit must provide its correct GSTIN
          before the invoice is raised; MenuMesh is not responsible for credit lost due to incorrect
          or late details. If the Restaurant is required by law to deduct tax at source, it shall
          pay such amount to the government, furnish the TDS certificate within the statutory time,
          and gross up where the certificate is not furnished.
        </p>
        <p>
          6.5 Payment and auto-renewal. Subscriptions are billed in advance for each Subscription
          Period through Razorpay Software Private Limited (“Razorpay”) by UPI Autopay, card mandate
          or other method offered. By setting up a mandate, the Restaurant authorises recurring
          charges of the applicable Fees and taxes at each renewal until it cancels. Recurring
          payments are processed in accordance with the Reserve Bank of India’s framework for
          e-mandates, including any pre-debit notification or additional authentication required by
          the Restaurant’s bank. The Restaurant shall complete any such authentication and keep a
          valid payment method on file. MenuMesh never receives full card numbers, UPI PINs or bank
          account details; these are handled by Razorpay under its own terms.
        </p>
        <p>
          6.6 Other payment methods. MenuMesh may, at its discretion, accept payment by bank
          transfer, UPI, cheque or cash, or send a Razorpay payment link. A payment is treated as
          received only when the funds are credited to MenuMesh’s account. Cheque dishonour is
          without prejudice to MenuMesh’s rights under the Negotiable Instruments Act, 1881.
        </p>
        <p>
          6.7 Invoices and receipts. MenuMesh issues a GST tax invoice for every payment of Fees and
          emails it to the Restaurant’s email address in its Account after the payment is received.
          Razorpay may also send its own receipt for an online payment.
        </p>
        <p>
          6.8 Price changes. MenuMesh may change Fees or plan features by giving at least 30 days’
          notice by email or in-app notice. A change applies from the next renewal after the notice
          period. Prices already paid for a current Subscription Period will not change. A
          Restaurant that does not agree may cancel before the renewal.
        </p>
        <p>
          6.9 Plan changes. The Restaurant chooses its plan and billing cycle when it sets up
          payment. Later upgrades and downgrades are made through MenuMesh support and take effect
          as MenuMesh confirms. On a downgrade, the Restaurant cannot create tables or Staff Logins
          beyond the new plan’s limits, but existing ones are not switched off. MenuMesh may adjust
          or credit Fees on a plan change at its discretion.
        </p>
        <p>
          6.10 Disputed charges. The Restaurant must raise any dispute about an invoice in writing
          within 15 days of the invoice date, failing which it is deemed accepted. The Restaurant
          shall pay the undisputed portion on time. A Restaurant that raises a chargeback without
          first raising the dispute with MenuMesh is in breach of these Terms.
        </p>
        <p>
          6.11 Late payment. Overdue amounts may carry interest at 1.5% per month or the maximum
          rate permitted by law, whichever is lower, from the due date until payment, together with
          reasonable costs of collection.
        </p>
      </section>

      <section>
        <h2>7. Non-payment, suspension, cancellation and refunds</h2>
        <p>
          7.1 Grace period. If an autopay renewal payment fails, the Restaurant has a grace period
          of 7 days from the failed charge, unless MenuMesh allows longer, during which the Service
          continues and MenuMesh will send reminders by email and in-app banner. If a Subscription
          Period ends unpaid in any other way, the Service continues for up to 2 days after it ends.
          Non-receipt of reminders does not extend these periods.
        </p>
        <p>
          7.2 Read-only mode. If payment is not received by the end of the grace period, or of those
          days, the Account becomes read-only from the start of the Restaurant’s next business day
          (the day-start hour set in its Account). In read-only mode no new orders can be placed,
          but open tables can be billed and data remains stored. Full access is restored promptly
          after payment of all overdue amounts.
        </p>
        <p>
          7.3 Suspension. MenuMesh may suspend the Account (placing it in read-only mode or, where
          necessary to prevent harm, blocking access altogether) with immediate effect and with a
          recorded reason if: (a) the Restaurant breaches these Terms or Applicable Law; (b)
          MenuMesh reasonably suspects fraud, misuse, a security threat or unlawful content; (c)
          required by law, a court, a government authority or a law-enforcement agency; or (d)
          continued provision would expose MenuMesh, other Users or third parties to liability or
          harm. MenuMesh will notify the Restaurant of the suspension and, where lawful and
          practicable, of the reason. Fees remain payable during a suspension caused by the
          Restaurant.
        </p>
        <p>
          7.4 Cancellation by the Restaurant. The owner may cancel a subscription at any time
          through the Service or by writing to MenuMesh support. Cancellation takes effect at the
          end of the current Subscription Period, and access continues until then. Auto-renewal
          stops on cancellation. It is the Restaurant’s responsibility to also revoke any mandate
          with its bank or UPI app if it so wishes. To close the Account itself, the owner writes to
          MenuMesh support, and Section 15 applies.
        </p>
        <p>7.5 Refunds. Except as expressly stated in these Terms or required by Applicable Law:</p>
        <p>
          (a) all Fees are non-refundable, and no refund or credit is given for a partial
          Subscription Period, unused tables or logins, downgrades, periods of read-only mode or
          suspension caused by the Restaurant, or non-use of the Service;
        </p>
        <p>
          (b) the setup fee is non-refundable once onboarding has begun or the printed QR codes have
          been handed over;
        </p>
        <p>
          (c) where MenuMesh terminates without cause under Section 15.3, or withdraws a core
          feature under Section 3.6, MenuMesh will refund the unused prepaid subscription Fees pro
          rata;
        </p>
        <p>
          (d) amounts charged in error (for example, a duplicate charge) will be refunded after
          verification, normally within 7 to 10 business days, to the original payment method.
        </p>
        <p>
          7.6 Refund requests must be made to support@menumesh.in within 30 days of the charge.
          Taxes on refunded amounts will be adjusted by credit note in accordance with GST Laws.
        </p>
      </section>

      <section>
        <h2>8. Restaurant obligations and warranties</h2>
        <p>
          8.1 Sole responsibility. The Restaurant is solely responsible, and MenuMesh has no
          responsibility, for:
        </p>
        <p>
          (a) its menu, dish names and descriptions, prices, portion sizes, availability and
          photographs;
        </p>
        <p>
          (b) the correctness of veg, non-veg and egg marks, allergen and ingredient information,
          and all other labelling and display requirements under the Food Safety and Standards Act,
          2006 and the regulations made under it;
        </p>
        <p>
          (c) holding and displaying a valid FSSAI licence or registration, and all trade, health,
          fire, excise, shop-and-establishment and other licences needed to run its business;
        </p>
        <p>
          (d) its GST registration status and settings (none, regular or composition), rates,
          whether prices include tax, HSN/SAC details, invoice series, and the correctness and
          lawfulness of every bill and tax invoice issued to a Diner, and all tax filings and
          payments;
        </p>
        <p>
          (e) any service charge, and compliance with guidelines of the Central Consumer Protection
          Authority and other authorities on service charge, including that it is shown clearly and
          is not levied by default or compulsorily where the law forbids it;
        </p>
        <p>(f) discounts, offers, voids, refunds and compensation to Diners;</p>
        <p>
          (g) the food, beverages and service supplied, and every claim by a Diner or any authority
          arising from them;
        </p>
        <p>
          (h) the conduct of its Staff, and all labour, wage and employment matters concerning them;
        </p>
        <p>
          (i) the placement, safety and upkeep of QR codes, and of the QR stands it buys, at its
          premises, and preventing their tampering or replacement.
        </p>
        <p>
          8.2 Warranties. The Restaurant represents, warrants and undertakes that: (a) it is duly
          constituted and holds all licences needed for its business; (b) Restaurant Content is
          accurate, lawful and not misleading, and does not infringe any third-party right including
          copyright, trade mark, privacy or publicity rights; (c) it owns or has licensed all rights
          in the photographs, logos and marks it uploads; (d) it has given all notices and holds all
          consents or other lawful bases required under the DPDP Act and other Applicable Law for
          Staff Data and any Personal Data it enters into the Service; and (e) it will use the
          Service only in compliance with these Terms and Applicable Law.
        </p>
        <p>
          8.3 Notice to Staff. Before entering a Staff member’s name, mobile number or other
          details, the Restaurant shall inform that person that the details will be processed
          through MenuMesh for work purposes (table assignment, bill display, activity logs), and
          shall give access to the MenuMesh Privacy Policy.
        </p>
        <p>
          8.4 Records. The Restaurant is responsible for keeping its own statutory books, invoices
          and records for the periods required by GST Laws, the Income-tax Act and other Applicable
          Law. The Service is a tool to help, and not a substitute for, the Restaurant’s own
          record-keeping. The Restaurant shall export or retain copies of records it needs.
        </p>
      </section>

      <section>
        <h2>9. Acceptable use</h2>
        <p>9.1 No User shall, or attempt to, or permit any other person to:</p>
        <p>
          (a) host, display, upload or share any information that is prohibited under Rule 3(1)(b)
          of the Information Technology (Intermediary Guidelines and Digital Media Ethics Code)
          Rules, 2021, including information that belongs to another person without right; is
          obscene, defamatory, harassing, or harmful to children; infringes any patent, trade mark,
          copyright or other proprietary right; deceives or misleads about its origin or is patently
          false; impersonates another person; threatens the unity, integrity, defence, security or
          sovereignty of India, public order or friendly relations with foreign States; contains
          software viruses or malicious code; or violates any law in force;
        </p>
        <p>
          (b) advertise or sell through the Service any goods or services that are illegal or that
          the Restaurant is not licensed to sell;
        </p>
        <p>
          (c) reverse engineer, decompile, copy, frame, scrape, resell, sub-license or build a
          competing product from the Service, except to the extent permitted by law;
        </p>
        <p>
          (d) access the Service by automated means, bypass rate limits, security or tenant
          separation, or probe, scan or test its vulnerabilities without MenuMesh’s written
          permission;
        </p>
        <p>(e) access or try to access another Restaurant’s data;</p>
        <p>(f) overload the Service or interfere with its operation or with another User’s use;</p>
        <p>
          (g) use the Service to send spam, collect Diners’ personal data for marketing without a
          lawful basis, or track Diners;
        </p>
        <p>(h) use the Service to evade taxes, falsify bills or records, or suppress sales.</p>
        <p>
          9.2 Reporting and removal. Any person may report content that breaches this Section to the
          Grievance Officer. MenuMesh may, without liability, remove or disable access to any
          content, and suspend or terminate the relevant Account or device, where it has actual
          knowledge of a breach, receives a court order or a lawful direction of the appropriate
          Government or its agency, or reasonably considers action necessary. MenuMesh may preserve
          information and associated records as required by law and may cooperate with
          law-enforcement agencies.
        </p>
      </section>

      <section>
        <h2>10. Restaurant Content, intellectual property and branding</h2>
        <p>
          10.1 Ownership of Restaurant Content. As between the parties, the Restaurant retains
          ownership of Restaurant Content.
        </p>
        <p>
          10.2 Licence to MenuMesh. The Restaurant grants MenuMesh a non-exclusive, royalty-free,
          worldwide, sub-licensable (to its service providers only) licence, for the term of the
          subscription and any post-termination retention period, to host, store, copy, reproduce,
          format, resize, translate (including into Hindi), adapt for display, transmit and publicly
          display Restaurant Content, to the extent needed to provide, secure, support and improve
          the Service and to comply with law. The Restaurant acknowledges that Restaurant Content is
          displayed to anyone who scans its QR codes or opens its ordering page.
        </p>
        <p>
          10.3 Reference customer. The Restaurant grants MenuMesh the right to use its name and logo
          to identify it as a customer on MenuMesh’s website and marketing materials. The Restaurant
          may withdraw this permission at any time by writing to MenuMesh, and MenuMesh will stop
          new uses within 30 days.
        </p>
        <p>
          10.4 “Powered by MenuMesh” branding. On plans that do not remove it (on the date of these
          Terms, every plan but Pro), the bills the Service generates carry the plain-text line
          “Powered by MenuMesh · menumesh.in”, and MenuMesh may show the same branding in other
          places in the Service. The Restaurant shall not remove, hide or alter it.
        </p>
        <p>
          10.5 MenuMesh’s IP. The Service, including its software, source code, design, databases,
          workflows, templates, QR designs, trade names, logos and the MenuMesh mark, and all
          improvements, are and remain the exclusive property of MenuMesh or its licensors. Subject
          to these Terms and payment of Fees, MenuMesh grants the Restaurant a limited,
          non-exclusive, non-transferable, non-sub-licensable, revocable right to use the Service
          for its internal business during the subscription. All rights not expressly granted are
          reserved.
        </p>
        <p>
          10.6 Aggregated data. MenuMesh may create and use aggregated or de-identified data derived
          from use of the Service (for example, usage statistics and performance metrics) that does
          not identify any Restaurant, Staff member or Diner, for operating, improving and
          developing its services.
        </p>
        <p>
          10.7 Feedback. Any suggestions or feedback given to MenuMesh may be used by it freely
          without obligation to the person giving it.
        </p>
        <p>
          10.8 Infringement notices. A person who believes content on the Service infringes his or
          her intellectual property may notify the Grievance Officer with details of the work, the
          infringing content, proof of ownership and contact details. MenuMesh will act in
          accordance with Applicable Law.
        </p>
      </section>

      <section>
        <h2>11. Bill calculations, tax settings and AI menu reading</h2>
        <p>
          11.1 Bills are calculated from the Restaurant’s settings. The Service computes totals,
          taxes, service charge and discounts, and numbers invoices, solely from the settings and
          data entered by the Restaurant. MenuMesh does not verify, and gives no assurance about,
          the legal correctness of any tax rate, tax treatment, invoice format, invoice series,
          service charge, price or bill. The Restaurant must check its settings and each bill before
          issuing it. MenuMesh is not a tax adviser, and nothing in the Service is tax, legal or
          accounting advice.
        </p>
        <p>
          11.2 AI menu reading (optional). The Service may offer a feature that reads a photograph
          of a printed menu using third-party artificial-intelligence services and produces a draft
          for the Restaurant’s review. The Restaurant acknowledges that: (a) the output is
          machine-generated and may contain errors, omissions or wrong prices, names, food-type
          marks or descriptions; (b) nothing is saved until the Restaurant reviews and confirms it;
          (c) by confirming, the Restaurant adopts the content as its own Restaurant Content and
          assumes full responsibility for it; (d) uploaded photographs are sent to service providers
          outside India for processing, as described in the Privacy Policy; and (e) the Restaurant
          shall upload only menus it has the right to use and shall not upload photographs
          containing people’s faces or personal data. The Service also writes a Hindi version of
          each dish and category name automatically, using the same services, and shows it to Diners
          who choose Hindi until the Restaurant enters its own Hindi name. These names are
          machine-generated and may contain errors, and the Restaurant should check them.
        </p>
        <p>
          11.3 Diner orders. The Service transmits orders as entered by Diners and Staff. MenuMesh
          is not responsible for incorrect, duplicate, prank or mistaken orders, or for orders that
          Staff miss, fail to act on or mark incorrectly. First-order approval, rate limits and
          cancellation windows are tools to reduce misuse and do not guarantee its prevention.
        </p>
        <p>
          11.4 Offline operation. A device that loses connectivity may hold updates and send them
          when connectivity returns. Updates may be delayed, duplicated or lost if a device is
          closed, reset or cleared before syncing, and the Restaurant shall verify the status of
          orders and bills after any interruption.
        </p>
      </section>

      <section>
        <h2>12. Data protection and confidentiality</h2>
        <p>12.1 Roles under the DPDP Act. The parties agree that:</p>
        <p>
          (a) for Diner Data and Staff Data processed to provide the Service to a Restaurant, the
          Restaurant is the Data Fiduciary and MenuMesh is its Data Processor, and Schedule 1
          applies;
        </p>
        <p>
          (b) for the personal data of Restaurant owners and account contacts, people who book a
          demo or sign up, billing and subscription data, platform security and fraud-prevention
          records, product analytics on staff and administrator screens, and visit counts on our
          website, MenuMesh is the Data Fiduciary, and the Privacy Policy applies.
        </p>
        <p>
          12.2 Restaurant’s duties as Data Fiduciary. The Restaurant shall comply with its
          obligations under the DPDP Act and DPDP Rules, including giving notice to its Staff,
          responding to requests from Data Principals, and not instructing MenuMesh to process
          Personal Data unlawfully. MenuMesh will provide reasonable assistance as set out in
          Schedule 1.
        </p>
        <p>
          12.3 Confidentiality. Each party shall keep confidential all non-public information of the
          other party that is marked confidential or would reasonably be understood to be
          confidential, including Restaurant Data, pricing and the non-public features, security and
          code of the Service (“Confidential Information”). Each party shall use it only to perform
          these Terms and disclose it only to its personnel, advisers and service providers who need
          to know it and are bound by similar obligations. These obligations do not apply to
          information that is or becomes public without breach, was lawfully known before
          disclosure, is independently developed, or is lawfully received from a third party. A
          party may disclose Confidential Information when required by law, court order or a
          government authority, after giving the other party notice where lawful. These obligations
          survive for 3 years after termination, and indefinitely for trade secrets and Personal
          Data.
        </p>
      </section>

      <section>
        <h2>13. Third-party services, availability and support</h2>
        <p>
          13.1 Third-party services. The Service relies on third-party providers for hosting
          (including the server its database, sign-in system and file storage run on), network
          delivery and protection, backup storage, email, error monitoring, analytics, payments and
          AI processing, as listed in the Privacy Policy. MenuMesh may change providers at any time.
          MenuMesh is not responsible for the acts, omissions, outages or terms of payment gateways,
          banks, telecom networks, internet service providers, device manufacturers, browsers or app
          stores, or of any third-party service the Restaurant chooses to use.
        </p>
        <p>
          13.2 No uptime commitment. MenuMesh will use commercially reasonable efforts to keep the
          Service available and monitors it with alerts. However, MenuMesh does not guarantee any
          level of uptime, and no service level agreement applies unless expressly agreed in a
          signed Order Form. The Service may be interrupted for maintenance, upgrades, security
          measures, failures of third-party providers, or events beyond MenuMesh’s control.
        </p>
        <p>
          13.3 Business continuity is the Restaurant’s responsibility. The Restaurant shall maintain
          fallback arrangements (such as paper order pads and manual billing) so that it can operate
          during any interruption of the Service, internet, power or devices. MenuMesh is not liable
          for lost orders, lost sales or disruption caused by any interruption.
        </p>
        <p>
          13.4 Equipment. The Restaurant is responsible for providing and maintaining compatible
          devices, browsers, printers, internet connectivity and power at its premises, at its cost.
        </p>
        <p>
          13.5 Support. MenuMesh provides support by email at support@menumesh.in, by phone and
          WhatsApp at +91 92441 17127 from 10 am to 10 pm IST every day, through Get help in the
          Service, and through such other channels as it publishes, on a reasonable-efforts basis.
          Response times are not guaranteed unless stated in an Order Form.
        </p>
      </section>

      <section>
        <h2>14. Disclaimers, limitation of liability and indemnity</h2>
        <p>
          14.1 Disclaimer. To the maximum extent permitted by Applicable Law, the Service is
          provided on an “as is” and “as available” basis. MenuMesh disclaims all warranties and
          conditions, express or implied, including of merchantability, fitness for a particular
          purpose, accuracy, non-infringement, and that the Service will be uninterrupted,
          error-free, secure or free of harmful components, or that it will meet the Restaurant’s
          requirements or ensure its legal or tax compliance.
        </p>
        <p>
          14.2 Excluded losses. To the maximum extent permitted by Applicable Law, MenuMesh, its
          directors, officers, employees, agents and service providers shall not be liable, whether
          in contract, tort (including negligence), statute or otherwise, for any: (a) loss of
          profits, revenue, sales, business, goodwill or anticipated savings; (b) loss or corruption
          of data, except as provided in Section 14.4; (c) tax, interest, penalty or demand imposed
          on the Restaurant; (d) claims by Diners, Staff or other third parties arising from the
          Restaurant’s food, service, bills, content or conduct; or (e) indirect, incidental,
          special, consequential, exemplary or punitive loss, even if advised of its possibility.
        </p>
        <p>
          14.3 Specific exclusions. Without limiting Section 14.2, MenuMesh is not liable for loss
          arising from: (a) incorrect tax, price, service-charge, discount or other settings or
          content entered or confirmed by the Restaurant; (b) errors in AI-generated menu drafts
          confirmed by the Restaurant; (c) acts, omissions, errors or misconduct of Staff or anyone
          using the Restaurant’s credentials; (d) downtime, delays or interruptions of the Service;
          (e) failures of third-party services, networks, devices or power; or (f) the Restaurant’s
          breach of these Terms or Applicable Law.
        </p>
        <p>
          14.4 Cap. MenuMesh’s total aggregate liability arising out of or in connection with these
          Terms and the Service, for all claims taken together, shall not exceed the Fees actually
          paid by the Restaurant to MenuMesh in the 3 months immediately preceding the event giving
          rise to the first claim, and, for a Diner or a Restaurant on a free trial, ₹1,000.
          MenuMesh’s liability for loss of Restaurant Data is limited to using reasonable efforts to
          restore it from the most recent available backup.
        </p>
        <p>
          14.5 Exceptions. Nothing in these Terms excludes or limits liability that cannot be
          excluded or limited under Applicable Law, or liability for fraud or wilful misconduct.
        </p>
        <p>
          14.6 Basis of the bargain. The Restaurant acknowledges that the Fees reflect the
          allocation of risk in this Section 14, which is reasonable, and that MenuMesh would not
          provide the Service without these limitations.
        </p>
        <p>
          14.7 Indemnity by the Restaurant. The Restaurant shall defend, indemnify and hold harmless
          MenuMesh, its affiliates and their directors, officers, employees and agents from and
          against all claims, demands, proceedings, losses, damages, penalties, fines, costs and
          expenses (including reasonable legal fees) arising out of or relating to: (a) the food,
          beverages and services supplied by the Restaurant, including claims of illness, injury,
          allergy, adulteration, mislabelling or deficiency in service; (b) Restaurant Content,
          including any claim of infringement or misleading information; (c) bills, taxes, service
          charges and the Restaurant’s tax and regulatory compliance; (d) the acts and omissions of
          the Restaurant’s Staff and of anyone using its credentials; (e) any breach by the
          Restaurant of these Terms, Schedule 1 or Applicable Law, including the DPDP Act; and (f)
          any dispute between the Restaurant and a Diner, Staff member or payment provider.
        </p>
        <p>
          14.8 Indemnity procedure. MenuMesh will notify the Restaurant of a claim within a
          reasonable time, and may choose to conduct its own defence at the Restaurant’s cost. The
          Restaurant shall not settle any claim that imposes an obligation or admission on MenuMesh
          without MenuMesh’s written consent.
        </p>
      </section>

      <section>
        <h2>15. Term, termination and data after termination</h2>
        <p>
          15.1 Term. These Terms apply to a Restaurant from acceptance until the Account is closed
          and all amounts are paid. Subscriptions renew automatically for successive Subscription
          Periods unless cancelled under Section 7.4.
        </p>
        <p>
          15.2 Termination by MenuMesh for cause. MenuMesh may terminate the Account by notice with
          immediate effect if the Restaurant: (a) commits a material breach and, where remediable,
          fails to remedy it within 7 days of notice; (b) breaches Section 9; (c) remains in
          read-only mode for non-payment for more than 60 days; (d) becomes insolvent, enters
          liquidation or insolvency resolution, or ceases business; or (e) if required by law or a
          competent authority.
        </p>
        <p>
          15.3 Termination by MenuMesh without cause. MenuMesh may terminate any Account or
          discontinue the Service by giving at least 30 days’ notice, and will refund unused prepaid
          subscription Fees pro rata.
        </p>
        <p>
          15.4 Effect of termination. On termination or expiry: (a) all rights granted to the
          Restaurant end and the Restaurant shall stop using the Service; (b) all unpaid Fees become
          immediately due; and (c) Sections 8, 10, 12, 14, 15, 16 and 17 and Schedule 1, and any
          other provision that by its nature should survive, survive.
        </p>
        <p>
          15.5 Retrieval window. While the Account is open, the owner can download a copy of the
          Restaurant’s data from the Service at any time. For 30 days after the Account closes, the
          owner may ask MenuMesh, by email to support@menumesh.in or to the Grievance Officer, for
          an export of the Restaurant’s order, bill, payment and report data in CSV or another
          commonly used format, or to reopen the Account. MenuMesh will provide the export within 15
          days of the request, provided all Fees are paid.
        </p>
        <p>
          15.6 Deletion. After the retrieval window, MenuMesh will delete or irreversibly anonymise
          the personal data in the Account (its logins, Staff and waiter details, the Restaurant’s
          contact details, its support requests and the payer’s details in Razorpay’s payment
          notices). It keeps the rest of the Restaurant Data (the bills as issued, which still carry
          the Restaurant’s phone number and the name of the waiter who served the table; payments;
          orders with their notes and device identifiers; the menu; the tables; and the activity log
          without Staff names) for 8 years from the closing, and then deletes it, as the Privacy
          Policy describes, except: (a) data MenuMesh must retain longer under Applicable Law
          (including its own invoices and accounting records, and logs required under the DPDP Rules
          and directions of CERT-In); (b) data needed to establish, exercise or defend legal claims,
          or subject to a legal hold or order of an authority; and (c) data in routine backups,
          which are deleted on their normal cycle (currently daily copies after 30 days and monthly
          copies after 366 days). Retained data remains subject to these Terms and the Privacy
          Policy. The Restaurant is solely responsible for retrieving any data it must keep,
          including for the periods required by GST Laws, before deletion.
        </p>
      </section>

      <section>
        <h2>16. Intermediary status, grievances, governing law and disputes</h2>
        <p>
          16.1 Intermediary. To the extent MenuMesh hosts, stores or transmits Restaurant Content
          and Diner Data on behalf of others, it acts as an intermediary under Section 2(1)(w) of
          the Information Technology Act, 2000, and claims the protections of Section 79 of that
          Act. MenuMesh does not initiate the transmission, select the receiver, or select or modify
          the information in those transmissions, save for formatting and display.
        </p>
        <p>
          16.2 Grievance Officer. In accordance with the Information Technology Act, 2000, the rules
          made under it, and the DPDP Act, the Grievance Officer is:
        </p>
        <p>
          Mr. Tanishq Jain, Grievance Officer, JAINAV INFOTECH PRIVATE LIMITED
          <br />
          8A Brejeshwary Annex, Near Bangali Square, Indore, Madhya Pradesh 452016
          <br />
          Email: tanishqjain010@menumesh.in
          <br />
          Working hours: Monday to Saturday, 10:00 to 18:00 IST, excluding public holidays
        </p>
        <p>
          Complaints will be acknowledged within 24 hours and resolved within 15 days of receipt, or
          within any shorter period prescribed by Applicable Law for a particular category of
          complaint.
        </p>
        <p>
          16.3 Governing law. These Terms and any dispute or claim arising out of or in connection
          with them or the Service, including non-contractual disputes, are governed by the laws of
          India.
        </p>
        <p>
          16.4 Disputes with Restaurants — negotiation and arbitration. Any dispute between MenuMesh
          and a Restaurant shall first be referred to senior representatives of the parties for
          amicable resolution within 30 days of written notice. If unresolved, it shall be finally
          resolved by arbitration under the Arbitration and Conciliation Act, 1996 by a sole
          arbitrator appointed by mutual agreement of the parties, failing which in accordance with
          Section 11 of that Act. The seat and venue of arbitration shall be Indore, Madhya Pradesh.
          The language shall be English. The parties may agree to conduct proceedings online. The
          award shall be final and binding. Each party bears its own costs unless the arbitrator
          directs otherwise.
        </p>
        <p>
          16.5 Jurisdiction. Subject to Section 16.4, the courts at Indore, Madhya Pradesh shall
          have exclusive jurisdiction over all matters arising out of or in connection with these
          Terms, including applications for interim relief and matters relating to the arbitration.
          Nothing prevents MenuMesh from seeking urgent injunctive relief in any competent court to
          protect its intellectual property or Confidential Information.
        </p>
        <p>
          16.6 Diners. For Diners, the courts at Indore shall have jurisdiction, without prejudice
          to any non-waivable right of a consumer to approach a Consumer Disputes Redressal
          Commission or other forum under the Consumer Protection Act, 2019.
        </p>
      </section>

      <section>
        <h2>17. General provisions</h2>
        <p>
          17.1 Force majeure. Neither party is liable for delay or failure to perform (other than
          payment obligations) caused by events beyond its reasonable control, including acts of
          God, flood, fire, earthquake, epidemic, war, terrorism, riot, civil unrest, strikes,
          government action, internet shutdowns, failure of power, telecom, cloud or payment
          infrastructure, or cyber-attacks despite reasonable safeguards.
        </p>
        <p>
          17.2 Notices. MenuMesh may give notices to a Restaurant by email to the owner’s registered
          email, by in-app notice or by post to its registered address. Notices to MenuMesh must be
          sent by email to tanishqjain010@menumesh.in with a copy by post to its registered office.
          Email notices are deemed received 24 hours after sending, unless a delivery-failure
          message is received.
        </p>
        <p>
          17.3 Assignment. The Restaurant may not assign or transfer its rights or obligations
          without MenuMesh’s prior written consent. MenuMesh may assign these Terms to an affiliate
          or to a successor in a merger, acquisition, restructuring or sale of assets, on notice to
          the Restaurant.
        </p>
        <p>
          17.4 Independent parties. The parties are independent contractors. Nothing creates a
          partnership, joint venture, agency, franchise or employment relationship. MenuMesh does
          not employ, supervise or control any Staff.
        </p>
        <p>
          17.5 Severability. If any provision is held invalid or unenforceable, it shall be enforced
          to the maximum extent permissible or replaced by a valid provision closest to its intent,
          and the rest of these Terms remain in force.
        </p>
        <p>
          17.6 Waiver. A failure or delay in exercising a right is not a waiver of it. A waiver is
          effective only if in writing.
        </p>
        <p>
          17.7 Entire agreement. These Terms, together with the documents in Section 1.6, form the
          entire agreement between MenuMesh and the Restaurant about the Service and supersede all
          prior discussions, proposals and representations. Terms in any purchase order or document
          of the Restaurant do not apply.
        </p>
        <p>
          17.8 Language. These Terms may be made available in Hindi and other languages for
          convenience. If there is any inconsistency, the English version prevails.
        </p>
        <p>
          17.9 Export and sanctions. The Service is intended for use in India. The Restaurant shall
          not use it in breach of any applicable export or sanctions law.
        </p>
        <p>
          17.10 Contact. Questions about these Terms: support@menumesh.in (support and billing), +91
          92441 17127 by phone or WhatsApp (10 am to 10 pm IST, every day), or the Grievance Officer
          at tanishqjain010@menumesh.in.
        </p>
      </section>

      <section>
        <h2>Schedule 1 — Data Processing Addendum</h2>
        <p>
          1. This Addendum is the contract required by Section 8(2) of the DPDP Act between the
          Restaurant (Data Fiduciary) and MenuMesh (Data Processor) for Diner Data and Staff Data.
        </p>
        <p>
          2. Subject matter and duration. MenuMesh processes Personal Data to provide the Service
          during the subscription and for the post-termination periods in Section 15 of the Terms.
        </p>
        <p>3. Categories.</p>
        <p>
          Diners. Personal Data: pseudonymous device identifier, language choice, orders, order
          notes, waiter-call and bill requests, table and time data. Purpose: taking and fulfilling
          orders, cancellation, abuse prevention, billing, reports.
        </p>
        <p>
          Staff with logins. Personal Data: display name, username, hashed password, internal login
          identifier, activity logs. Purpose: access to the Service, accountability, audit.
        </p>
        <p>
          Waiter profiles. Personal Data: full name; optionally mobile number, employee code,
          joining date, notes. Purpose: table assignment, bills, reports.
        </p>
        <p>
          4. Instructions. MenuMesh shall process this Personal Data only on the Restaurant’s
          documented instructions, which are the Terms, the Restaurant’s configuration and use of
          the Service, and any written instruction consistent with them, unless otherwise required
          by Applicable Law (in which case MenuMesh will inform the Restaurant where lawful).
          MenuMesh will inform the Restaurant if, in its opinion, an instruction infringes
          Applicable Law.
        </p>
        <p>
          5. Personnel. MenuMesh shall ensure that personnel authorised to process the Personal Data
          are bound by confidentiality obligations and access it only as needed.
        </p>
        <p>
          6. Security. MenuMesh shall implement reasonable security safeguards appropriate to the
          risk, including those described in the Privacy Policy: database-level separation between
          Restaurants, encryption in transit, access controls, two-factor authentication for
          platform administrators, logging of sensitive actions and administrator access,
          monitoring, and daily backups.
        </p>
        <p>
          7. Sub-processors. The Restaurant gives general authorisation to MenuMesh to engage the
          sub-processors listed in the Privacy Policy and replacements of them. MenuMesh will update
          that list before a new sub-processor processes Personal Data, will impose data protection
          obligations on each sub-processor no less protective in substance than this Addendum, and
          remains responsible for their performance. A Restaurant that reasonably objects on data
          protection grounds may terminate the affected Service and receive a pro-rata refund of
          prepaid Fees as its sole remedy.
        </p>
        <p>
          8. Cross-border transfer. The Restaurant authorises transfers of Personal Data outside
          India as described in the Privacy Policy, subject to Section 16 of the DPDP Act and any
          restriction notified by the Central Government.
        </p>
        <p>
          9. Personal Data Breach. MenuMesh shall notify the Restaurant without undue delay, and
          where feasible within 24 hours, after becoming aware of a Personal Data Breach affecting
          its data, with the information then available about its nature, extent, likely impact and
          the measures taken, and shall update it as further information becomes available. MenuMesh
          will reasonably assist the Restaurant in meeting its obligation to inform the Data
          Protection Board of India and affected Data Principals. MenuMesh will also make any report
          it is itself required to make to CERT-In or other authorities.
        </p>
        <p>
          10. Assistance with rights. Taking into account the nature of the processing, MenuMesh
          will reasonably assist the Restaurant in responding to requests from Data Principals for
          information, correction, completion, updating, erasure and grievance redressal. If
          MenuMesh receives such a request directly, it will refer the requester to the Restaurant
          or forward the request, and will not respond itself except to confirm referral or as
          required by law.
        </p>
        <p>
          11. Erasure. On termination, and as instructed by the Restaurant, MenuMesh shall erase the
          Personal Data in accordance with Section 15 of the Terms, unless retention is required by
          Applicable Law.
        </p>
        <p>
          12. Information and audit. MenuMesh will make available on request the information
          reasonably necessary to demonstrate compliance with this Addendum, by way of written
          responses to questionnaires once in any 12-month period, or more often if required by a
          regulator. On-site audits are not permitted, save where required by a competent authority.
        </p>
        <p>
          13. Liability. Liability under this Addendum is subject to Section 14 of the Terms, to the
          extent permitted by Applicable Law.
        </p>
      </section>
    </>
  );
}
