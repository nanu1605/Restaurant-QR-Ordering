import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Privacy policy',
  description: 'What MenuMesh keeps about restaurants, their staff and their guests, and why.',
};

/** The owner's Privacy Policy (docs/DECISIONS.md W-21), fitted to what the app does. */
export default function PrivacyPage() {
  return (
    <>
      <h1>Privacy policy</h1>
      <p>Effective date: 2 December 2026 · Last updated: 23 December 2026</p>

      <section>
        <h2>1. Who we are and what this Policy covers</h2>
        <p>
          1.1 MenuMesh (menumesh.in) is a QR-code ordering and restaurant-management software
          service operated by JAINAV INFOTECH PRIVATE LIMITED, 8A Brejeshwary Annex, Near Bangali
          Square, Indore, Madhya Pradesh 452016, India (“MenuMesh”, “we”, “us”). This Policy
          explains how personal data is collected, used, shared, stored and protected when you use
          the MenuMesh service (the “Service”).
        </p>
        <p>
          1.2 This Policy is published under the Digital Personal Data Protection Act, 2023 (“DPDP
          Act”), the Digital Personal Data Protection Rules, 2025 (“DPDP Rules”), the Information
          Technology Act, 2000 and the rules made under it. Capitalised terms not defined here have
          the meanings given in the MenuMesh Terms of Service (menumesh.in/terms).
        </p>
        <p>1.3 Our role depends on the data.</p>
        <p>
          Diners (people who scan the QR code and order): the Restaurant where you order decides why
          the data is used (Data Fiduciary); MenuMesh is a Data Processor, acting on the
          Restaurant’s instructions.
        </p>
        <p>
          Restaurant staff and waiter profiles: the Restaurant that employs them decides why the
          data is used (Data Fiduciary); MenuMesh is a Data Processor, acting on the Restaurant’s
          instructions.
        </p>
        <p>
          Restaurant owners and account contacts; people who book a demo or sign up on our website,
          or send us their details through the form of one of our ads; billing and subscription
          data: MenuMesh decides why the data is used, as Data Fiduciary.
        </p>
        <p>
          Security and fraud-prevention records, platform administrator logs, product analytics on
          staff and admin screens, visit counts on our website, and counts of the demo requests and
          trials our Google ads bring: MenuMesh decides why the data is used, as Data Fiduciary.
        </p>
        <p>
          1.4 Where the Restaurant is the Data Fiduciary, it is responsible for how it uses your
          data, and you may contact it directly. This Policy nonetheless describes how the Service
          handles that data, and you may also contact our Grievance Officer (Section 11), who will
          help you or pass your request to the Restaurant.
        </p>
        <p>
          1.5 This Policy does not cover the Restaurant’s own practices outside the Service (for
          example, its CCTV, loyalty programmes or payment terminals), or third-party websites and
          apps, such as your UPI app or bank.
        </p>
      </section>

      <section>
        <h2>2. Short notice for Diners</h2>
        <p>
          2.1 Every MenuMesh menu ends with a short summary of this notice, in the Diner’s chosen
          language (English or Hindi), above a link to this full Policy.
        </p>
        <p>
          2.2 Privacy at a glance. You don’t need to sign up or give your name, phone or email to
          order. We store your order, any notes you type, and a random device ID in a cookie (kept
          up to 1 year) so you can track and cancel your own dishes and so we can stop misuse. We
          use no advertising or tracking cookies. The restaurant is the seller of your food and
          decides how your order is used; MenuMesh runs the software for it. Please don’t type
          personal or health details in order notes. Questions or requests:
          tanishqjain010@menumesh.in. Full policy: menumesh.in/privacy
        </p>
        <p lang="hi">
          2.3 गोपनीयता संक्षेप में। ऑर्डर करने के लिए आपको साइन-अप करने या अपना नाम, फ़ोन या ईमेल
          देने की आवश्यकता नहीं है। हम आपका ऑर्डर, आपके द्वारा लिखे गए नोट्स, और एक कुकी में एक
          यादृच्छिक डिवाइस आईडी (अधिकतम 1 वर्ष तक) रखते हैं, ताकि आप अपने व्यंजनों को देख और रद्द कर
          सकें और दुरुपयोग रोका जा सके। हम कोई विज्ञापन या ट्रैकिंग कुकी उपयोग नहीं करते। भोजन का
          विक्रेता रेस्टोरेंट है और वही तय करता है कि आपके ऑर्डर का उपयोग कैसे हो; MenuMesh उसके लिए
          सॉफ़्टवेयर चलाता है। कृपया ऑर्डर नोट्स में व्यक्तिगत या स्वास्थ्य संबंधी जानकारी न लिखें।
          प्रश्न या अनुरोध: tanishqjain010@menumesh.in। पूरी नीति: menumesh.in/privacy
        </p>
        <p>
          2.4 By placing an order, you acknowledge this notice, which every menu sums up and links
          to. You may instead order directly from restaurant staff without using the Service.
        </p>
      </section>

      <section>
        <h2>3. Personal data we collect</h2>
        <p>3.1 Diners. We do not ask Diners for a name, phone number or email address.</p>
        <p>
          Device identifier (“cid”): a random, cryptographically signed ID stored in a cookie,
          applying only to ordering pages. How it is collected: set automatically when you open a
          menu.
        </p>
        <p>Language choice (English or Hindi). How it is collected: cookie set when you choose.</p>
        <p>
          Orders: dishes, quantities, table, time, status, cancellations. How it is collected:
          entered by you.
        </p>
        <p>
          Order notes (up to 200 characters per order and 120 per dish). How it is collected: typed
          by you, optional.
        </p>
        <p>Requests to call a waiter or ask for the bill. How it is collected: entered by you.</p>
        <p>
          Bill links. Each bill has a private web link, which the Restaurant can send you or you can
          save from your phone. Anyone who has the link can see that bill for 30 days after it was
          made; opening it sets no cookie. If the Restaurant sends it on WhatsApp, the number you
          give goes from the Restaurant’s own device straight to WhatsApp: it is not sent to
          MenuMesh and we do not store it.
        </p>
        <p>
          Entries in the Restaurant’s activity log showing “Customer (device …abcd)”. How it is
          collected: generated by the Service.
        </p>
        <p>
          3.2 Restaurant owners. Name; login email (optional); restaurant contact phone and email;
          business details such as address, GSTIN and FSSAI number; plan, subscription and payment
          history; and communications with us.
        </p>
        <p>
          3.3 Restaurant staff with logins. Display name, username and password. Passwords are
          stored only in hashed form by our sign-in system; we cannot see them. Staff without an
          email receive an internal, undeliverable address used only for logging in.
        </p>
        <p>
          3.4 Waiter profiles. Full name, and optionally mobile number, employee code, joining date
          and notes (such as shift times), as entered by the Restaurant.
        </p>
        <p>
          3.5 Activity records. Who did what and when, sometimes with a reason (for example,
          removing a dish, deleting an order, a discount, voiding a bill or recording a payment),
          and who served and billed each table.
        </p>
        <p>
          3.6 Product analytics (staff, owner and admin screens only). Page views and clicks, with
          all on-screen text masked, linked to an internal user ID, role and restaurant ID. No names
          or emails are sent, and IP addresses are discarded. Product analytics never runs on the
          menu and ordering pages Diners use.
        </p>
        <p>
          3.7 Payments. Razorpay subscription, customer and payment IDs and amounts. Razorpay’s
          payment notices to us also carry the payer’s email, phone, UPI ID and card details such as
          the card network and last four digits, which we keep with those notices until the
          account’s personal data is removed after it closes (Section 7.1). We never receive full
          card numbers, UPI PINs or bank account details.
        </p>
        <p>
          3.8 Technical data. Our sign-in system records the IP address of each sign-in, session and
          two-factor check, with its time, to protect accounts and to limit repeated attempts. Its
          log lines for failed sign-ins, wrong codes and blocked repeated attempts also carry the IP
          address, and our server keeps them as long as its other logs (Section 7.1). Elsewhere our
          database keeps only a keyed hash of an IP address, never the address itself: with demo
          requests, sign-ups and password resets, to limit abuse. Cloudflare, which carries all
          traffic to the Service, sees IP addresses (Section 6.2); our web server’s request log
          keeps Cloudflare’s address instead of yours. Our error-reporting tool records the error
          and the address of the page where it happened, without its query string (on a menu, that
          address includes the table’s QR code; on a bill link, the link’s own code); it is
          configured not to collect cookies, headers, form contents, IP addresses or user details.
        </p>
        <p>
          3.9 Menu photographs. Photos of printed menus, or pages of a menu PDF, uploaded for the
          optional menu-reading feature. These should not contain people or personal data.
        </p>
        <p>
          3.10 Website visitors. On our website we count visits with PostHog without cookies or
          anything else kept on your device: a random number that lasts until the page is reloaded
          links the pages of one visit, and the links to sign up or book a demo that you click. We
          never send what you type. Our servers also tell PostHog when a demo request is sent or a
          sign-up starts or finishes, with the plan, the campaign tags and that random number, never
          your details. PostHog doesn’t keep IP addresses for us. If your browser sends Do Not Track
          or Global Privacy Control, nothing about your visit goes to PostHog. Our policy pages are
          counted too, so a Diner who opens this Policy from a menu is counted on that page only.
        </p>
        <p>
          3.11 People who book a demo. The “Book a demo” form asks for your name, your restaurant’s
          name and city, your mobile number, and optionally your email, the plan you’re interested
          in and a message. We use them only to contact you about a demo. To limit abuse we keep a
          keyed hash of your IP address with the request, not the address itself. If you came from a
          link with campaign tags, or from another website, we keep those tags and that site’s name
          with the request, so we know which of our announcements work.
        </p>
        <p>
          3.12 People who answer our ads. Some of our ads on Facebook, Instagram and Google carry a
          form for asking us about MenuMesh. You fill it in on that platform, which runs the form
          under its own terms and privacy policy and passes what you entered to us: your name,
          mobile number, city and restaurant’s name, your email if the form asks for it, and a
          message if it asks for one. With it we receive the platform’s name, its own reference for
          your entry, and the campaign, ad and form it came from, so we know which of our ads work.
          Facebook, Instagram and Google send your entry to us directly. We use these details only
          to contact you about MenuMesh.
        </p>
        <p>
          3.13 Visitors from our Google ads. Only if you reach our website by clicking one of our
          Google ads, or come back within 90 days of doing so, and your browser doesn’t send Do Not
          Track or Global Privacy Control, our website’s pages load Google’s tag (Google Ads). It
          keeps a reference to your ad click in first-party cookies on menumesh.in, and may keep a
          copy in browser storage (Section 5), so that when you send a demo request, or confirm a
          sign-up and so start your free trial, it can tell Google Ads which ad brought you. That is
          how we see which of our ads work. Google receives the ad click’s reference, the page’s
          address and that a demo request was sent or a trial started, and, as with any visit to
          Google, your IP address and browser details. It never receives what you type into our
          forms, or your name, email or mobile number. We don’t use it for personalised advertising
          or to show you our ads again (remarketing). In the European Economic Area, the United
          Kingdom and Switzerland it keeps nothing on your device. Visitors who didn’t come from one
          of our Google ads never load it, and neither do our policy pages, Diners’ ordering pages,
          or staff, owner and admin screens.
        </p>
        <p>
          3.14 People who sign up. The sign-up form asks for your restaurant’s name, city, address,
          pincode and menu style, its FSSAI licence number, its GSTIN if it has one, a photo of its
          front, and your name, email and mobile number. We email you a code to confirm the address.
          Until you enter it, we keep these details for at most 7 days, with a keyed hash of your IP
          address to limit abuse; once you do, they become your restaurant’s account. Only the
          MenuMesh team sees the photo. We keep the mobile number, FSSAI licence number and GSTIN to
          allow one free trial per restaurant; the licence number and GSTIN stay for this after an
          account closes. As with demo requests, we keep the campaign tags of the link you came
          from, and the website that sent you, with your restaurant.
        </p>
        <p>
          3.15 Support requests. When you ask for help in the Service, we keep your request: its
          topic, your message, a screenshot if you add one, and the phone number or email you want
          us to use.
        </p>
        <p>
          3.16 We do not intentionally collect sensitive personal data such as health, financial
          account, biometric, religious or caste information. If such information is typed into
          free-text fields (such as order notes or waiter-profile notes), it is handled as part of
          that field and not used for any other purpose.
        </p>
      </section>

      <section>
        <h2>4. Purposes and legal basis</h2>
        <p>
          4.1 We process personal data only for the specified purposes below and only to the extent
          necessary for them.
        </p>
        <p>
          Showing menus, taking and routing orders, letting a Diner track or cancel dishes, waiter
          calls, bills and reports for the Restaurant. Data used: Diner data, Staff data, activity
          records. Legal basis under the DPDP Act: processed for the Restaurant as its Data
          Processor; for Diners, data voluntarily provided for the specified purpose (Section 7(a));
          for Staff, the Restaurant’s employment purposes (Section 7(i)) or consent obtained by it.
        </p>
        <p>
          Preventing prank, fraudulent or excessive orders; enforcing order limits; securing the
          Service. Data used: device identifier, orders, logs. Legal basis: voluntarily provided
          data for the specified purpose (Section 7(a)), and compliance with law, including security
          obligations under the DPDP Rules and IT Act.
        </p>
        <p>
          Answering demo requests; creating and managing Restaurant accounts, onboarding, support,
          subscriptions, billing, reminders and service emails. Data used: owner data, demo-request
          and sign-up details, payment data. Legal basis: voluntarily provided for the specified
          purpose (Section 7(a)); consent at signing up.
        </p>
        <p>
          Contacting people who answer our ads about MenuMesh, and learning which of our ads bring
          them. Data used: the details entered in an ad’s form, the platform, its reference for the
          entry, and the campaign, ad and form. Legal basis: voluntarily provided for the specified
          purpose (Section 7(a)).
        </p>
        <p>
          Product analytics on staff, owner and admin screens to fix problems and improve usability.
          Data used: masked page views and clicks, internal IDs. Legal basis: voluntarily provided
          for the specified purpose (Section 7(a)); you may object at any time (Section 5.2) without
          affecting use of the Service.
        </p>
        <p>
          Counting visits to our website, and learning which of our announcements bring visitors.
          Data used: a random visit number, the pages visited, the links to sign up or book a demo
          clicked, campaign tags and the referring website. Legal basis: voluntarily provided for
          the specified purpose (Section 7(a)); nothing is collected when your browser sends Do Not
          Track or Global Privacy Control.
        </p>
        <p>
          Learning which of our Google ads bring demo requests and free trials. Data used: the
          reference of your click on our ad, the page’s address, and that a demo request was sent or
          a trial started. Legal basis: voluntarily provided for the specified purpose (Section
          7(a)); only for visitors who came from one of our Google ads, and nothing is collected
          when your browser sends Do Not Track or Global Privacy Control.
        </p>
        <p>
          Error monitoring and troubleshooting. Data used: technical error reports. Legal basis:
          voluntarily provided data for the specified purpose, and security obligations.
        </p>
        <p>
          Reading uploaded menu photos to create a draft menu. Data used: menu photographs. Legal
          basis: instruction of the Restaurant.
        </p>
        <p>
          Tax invoices, accounting, statutory records. Data used: owner and payment data. Legal
          basis: compliance with law (Section 7(c) and (d)).
        </p>
        <p>
          Responding to courts, government and law-enforcement agencies, and establishing or
          defending legal claims. Data used: any relevant data. Legal basis: compliance with law and
          legal obligations (Section 7).
        </p>
        <p>
          4.2 What we don’t do. We do not sell or rent personal data. We do not use Diner data for
          advertising, profiling or behavioural tracking. We do not send Diners marketing messages.
          We do not use Restaurant Data to train artificial-intelligence models.
        </p>
        <p>
          4.3 Aggregated data. We may create aggregated or de-identified statistics that do not
          identify any person or Restaurant, and use them to operate and improve the Service.
        </p>
      </section>

      <section>
        <h2>5. Cookies and similar technologies</h2>
        <p>
          Diners: cid (signed random device ID), ordering pages only. Purpose: lets your phone
          follow and cancel its own dishes; enforces order limits. Duration: 1 year.
        </p>
        <p>
          Diners: lang (language), ordering pages only. Purpose: remembers English or Hindi.
          Duration: 1 year.
        </p>
        <p>
          Diners: the cart, in the phone’s browser storage, with a key that stops one order being
          placed twice. Purpose: keeps your dishes while you choose. Duration: until you order or
          empty the cart; a cart you leave stays in the browser until you clear its site data.
        </p>
        <p>
          Anyone who picks a light or dark look: theme. Purpose: remembers that choice. Duration: 1
          year.
        </p>
        <p>
          Staff and owners: login session cookie. Purpose: keeps you signed in securely. Duration:
          until you log out, or after 400 days without use.
        </p>
        <p>
          Staff, owners and MenuMesh’s platform administrators: PostHog’s identifier, in a cookie
          (ph_…_posthog) and in browser storage. Purpose: product analytics described in Section
          3.6. Duration: the cookie 1 year from your last visit; the browser storage until it is
          cleared.
        </p>
        <p>
          Staff: browser storage for whether sound is on, and for dish updates waiting for the
          connection to return. Purpose: the live board’s sound, and keeping those updates through a
          Wi-Fi drop. Duration: the sound choice until changed; the updates until they are sent, and
          a day at most.
        </p>
        <p>
          Owners setting up autopay: Razorpay Checkout, which loads from Razorpay only when you
          choose to pay, uses its own cookies and browser storage. Purpose: the payment, under
          Razorpay’s own privacy policy. Duration: as Razorpay sets.
        </p>
        <p>
          MenuMesh’s platform administrators: browser storage for the last few search results they
          opened in our admin panel, which can include a restaurant’s or a lead’s name and phone
          number. Purpose: quick return to recent results. Duration: until cleared.
        </p>
        <p>
          People signing up or resetting a password: mm_signup or mm_reset. Purpose: remembers which
          sign-up or password reset you are confirming, and for a reset the email it is for.
          Duration: 1 hour (mm_signup) or 30 minutes (mm_reset).
        </p>
        <p>
          Anyone, on any page: after we update the Service, a page that reloads itself notes when it
          did so, with no personal data, in that browser tab’s session storage. Purpose: stops a
          page reloading itself over and over. Duration: until the tab is closed.
        </p>
        <p>
          Website visitors: nothing to count visits. Our website counts them without cookies or
          browser storage (Section 3.10).
        </p>
        <p>
          Website visitors who came from one of our Google ads, outside the European Economic Area,
          the United Kingdom and Switzerland: Google’s first-party cookies _gcl_au, and _gcl_aw or
          _gcl_gb, set on our website’s pages by Google’s tag, which may keep a copy in browser
          storage. Purpose: keeps the reference of your ad click, so that a demo request or a trial
          started later is counted for that ad (Section 3.13). Duration: 90 days. Requests to Google
          also carry Google’s own cookies on its domains, if your browser allows them, under
          Google’s privacy policy.
        </p>
        <p>
          5.1 Diners’ ordering pages use only the cookies needed to order (the device ID) and those
          that remember your choice of language or of a light or dark look, with no analytics,
          advertising or tracking cookies. They never load Google’s tag: if you once came to our
          website from one of our Google ads, its cookies stay in your browser, but ordering pages
          don’t read or use them. If you block or delete the device cookie, ordering and cancelling
          may not work.
        </p>
        <p>
          5.2 Analytics on staff, owner and admin screens runs whenever those screens are used: the
          Service has no setting for it, and it does not read Do Not Track or Global Privacy
          Control. Staff, owners and platform administrators may object to it by writing to
          support@menumesh.in or to the Grievance Officer. Browser ad-blockers or tracking
          protection also stop analytics entirely without affecting the Service. The visit counts on
          our website (Section 3.10) keep nothing on your device and stop when your browser sends Do
          Not Track or Global Privacy Control. Google’s tag for visitors from our Google ads
          (Section 3.13) stops under Do Not Track or Global Privacy Control too; blocking cookies
          for menumesh.in, or an ad blocker or tracking protection, also stops it keeping or sending
          your ad click, without affecting the website or the Service. Staff, owner and admin
          screens never load it.
        </p>
      </section>

      <section>
        <h2>6. Sharing, service providers and cross-border transfers</h2>
        <p>
          6.1 With the Restaurant. Diner orders, notes and requests are shared with the Restaurant
          where you order and its Staff. Staff data is visible to the Restaurant’s owner and
          managers.
        </p>
        <p>
          6.2 Service providers (sub-processors). We use the following providers, each bound by
          contract to process data only to provide their service to us and to protect it:
        </p>
        <p>
          Hostinger. Service: the server we run the Service on, with its database, sign-in system
          and file storage (logos, dish photos, uploaded menu photos). Data: all data described in
          Section 3. Location: Mumbai, India.
        </p>
        <p>
          Cloudflare. Service: carries and protects all traffic to the Service; the bot check on our
          website’s forms and the password-reset page (Turnstile); storage for our backups (R2).
          Data: all requests pass through it, with IP addresses; Turnstile sees your IP address and
          browser signals; the backups hold the data described in Section 3, encrypted with a key
          Cloudflare does not have. Location: a worldwide network; the backups in its Asia-Pacific
          region, which can be outside India; US company.
        </p>
        <p>
          Razorpay. Service: subscription payments. Data: owner’s payment details, handled by
          Razorpay. Location: India.
        </p>
        <p>
          Resend. Service: emails to owners and staff (sign-up and password-reset codes, welcome,
          trial and payment reminders, tax invoices, announcements and account notices), and demo
          requests, leads from our ads and support requests to our team. Data: the recipient’s email
          address and the email’s contents, such as the restaurant’s name. Location: Japan (Tokyo),
          where the emails are sent from; Resend, Inc. is a US company.
        </p>
        <p>
          Sentry. Service: error reports. Data: technical error data and the address of the page
          where the error happened; no cookies, headers, form contents, IP addresses or user
          details. Location: EU (Frankfurt, Germany).
        </p>
        <p>
          PostHog. Service: product analytics on staff, owner and admin screens only, and visit
          counts on our website. Data: masked page views and clicks, internal IDs, role, restaurant
          ID; on the website, a random visit number and campaign tags; IP addresses discarded.
          Location: EU (Frankfurt, Germany).
        </p>
        <p>
          OpenRouter, using Google Gemini models. Service: reading menu photos, when a Restaurant
          chooses to, and writing a Hindi version of every dish and category name automatically.
          Data: photos of printed menus, and dish and category names; sent through OpenRouter’s
          zero-data-retention routing, so neither OpenRouter nor Google uses them for training, and
          either keeps them only to detect and prevent abuse, if at all (Google may keep a request
          it flags for up to 90 days). Location: outside India.
        </p>
        <p>
          6.3 Google, for our Google ads. For a visitor who came from one of our Google ads (Section
          3.13), Google’s tag sends Google the ad click’s reference, the page’s address, that a demo
          request was sent or a trial started, the visitor’s IP address and browser details. Google
          is not one of the providers above: it decides how it uses this data, as an independent
          controller, under its own terms and privacy policy (policies.google.com/privacy). With our
          settings it doesn’t use it to personalise ads. Google LLC is a US company, and the data
          can be processed outside India.
        </p>
        <p>
          6.4 Legal and safety disclosures. We may disclose personal data where required by law, a
          court order, or a lawful request from a government agency or law-enforcement authority,
          including under Section 69 of the Information Technology Act, 2000 and the DPDP Act; to
          enforce our Terms; or to protect the rights, property or safety of MenuMesh, Users or the
          public.
        </p>
        <p>
          6.5 Business transfers. If MenuMesh is involved in a merger, acquisition, restructuring or
          sale of assets, personal data may be transferred to the successor, which will be bound by
          this Policy or a policy at least as protective.
        </p>
        <p>
          6.6 Transfers outside India. Some providers above, and Google (Section 6.3), process data
          outside India (error reports and analytics in the EU; emails sent from Japan by Resend, a
          US company; menu photos and dish names with the menu-reading providers; our encrypted
          backups in Cloudflare’s Asia-Pacific region; traffic through Cloudflare’s worldwide
          network; and what Google receives for our Google ads). Section 16 of the DPDP Act permits
          such transfers except to countries restricted by notification of the Central Government.
          We will not transfer personal data to any restricted country, and we will comply with any
          conditions the Government prescribes. We limit what is sent abroad: analytics is masked
          and pseudonymous, Google receives nothing typed into our forms, error reports exclude user
          details, backups are encrypted with a key that stays with us, and menu photos should
          contain no personal data and are deleted from our storage 7 days after the import ends.
        </p>
      </section>

      <section>
        <h2>7. Retention and deletion</h2>
        <p>
          7.1 We keep personal data only as long as needed for the purposes in Section 4 or as
          required by law, and then delete or irreversibly anonymise it.
        </p>
        <p>
          Orders, bills, payments recorded, activity logs, order notes (Restaurant Data): while the
          Restaurant’s account is active, during which the owner can download a copy from the
          Service at any time (the download link lasts 24 hours). After it closes, the owner has 30
          days to ask us for a copy or to reopen the account. Then the logins, Staff and waiter
          details, the Restaurant’s contact details, its support requests and the payer’s details in
          Razorpay’s notices are deleted or anonymised, and the bills, payments, orders (with their
          notes and device IDs), menu, tables and the activity log (without Staff names) are kept
          for 8 years from the closing, then deleted. Bills are kept as issued, so each still
          carries the Restaurant’s phone number and the name of the waiter who served the table.
        </p>
        <p>
          Bill links: a link stops working 30 days after the bill was made. The bill itself is kept
          with the Restaurant Data, as above.
        </p>
        <p>Diner device cookie (cid): up to 1 year on the device; you can delete it at any time.</p>
        <p>
          Uploaded menu photographs: deleted automatically 7 days after the import ends, or 30 days
          after it starts if it never finishes.
        </p>
        <p>
          Deleted waiter profiles: hidden from use but kept while the account is active, so past
          bills and reports show correct names; anonymised with the other personal data after the
          account closes, though a name already on a bill stays with that bill.
        </p>
        <p>
          Owner account data: while the account is active; after it closes, as for Restaurant Data:
          the login and contact details go after the 30 days, and the business details on bills and
          invoices (legal name, address, phone number, GSTIN, FSSAI licence number) are kept with
          those records.
        </p>
        <p>
          Demo requests and entries from our ads: until you ask us to delete them; if one leads to
          an account, the person’s details go with that account’s personal data after it closes.
        </p>
        <p>
          Entries from our ads that we could not add (for example, without a valid mobile number),
          and test entries: 30 days, then their details are deleted. For every entry we keep a
          record without your details (the platform, its reference for the entry, the result and the
          time), so the same entry is never added twice.
        </p>
        <p>Sign-ups never confirmed with the emailed code: 7 days, with their photo.</p>
        <p>
          MenuMesh’s own invoices, subscription and accounting records: 8 years from the end of the
          relevant financial year, as required by the Companies Act, 2013 and tax laws.
        </p>
        <p>
          Security, access and request logs: our server’s logs 180 to 187 days (one year from May
          2027), or longer where required by the DPDP Rules, CERT-In directions or other law;
          sign-in records (Section 3.8) while the login exists.
        </p>
        <p>Product analytics: up to 12 months.</p>
        <p>
          Google’s ad-click cookies (Section 5): 90 days on your device. What Google receives for
          our Google ads is kept under Google’s own policy (Section 6.3).
        </p>
        <p>Error reports: up to 90 days.</p>
        <p>Grievance and rights-request records: 3 years from closure of the request.</p>
        <p>
          Backups: encrypted daily copies are deleted after 30 days and monthly copies after 366
          days; the database’s change log, which lets us restore to a point in time, after 15 days.
          Data deleted from the Service remains in these copies until they are deleted.
        </p>
        <p>
          7.2 Unpaid or suspended accounts. Data of accounts in read-only mode or suspension is kept
          in full. If an account remains unpaid for more than 60 days and is closed, the
          post-closure periods above apply.
        </p>
        <p>
          7.3 Exceptions. We may keep data longer where needed to comply with a legal obligation, an
          order of a court or authority, or to establish, exercise or defend legal claims.
        </p>
      </section>

      <section>
        <h2>8. Security and breach notification</h2>
        <p>
          8.1 We take reasonable security safeguards to prevent personal data breaches, including:
        </p>
        <p>
          (a) separation of each Restaurant’s data from every other Restaurant by rules enforced
          within the database;
        </p>
        <p>
          (b) HTTPS encryption for all traffic, and strict browser security headers including a
          Content Security Policy;
        </p>
        <p>(c) hashed storage of passwords by our sign-in system;</p>
        <p>
          (d) two-factor authentication for MenuMesh platform administrators, with every support
          view of a Restaurant’s data logged;
        </p>
        <p>(e) rate-limiting of Diner orders and logging of sensitive Staff actions;</p>
        <p>
          (f) monitoring and alerts, daily backups, and access to personal data restricted to
          personnel who need it;
        </p>
        <p>(g) contractual obligations on our service providers.</p>
        <p>
          8.2 No system is completely secure. Restaurants and Staff must keep their passwords
          confidential and report any suspected misuse to us immediately.
        </p>
        <p>
          8.3 If a breach occurs. Where we are the Data Fiduciary, we will inform affected persons
          and the Data Protection Board of India as required by the DPDP Act and DPDP Rules,
          including the nature and likely consequences of the breach and the steps taken. Where we
          act for a Restaurant, we will notify the Restaurant promptly so it can meet its
          obligations. We will also report cyber-security incidents to CERT-In as required by law.
        </p>
      </section>

      <section>
        <h2>9. Your rights and how to exercise them</h2>
        <p>9.1 Under the DPDP Act, you have the right to:</p>
        <p>
          (a) obtain a summary of the personal data being processed about you and the processing
          activities, and the identities of those it has been shared with (Section 11);
        </p>
        <p>
          (b) have inaccurate or misleading data corrected, incomplete data completed, and data
          updated (Section 12);
        </p>
        <p>
          (c) have your data erased when it is no longer needed for the specified purpose, unless
          retention is required by law (Section 12);
        </p>
        <p>
          (d) withdraw consent at any time, where processing is based on consent, with the same ease
          as it was given; this does not affect processing done before withdrawal (Section 6(4));
        </p>
        <p>(e) have your grievance redressed (Section 13); and</p>
        <p>
          (f) nominate another person to exercise your rights in the event of your death or
          incapacity (Section 14).
        </p>
        <p>
          9.2 How to make a request. Email the Grievance Officer at tanishqjain010@menumesh.in with
          the subject “Data request”, stating the right you wish to exercise. Diners should include
          the restaurant name, the table, and the date and approximate time of the order. Owners and
          Staff should write from, or name, the account concerned. People who booked a demo or
          answered one of our ads should give the mobile number they used.
        </p>
        <p>
          9.3 Verification. We may ask for information reasonably needed to confirm your identity or
          link you to the data, and will not act on a request we cannot verify. Because Diners are
          not identified by name, we may be unable to locate Diner data without the details above.
        </p>
        <p>
          9.4 Requests about data we hold for a Restaurant. Where the Restaurant is the Data
          Fiduciary, we will forward your request to it and assist it in responding, or respond on
          its instructions.
        </p>
        <p>
          9.5 Timelines. We will acknowledge requests within 24 hours and aim to resolve them within
          15 days, and in any event within the period prescribed under the DPDP Rules.
        </p>
        <p>
          9.6 Your duties. Under Section 15 of the DPDP Act, you must not impersonate another
          person, suppress material information, register false or frivolous complaints, or furnish
          false information when exercising your rights.
        </p>
        <p>
          9.7 Complaint to the Board. If you are not satisfied with our response, you may complain
          to the Data Protection Board of India, after first exhausting the grievance process above,
          in the manner prescribed under the DPDP Act.
        </p>
      </section>

      <section>
        <h2>10. Children, Staff data and Restaurants’ responsibilities</h2>
        <p>
          10.1 Children. The Service is not directed at children. Restaurant accounts and Staff
          Logins may be held only by persons aged 18 or above. Diners under 18 should order with a
          parent, guardian or the adult paying the bill. We do not knowingly collect identifying
          data from children, and we do not carry out tracking, behavioural monitoring or targeted
          advertising directed at children, nor behavioural monitoring or targeted advertising
          directed at anyone. Counting which of our Google ads bring demo requests and trials
          (Section 3.13) is not used to profile anyone or to choose the ads they see. If you believe
          a child’s personal data has been provided to us, contact the Grievance Officer and we will
          take appropriate action.
        </p>
        <p>
          10.2 Staff data. Restaurants enter the names and, optionally, the mobile numbers and other
          details of their Staff. Each Restaurant is responsible for informing its Staff of this and
          for having a lawful basis to do so. Staff may exercise their rights through their employer
          or by contacting us.
        </p>
        <p>
          10.3 Restaurants as Data Fiduciaries. Restaurants must use Diner and Staff data only for
          running their business and in compliance with the DPDP Act, and must not use the Service
          to collect Diners’ personal data for marketing or to track Diners.
        </p>
      </section>

      <section>
        <h2>11. Grievance Officer, changes and contact</h2>
        <p>
          11.1 Grievance Officer (under the DPDP Act, the Information Technology Act, 2000 and the
          rules made under them):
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
          For help with the Service and billing, write to support@menumesh.in, or call or message us
          on WhatsApp at +91 92441 17127, every day from 10 am to 10 pm IST.
        </p>
        <p>
          11.2 Changes to this Policy. We may update this Policy to reflect changes in the Service,
          our providers or the law. We will post the updated Policy here with a new “Last updated”
          date and, for material changes, notify Restaurant owners by email or in-app notice before
          they take effect. Where a change requires fresh consent, we will seek it.
        </p>
        <p>
          11.3 Language. This Policy may be made available in Hindi and other languages listed in
          the Eighth Schedule to the Constitution. If there is any inconsistency, the English
          version prevails.
        </p>
        <p>
          11.4 Governing law. This Policy is governed by the laws of India, and disputes are subject
          to Section 16 of the MenuMesh Terms of Service.
        </p>
      </section>
    </>
  );
}
