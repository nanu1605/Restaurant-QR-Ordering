import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';

import { adminClient, logInWithCode, TEST_PASSWORD } from './helpers';
import { createLiveRestaurant, openCustomerPhone, openLiveScreen } from './live-fixtures';
import { ownerClient } from './report-fixtures';

// Takeaway (docs/DECISIONS.md P11-22), with the counter's, the waiter's and the kitchen's screens
// open side by side: a token at once, a bill before or after the food is ready, one packing charge
// with GST on it, and the order on every board until someone hands it over.

const LIVE = { timeout: 5_000 };

/** A takeaway card on a board, found by its token. */
const takeawayCard = (page: Page, token: number) =>
  page.locator(`button[data-takeaway="${token}"]`);

/** Picks a dish in the open New takeaway sheet and places the order; returns the token's sheet. */
async function placeTakeaway(page: Page, dish: string, quantity = 1) {
  const picker = page.getByRole('dialog', { name: 'New takeaway order' });
  await picker.getByRole('button', { name: `Add ${dish}` }).click();
  const round = picker.getByRole('list', { name: 'This round' });
  for (let more = 1; more < quantity; more++) {
    await round.getByRole('button', { name: `One more ${dish}` }).click();
  }
  await picker.getByRole('button', { name: 'Place order' }).click();
  return page.getByRole('dialog', { name: 'Order placed' });
}

/** From the bill builder; returns the bill's address. */
async function generateBill(page: Page) {
  await page.getByRole('button', { name: 'Generate bill' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText(
    'The kitchen keeps working on the order until it is handed over.',
  );
  await confirm.getByRole('button', { name: 'Generate bill' }).click();
  await expect(page.getByRole('heading', { name: /^Bill INV\// })).toBeVisible();
  return page.url();
}

test('a takeaway order is paid for, cooked and handed over by its token', async ({
  browser,
  baseURL,
}) => {
  test.slow();
  const r = await createLiveRestaurant();
  const db = adminClient();
  await db
    .from('restaurants')
    .update({
      gst_mode: 'regular',
      gstin: '23AAACD1234E1Z5',
      gst_rate_bps: 500,
      prices_include_tax: false,
    })
    .eq('id', r.restaurantId)
    .throwOnError();
  const kitchen = await openLiveScreen(browser, r, 'kitchen', '/staff/kitchen', baseURL!);
  const { context, page } = await openLiveScreen(browser, r, 'owner', '/admin/settings', baseURL!);

  // The usual packing charge.
  await page.getByRole('tab', { name: 'Tax & charges' }).click();
  const tax = page.getByRole('tabpanel', { name: 'Tax & charges' });
  const usualPacking = tax.getByRole('textbox', {
    name: 'Packing charge for takeaway (₹)',
  });
  await usualPacking.fill('20');
  // At the left, near its label, in a box no wider than an amount needs.
  await expect(usualPacking).toHaveCSS('text-align', 'start');
  expect((await usualPacking.boundingBox())!.width).toBeLessThan(150);
  await tax.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();

  // The token comes at once, and the kitchen has the order.
  await page.goto('/admin/live');
  const section = page.getByRole('region', { name: /^Takeaway/ });
  await expect(page.getByRole('region', { name: 'Tables' })).toBeVisible();
  await expect(section).toHaveCount(0);
  await page.getByRole('button', { name: 'New takeaway' }).click();
  const placed = await placeTakeaway(page, 'Paneer Tikka', 2);
  const token = placed.getByRole('group');
  await expect(token).toHaveAccessibleName('Order placed Token 1 Tell the guest this number.');
  await expect(token).toBeFocused();
  const ticket = kitchen.page.getByRole('article', { name: 'Takeaway 1' });
  await expect(ticket).toContainText('2 × Paneer Tikka', LIVE);

  // The bill: 2 × ₹280 and the packing charge, with 5% GST on both, and no waiter.
  await placed.getByRole('link', { name: 'Make bill' }).click();
  const totals = page.getByRole('region', { name: 'Bill for Takeaway 1' });
  const packing = totals.getByRole('textbox', { name: 'Packing charge (₹)' });
  await expect(packing).toHaveValue('20');
  await expect(totals).toContainText('Packing charge₹20.00');
  await expect(totals).toContainText('CGST 2.5%₹14.50');
  await expect(totals).toContainText('Grand total₹609.00');
  await expect(page.getByRole('button', { name: /waiter/i })).toHaveCount(0);
  await packing.fill('30');
  await expect(totals).toContainText('CGST 2.5%₹14.75');
  await expect(totals).toContainText('Grand total₹620.00');
  const billUrl = await generateBill(page);
  const bill = page.getByRole('article');
  await expect(bill).toContainText('Token 1');
  await expect(bill).toContainText('Packing charge₹30.00');
  await expect(bill).toContainText(/Round off\+?₹0\.50/);
  await expect(bill).toContainText('Grand total₹620.00');

  // The guest's link needs no table.
  const { data } = await db
    .from('bills')
    .select('share_code')
    .eq('restaurant_id', r.restaurantId)
    .single()
    .throwOnError();
  const guest = await openCustomerPhone(browser, `/t/${data!.share_code}/bill`, baseURL!);
  const copy = guest.page.getByRole('article');
  await expect(copy).toContainText('Token 1');
  await expect(copy).toContainText('Packing charge₹30.00');

  await page.getByRole('button', { name: 'Record payment' }).click();
  const payment = page.getByRole('dialog', { name: 'Record payment' });
  await payment.getByRole('button', { name: 'UPI' }).click();
  await payment.getByRole('button', { name: 'Record payment' }).click();
  await expect(payment).toBeHidden();

  // Billed and paid, and the kitchen still has it.
  await page.goto('/admin/live');
  await expect(takeawayCard(page, 1)).toHaveAttribute('data-state', 'in_progress');
  await expect(takeawayCard(page, 1)).toContainText('Paid');
  await ticket.getByRole('button', { name: 'Start all for Takeaway 1' }).click();
  await kitchen.page
    .getByRole('region', { name: /^Preparing/ })
    .getByRole('button', { name: 'Mark all ready for Takeaway 1' })
    .click();
  await expect(takeawayCard(page, 1)).toHaveAttribute('data-state', 'ready', LIVE);

  // Paid and ready, so one tap hands it over, everywhere.
  await kitchen.page
    .getByRole('region', { name: /^Ready/ })
    .getByRole('button', { name: 'Handed over for Takeaway 1' })
    .click();
  await expect(kitchen.page.getByText('Takeaway 1 handed over')).toBeVisible();
  await expect(kitchen.page.getByRole('article')).toHaveCount(0);
  await expect(section).toHaveCount(0, LIVE);

  await page.goto('/admin/total-orders');
  await expect(page.getByText('Takeaway: 1 bill, ₹620.00')).toBeVisible();
  const type = page.getByRole('combobox', { name: 'Type' });
  await type.selectOption('Dine-in');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(/type=dine-in/);
  await expect(page.getByRole('row', { name: /INV\// })).toHaveCount(0);
  await type.selectOption('Takeaway');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(/type=takeaway/);
  await expect(page.getByRole('row', { name: /INV\// })).toContainText('Takeaway 1');

  // Voided to add a dish, it is back with its token.
  await page.goto(billUrl);
  await expect(page.getByRole('button', { name: 'Handed over' })).toHaveCount(0);
  await expect(page.getByRole('listitem').filter({ hasText: 'Handed over' })).toBeVisible();
  await page.getByRole('button', { name: 'Void bill' }).click();
  const voidDialog = page.getByRole('dialog', { name: /^Void INV/ });
  await voidDialog.getByRole('radio', { name: 'Add more dishes' }).click();
  await voidDialog.getByRole('checkbox', { name: /Reopen order to add items/ }).click();
  await voidDialog.getByRole('button', { name: 'Void and reopen order' }).click();
  await page.waitForURL('**/admin/billing');
  await expect(page.getByRole('link', { name: 'Bill Takeaway 1' })).toBeVisible();
  await page.goto('/admin/live');
  await expect(takeawayCard(page, 1)).toContainText('Not billed');

  for (const screen of [context, kitchen.context, guest.context]) await screen.close();
});

test('a waiter takes takeaway orders, and a manager bills one and cancels one', async ({
  browser,
  baseURL,
}) => {
  test.slow();
  // Every plan has it.
  const r = await createLiveRestaurant({ plan: 'starter' });
  const ravi = await openLiveScreen(browser, r, 'ravi', '/staff', baseURL!);
  const owner = await openLiveScreen(browser, r, 'owner', '/admin/live', baseURL!);

  await ravi.page.getByRole('button', { name: 'New takeaway' }).click();
  const placed = await placeTakeaway(ravi.page, 'Chicken 65');
  await expect(placed.getByRole('group')).toContainText('1');
  // Only managers make bills.
  await expect(placed.getByRole('link')).toHaveCount(0);
  await expect(owner.page.getByText('New order · Takeaway 1')).toBeVisible(LIVE);
  await expect(takeawayCard(owner.page, 1)).toHaveAttribute('data-state', 'in_progress', LIVE);

  // The next guest in the queue.
  await placed.getByRole('button', { name: 'New order' }).click();
  await placeTakeaway(ravi.page, 'Paneer Tikka');
  await expect(placed.getByRole('group')).toContainText('2');
  await placed.getByRole('button', { name: 'Done' }).click();
  await expect(placed).toBeHidden();

  // Another round, while there is no bill.
  await takeawayCard(ravi.page, 1).click();
  const drawer = ravi.page.getByRole('dialog', { name: /^Takeaway 1/ });
  await expect(drawer).toContainText('Ask a manager to make the bill first.');
  await expect(drawer.getByRole('button', { name: /^(Handed over|Cancel order)$/ })).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Add dishes' }).click();
  const more = ravi.page.getByRole('dialog', { name: 'Add dishes · Takeaway 1' });
  await more.getByRole('button', { name: 'Add Paneer Tikka' }).click();
  await more.getByRole('button', { name: 'Place order' }).click();
  await expect(more).toBeHidden();
  await expect(drawer.getByRole('region', { name: 'Round 2' })).toBeVisible();

  // No packing charge is set, so the bill has none.
  await takeawayCard(owner.page, 1).click();
  await owner.page
    .getByRole('dialog', { name: /^Takeaway 1/ })
    .getByRole('link', { name: 'Make bill' })
    .click();
  await expect(owner.page.getByRole('textbox', { name: 'Packing charge (₹)' })).toHaveValue('');
  await generateBill(owner.page);
  await expect(owner.page.getByRole('article')).toContainText('Grand total₹600.00');
  await expect(owner.page.getByRole('article')).not.toContainText('Packing charge');

  // Not paid and not ready: it asks before it hands the order over.
  await expect(drawer).toContainText('Not paid', LIVE);
  await expect(drawer.getByRole('button', { name: /^(Add dishes|Remove)/ })).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Handed over' }).click();
  const ask = ravi.page.getByRole('alertdialog', { name: 'Hand over Takeaway 1?' });
  await expect(ask).toContainText('It isn’t paid yet.');
  await expect(ask).toContainText('2 dishes aren’t marked ready.');
  await ask.getByRole('button', { name: 'Hand over' }).click();
  await expect(drawer).toBeHidden();
  await expect(takeawayCard(ravi.page, 1)).toHaveCount(0);

  await owner.page.goto('/admin/live');
  await expect(takeawayCard(owner.page, 1)).toHaveCount(0);
  await takeawayCard(owner.page, 2).click();
  await owner.page
    .getByRole('dialog', { name: /^Takeaway 2/ })
    .getByRole('button', { name: 'Cancel order' })
    .click();
  const cancel = owner.page.getByRole('dialog', { name: 'Cancel Takeaway 2' });
  await cancel.getByRole('textbox', { name: 'Reason' }).fill('Guest left');
  await cancel.getByRole('button', { name: 'Cancel order' }).click();
  await expect(takeawayCard(ravi.page, 2)).toHaveCount(0, LIVE);
  await owner.page.goto('/admin/total-orders');
  await owner.page.getByRole('link', { name: 'Closed without bill' }).click();
  await expect(owner.page.getByRole('row', { name: /Takeaway 2/ })).toContainText('Guest left');

  await Promise.all([ravi.context.close(), owner.context.close()]);
});

const WCAG_22_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** What doesn't fit, can't be read or is too small to tap in one part of the page. */
async function faults(page: Page, at: string, part: string) {
  const scheme = await page.evaluate(() =>
    matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  );
  // A dialog still growing in measures smaller than it is.
  await page.locator(part).evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined)),
    ).then(() => undefined),
  );
  const layout = await page.locator(part).evaluate((element) => [
    ...(document.documentElement.scrollWidth > document.documentElement.clientWidth
      ? ['the page scrolls sideways']
      : []),
    ...(element.scrollWidth > element.clientWidth ? ['it scrolls sideways'] : []),
    ...Array.from(element.querySelectorAll('button, a[href], input:not([type=hidden])')).flatMap(
      (control) => {
        const { width, height } = control.getBoundingClientRect();
        // A link inside a sentence is as tall as its line.
        const inText = getComputedStyle(control).display === 'inline';
        // The input behind a radio button or checkbox of ours is a pixel, never tapped itself.
        return width > 1 && !inText && (width < 44 || height < 44)
          ? [`"${control.textContent}" is ${Math.round(width)}x${Math.round(height)}`]
          : [];
      },
    ),
  ]);
  const axe = new AxeBuilder({ page }).include(part).withTags(WCAG_22_AA);
  const { violations } = await axe.analyze();
  return [
    ...layout,
    ...violations.flatMap(({ id, nodes }) =>
      nodes.map((node) => `${id}: ${node.target.join(' ')}`),
    ),
  ].map((fault) => `${at}, ${scheme}: ${fault}`);
}

/** A 360 px phone, signed in, with no motion. */
async function openPhone(browser: Browser, slug: string, username: string, baseURL: string) {
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 360, height: 740 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await page.goto('/login');
  await logInWithCode(page, slug, username, TEST_PASSWORD);
  await page.waitForURL(/\/(staff|admin)/);
  return { context, page };
}

test('takeaway screens fit a phone and read in both themes', async ({ browser, baseURL }) => {
  test.slow();
  const r = await createLiveRestaurant();
  await adminClient()
    .from('restaurant_members')
    .update({ ui_lang: 'hi' })
    .eq('id', r.logins.ravi.memberId)
    .throwOnError();
  const client = await ownerClient(r);
  const place = async (key: string) => {
    const { data } = await client
      .rpc('staff_place_takeaway', {
        p_items: [
          { menu_item_id: r.item.paneer, quantity: 2 },
          { menu_item_id: r.item.chicken65, quantity: 1 },
        ],
        p_idempotency_key: `e2e-${key}-${r.restaurantId}`,
      })
      .throwOnError();
    return data as { session_id: string };
  };
  const billed = await place('billed');
  const open = await place('open');
  const { data: bill } = await client
    .rpc('admin_generate_bill', {
      p_session_id: billed.session_id,
      p_discount_type: 'none',
      p_discount_value: 0,
      p_discount_reason: '',
      p_apply_service_charge: false,
      p_packing_charge_paise: 2_000,
    })
    .throwOnError();
  const { bill_id: billId } = bill as { bill_id: string };

  const found: string[] = [];
  const ravi = await openPhone(browser, r.slug, 'ravi', baseURL!);
  const owner = await openPhone(browser, r.slug, 'owner', baseURL!);
  for (const colorScheme of ['light', 'dark'] as const) {
    // The worker panel in Hindi, which runs longer than English.
    await ravi.page.emulateMedia({ colorScheme });
    await ravi.page.goto('/staff/kitchen');
    await expect(ravi.page.getByRole('article', { name: 'पार्सल 1' })).toBeVisible();
    found.push(...(await faults(ravi.page, 'kitchen', 'main')));
    await ravi.page.goto('/staff');
    await expect(takeawayCard(ravi.page, 2)).toBeVisible();
    found.push(...(await faults(ravi.page, 'board', 'main')));
    await takeawayCard(ravi.page, 1).click();
    const drawer = ravi.page.getByRole('dialog', { name: /^पार्सल 1/ });
    await drawer.getByRole('button', { name: 'दे दिया' }).click();
    await expect(ravi.page.getByRole('alertdialog')).toContainText('पैसे अभी नहीं मिले हैं।');
    found.push(...(await faults(ravi.page, 'hand over', '[role=alertdialog]')));
    await ravi.page.keyboard.press('Escape');
    await expect(ravi.page.getByRole('alertdialog')).toBeHidden();
    found.push(...(await faults(ravi.page, 'drawer', '[role=dialog]')));
    await ravi.page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    await owner.page.emulateMedia({ colorScheme });
    await owner.page.goto('/admin/live');
    await expect(takeawayCard(owner.page, 2)).toBeVisible();
    found.push(...(await faults(owner.page, 'live orders', 'main')));
    await owner.page.goto(`/admin/billing/${open.session_id}`);
    await expect(owner.page.getByRole('textbox', { name: 'Packing charge (₹)' })).toBeVisible();
    found.push(...(await faults(owner.page, 'bill builder', 'main')));
    await owner.page.goto(`/admin/bills/${billId}`);
    await expect(owner.page.getByRole('button', { name: 'Handed over' })).toBeEnabled();
    found.push(...(await faults(owner.page, 'bill', 'main')));
  }

  // The token, large, with what comes next below it.
  await ravi.page.getByRole('button', { name: 'नया पार्सल' }).click();
  const picker = ravi.page.getByRole('dialog', { name: 'नया पार्सल ऑर्डर' });
  await picker.getByRole('button', { name: 'जोड़ें Paneer Tikka' }).click();
  found.push(...(await faults(ravi.page, 'new order', '[role=dialog]')));
  await picker.getByRole('button', { name: 'ऑर्डर भेजें' }).click();
  const placed = ravi.page.getByRole('dialog', { name: 'ऑर्डर भेजा गया' });
  await expect(placed.getByText('3', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(placed.getByRole('button', { name: 'हो गया' })).toBeInViewport({ ratio: 1 });
  found.push(...(await faults(ravi.page, 'token', '[role=dialog]')));
  expect(found).toEqual([]);

  await Promise.all([ravi.context.close(), owner.context.close()]);
});
