# Build plan: WhatsApp bill, takeaway, kitchen tickets, fair split

Written 23 December 2026. Build 1 was built the same day (docs/DECISIONS.md P11-20) and is in
production since v1.5.0, that morning. Build 2 was built that day too (P11-22) and is in production
since v1.6.0, 1 January 2027. Build 4 was built on 1 January 2027 (P11-23), before build 3, and is in
production since v1.7.0, 2 January 2027. Build 3 was built on 2 January 2027 (P11-24) and waits for a
test on real printers and a release. Nothing else gets built until the owner says so.

## Order of work

| #   | Build           | What restaurants get first                                                                | My build time          | Plans (suggested) | Outside cost                                                                             |
| --- | --------------- | ----------------------------------------------------------------------------------------- | ---------------------- | ----------------- | ---------------------------------------------------------------------------------------- |
| 1   | WhatsApp bill   | The bill as a private link, sent from the restaurant's own WhatsApp or saved by the guest | done in about 1¼ hours | All               | None                                                                                     |
| 2   | Takeaway        | Counter orders with token numbers, through kitchen and billing                            | built                  | All               | None                                                                                     |
| 3   | Kitchen tickets | Tickets (KOT) print by themselves, by kitchen station                                     | built                  | Growth, Pro       | None with the two test printers already used for bills; new ones about ₹6,000 to ₹11,500 |
| 4   | Fair split      | Each phone sees its own share; staff tick off each payment                                | built                  | Growth, Pro       | None                                                                                     |

The times include tests and one review, and are judged by build 1. They leave out waiting for
answers, GitHub's checks and releases.

Why this order:

- The WhatsApp bill is the smallest, and fair split reuses its guest page.
- Takeaway comes before kitchen tickets, so tickets carry token numbers from the first day.
- Takeaway and fair split both change billing. Doing them apart keeps each money change small
  enough to check well.
- The printers can be checked, or bought, while 1 and 2 are being built.

Each build is one pull request with one database change, and one release on the owner's word.

No restaurant pays for MenuMesh yet. Suggested: show 2 to 4 to five restaurant owners before
building them. Their answers may change the order.

## 1. WhatsApp bill

**First version**

- After billing, staff press **WhatsApp** on the bill and type the guest's number. WhatsApp opens with
  the message ready: thanks, bill number, amount, link. Staff tap send. It goes from the
  restaurant's own WhatsApp, so it costs nothing.
- The guest can also press **Save on WhatsApp** on their own phone, with no number at all.
- The link opens the same customer copy guests see today. It works for 30 days. If the bill is
  voided, the page says so and shows nothing else.
- MenuMesh never receives the guest's number: it goes from the staff member's screen straight into
  WhatsApp.

**What changed inside**

- One column on bills: a random code, made with the bill. The link stops 30 days after the bill was
  made.
- The page sits at `/t/<code>/bill`. The server's logs already hide what follows `/t/`, so the owner
  has no server step. The table's pages moved into a route group, because their shared layout looks
  up a table by that code.
- Screens: the bill page, the guest's Orders page, the new public page.
- Lines on bill links in the privacy page.

**Automatic sending: asked for on 23 December 2026, waiting on the owner's word.** The guest may give a
number when ordering, and the bill goes to it on WhatsApp by itself once it is made. It uses
WhatsApp's paid API. The owner chose the place and the plans, then asked to wait over the number the
messages come from. Nothing is built.

- **Chosen:** an optional box on the cart page, above **Place order**; Growth and Pro only, as
  MenuMesh pays about ₹0.14 a message with GST (30 a day is about ₹120 a month). Starter keeps the
  WhatsApp button.
- **Open: whose number sends.** Meta says every business must have its own account and number, and
  that sharing a messaging account across several businesses is against its policy. Whether that
  covers MenuMesh sending as itself, with the restaurant's name in the message, it doesn't say. With
  one shared number Meta could block it, or restrict the Meta account the ads run from. A number for
  each restaurant is clearly allowed, but each restaurant then needs its own number, Meta account and
  payment set-up, and MenuMesh has to become one of Meta's Tech Providers. Meta support should answer
  in writing before a real restaurant uses a shared number.
- **The guest's consent:** the line by the box must name who will send. The number is kept until the
  bill is sent, then deleted, and staff see only its last digits. The privacy page changes (2.2, 2.3,
  3.1, 3.8, the providers, 7.1), in words the owner approves.
- **What it needs from Meta:** a number not in use on WhatsApp, an account in rupees with a way to
  pay, and the message approved as a utility template. Our own account needs no app review. A new
  account reaches 250 different people a day, and 2,000 once Meta has cleared it.
- **What to build around:** the send call has no protection against sending twice; an accepted
  message may still not arrive, so its status comes by webhook; the template should expire within 12
  hours, so a bill never turns up days late; and the button's address can change only at its end, so
  it would be `/t/<code>`, sent on to the bill.

## 2. Takeaway

Built on 23 December 2026 (docs/DECISIONS.md P11-22).

**First version**

- **New takeaway** on Live orders and the worker board: pick dishes, get a token. Tokens restart at 1
  each business day. The kitchen sees "Takeaway 23".
- Pay first or pay at pickup, whichever suits. The kitchen keeps working on a paid order until staff
  press **Handed over**.
- The bill says "Token 23, Takeaway" instead of a table. It asks for no waiter, adds no service
  charge, and can add a packing charge.
- Total orders, reports and the CSV can show dine-in and takeaway apart.
- Only the token is kept, no name or phone.

**What changed inside**

- A takeaway order is a table session without a table. The first idea, one hidden "table" per
  restaurant, would have had to be kept out of every place that lists or counts tables.
- New: order type and token on the session and the bill, a packing charge on the bill (before GST, at
  the same rate) and the usual one in Settings, a "handed over" time.
- Changed: the waiter rule at billing; the rule that stops kitchen steps once a bill exists; the
  board and kitchen lists; void and reopen; Total orders; reports; the data export; usage numbers.
- One review, for the billing part.

**Chosen by the owner on 23 December 2026:** takeaway cards in a section of their own above the
tables, one packing charge an order, and today's look with a little motion.

**Later:** guests order takeaway themselves from a QR at the counter; a "now ready" token screen for
a TV; a cashier login.

## 3. Kitchen tickets (KOT)

Built on 2 January 2027 (docs/DECISIONS.md P11-24).

**First version**

- The owner makes stations (Main kitchen, Tandoor, Juice counter) in Settings and picks one for each
  menu category.
- Every accepted order prints one ticket per station: ticket number, table or token, round, time,
  dishes, notes. No prices.
- A removed or cancelled dish prints a CANCELLED ticket. A table change prints a TABLE CHANGED ticket.
- A new **Kitchen printer** page, opened with a kitchen login, runs on the device beside the printer:
  - **Windows PC:** any printer installed in Windows. It prints without a dialog once Chrome is
    started with its silent-print setting; the page gives the line for the shortcut.
  - **Android phone or tablet:** Bluetooth printers, straight from Chrome, after pairing once.
- A ticket not printed within a minute shows a warning on the staff and manager screens, with **Print
  here** and **Kitchen knows**. The printer page has **Print again**.

**Limits to say openly**

- The page has to stay open on that device.
- One printer per device. Two kitchens need two devices, and a station only one: with two, a reprint
  can show a wrong quantity.
- A network printer works only through a Windows PC it is installed on.
- Nobody can tell when the paper runs out, or that a printer installed in Windows is switched off.

**What changed inside**

- New tables for stations and for tickets. The ticket table is also the print queue: waiting,
  printing, printed, skipped. Each menu category has a station, or none on purpose.
- The database makes the tickets itself the moment an order is accepted, whichever screen accepted
  it, so the ordering code stayed as it was.
- A new plan feature, `kot_printing`.

**Chosen by the owner on 2 January 2027:** big and clear tickets, a page with its status on top and the
tickets below, stations in a Settings tab of their own, and today's look with a little motion.

**Left out on purpose:** tickets in Hindi, a station for a single dish, several printers on one device,
printing with the screen off, a report of tickets.

**Still to do: a test with real printers,** as docs/PILOT.md has it: a USB printer on a Windows PC, a
Bluetooth one on Android, and a network printer installed on a Windows PC. Silent printing was tried
on a Windows PC without a receipt printer, and the Bluetooth way only against a stand-in. If a test
fails, the Android app below moves up.

**Later: a MenuMesh Android app** that prints to network, USB and several printers with the screen
off. One to two days of my work (a guess: it would be the first Android app here), US$25 once to
Google Play, and a D-U-N-S company number that can take up to 28 days.

## 4. Fair split

Built on 1 January 2027 (docs/DECISIONS.md P11-23).

**First version**

- After billing, every phone that ordered sees **Your share**: its own dishes plus an equal part of
  the shared ones. Discount, tax and round-off are spread in proportion, and the shares always add up
  to the bill exactly.
- Two ways: **By dishes**, or **Equally** between a chosen number of people. A guest can mark their
  own dish as shared. Staff can move any dish. Dishes added by staff count as shared.
- Someone who didn't order opens the bill link from build 1.
- Each share has its own UPI QR with the right amount, on the staff screen and on the printed bill.
  The guest scans it with any UPI app. On their own phone they can copy the UPI ID and the amount.
- **I've paid** on the guest's phone is only a note to staff. Staff check the soundbox or the UPI app
  and press **Received**. The bill turns Paid when every share is in.
- If someone leaves, the bill shows what is still due. Staff move that share to the others or take
  cash.
- Billing lists today's bills still waiting for payment, those where a guest says they paid first.

**Why there is no button that opens the UPI app:** in a test published on 17 December 2026, Google
Pay, PhonePe, Paytm, BHIM and Amazon Pay on Android refused payments started from a web page to a
personal UPI ID. Scanning the QR and copying the ID worked in all six apps tried.

**One tax invoice per table, paid in parts.** Separate GST bills are left for later: once an invoice
is out, splitting it takes a credit note.

**What changes inside**

- Two new tables: the shares (the bill, share number, amount, what the guest said) and whose each dish
  is. No phone is stored with a share, only its number. A payment can belong to a share.
- A payment used to cover the full bill in one go. "Part paid" is now worked out from what was
  received, not stored, and every total that reads payments was checked: Total orders, reports, the
  platform's numbers.
- Once one share is received the split is locked; only the rest can be divided again.
- It uses the plan feature "Split payments", which Growth and Pro already have.
- One review, since it is all about money.

**Chosen by the owner on 1 January 2027:** the guest's share as a card above the bill, guests and staff
may both change the split until the first share is received, a list on the bill page with each share's
QR on tap, and today's look with a little motion.

**Left out on purpose:** one person paying two shares (staff receive both); sharing a dish between only
some of the guests; splitting the quantity of one line.

**Later:** payments that confirm themselves through the restaurant's own gateway account (Cashfree
publishes 1.95%); separate GST bills for one table.

## Questions for the owner

1. Is the order of 2 to 4 right? Takeaway and fair split came first, then kitchen tickets. All four
   are built.
2. Who makes the bill at a takeaway counter? Built as suggested: owner and manager logins only, with a
   cashier login when a restaurant asks.
3. Packing charge: answered on 23 December 2026, one amount per order that staff can change.
4. Printers: answered on 2 January 2027, there are a USB, a Bluetooth and a network printer to test
   with. Still open: what do the restaurants you talk to have at the counter, a Windows PC or Android?
5. Are the plans in the table right?
6. For the CA: is the packing charge taxed with the food at the same rate, and may a bill be given
   only as a link, without paper?

## Taken as agreed unless the owner objects

- None of the four stores a guest's name or phone number.
- Tickets are in English first, Hindi later.
- Design choices for each new screen are shown before it is built.
- The website's feature and price pages change with each release, in English and Hindi.
- Each build has database, unit and browser tests; kitchen tickets are also tested on real printers.
- Left out for now: delivery, Zomato and Swiggy, offline billing, stock, loyalty, several outlets.

## Where the outside facts come from

Read on 23 December 2026. "Vendor" means a company selling the service said it.

- **WhatsApp price:** ₹0.115 a utility message plus 18% GST
  ([Interakt](https://www.interakt.shop/whatsapp-business-api/whatsapp-business-api-pricing/), vendor).
  Indian rates stay the same in January 2027, and from then on Meta delivers nothing for an eligible
  Indian business whose account isn't in rupees
  ([Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)).
- **One WhatsApp number for many restaurants:** each business its own
  ([Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/authentication-templates/authentication-best-practices),
  on its page about login codes);
  [Tech Providers](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/overview)
  serve other businesses, each paying Meta itself.
- **WhatsApp's other rules** (Meta): [consent](https://developers.facebook.com/documentation/business-messaging/whatsapp/getting-opt-in),
  [daily limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits),
  [expiry](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/time-to-live),
  [the button's address](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/components).
- **Bluetooth printing from Chrome on Android:**
  [Chromium notice, April 2025](https://groups.google.com/a/chromium.org/g/blink-dev/c/BqUGCcurReE).
- **Printer prices:** 58 mm Bluetooth about ₹1,600 to ₹2,800, 80 mm USB and LAN about ₹4,500 to
  ₹8,500 ([IndiaMART](https://m.indiamart.com/impcat/thermal-printer.html), listings).
- **Google Play and D-U-N-S:**
  [Android's FAQ](https://developer.android.com/developer-verification/guides/faq).
- **UPI links from web pages:**
  [developer's test, 17 December 2026](https://dev.to/shivams136/how-i-built-a-0-commission-upi-donation-page-with-no-backend-6a8).
  One person's test, on Android only.
- **UPI fee:** a 0.4% fee on merchant payments above ₹2,000 was announced for October 2026, then
  [postponed](https://newsonair.gov.in/npci-postpones-implementation-of-mdr-on-select-person-to-merchant-upi-transactions/).
  No new date found.
- **Gateway fee:** [Cashfree](https://www.cashfree.com/blog/upi-charges-new-mdr-rules/), vendor.
- **Takeaway GST:** 5% without input credit, as for dine-in
  ([Tally](https://tallysolutions.com/gst/gst-on-restaurant-services-dine-in-vs-takeaway-vs-delivery-apps/)).
  The CA should confirm.
- **Service charge:**
  [High Court ruling, March 2025](https://newsonair.gov.in/delhi-hc-rules-restaurants-cant-impose-mandatory-service-charge-in-bills),
  [November 2026](https://www.republicworld.com/india/delhi-hc-clarifies-no-interim-relief-to-restaurants-against-ban-on-mandatory-service-charges-2026-11-19-141391).
