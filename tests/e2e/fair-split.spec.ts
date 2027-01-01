import { type Browser, expect, type Page, test } from '@playwright/test';

import { addDish, placeOrderFromMenu } from './customer-fixtures';
import { adminClient } from './helpers';
import {
  createLiveRestaurant,
  type LiveRestaurant,
  openCustomerPhone,
  openLiveScreen,
  placeCustomerOrder,
} from './live-fixtures';
import { ownerClient } from './report-fixtures';
import { faults, openPhone } from './screen-faults';

// Fair split (docs/DECISIONS.md P11-23): two phones and a manager through one bill paid in shares,
// each screen following the others by itself; then a guest who splits alone, one who leaves, and
// what the void box says about money already in.

const LIVE = { timeout: 5_000 };
/** Guests' pages ask every 10 s. */
const POLLED = { timeout: 15_000 };

/** 5% GST, and a UPI QR on bills. */
async function createSplitRestaurant(options: Parameters<typeof createLiveRestaurant>[0] = {}) {
  const r = await createLiveRestaurant({ approval: false, ...options });
  await adminClient()
    .from('restaurants')
    .update({
      gst_mode: 'regular',
      gstin: '23AAACD1234E1Z5',
      gst_rate_bps: 500,
      prices_include_tax: false,
      show_upi_qr_on_bill: true,
      upi_vpa: 'e2e.cafe@okicici',
      upi_payee_name: 'E2E Cafe',
    })
    .eq('id', r.restaurantId)
    .throwOnError();
  return r;
}

/** Bills table 5 as its owner would, with Ravi as its waiter. */
async function billTable5(r: LiveRestaurant) {
  const owner = await ownerClient(r);
  const { data: session } = await adminClient()
    .from('table_sessions')
    .select('id')
    .eq('dining_table_id', r.tables['5']!.id)
    .eq('status', 'open')
    .single()
    .throwOnError();
  await owner
    .rpc('admin_assign_waiter', {
      p_session_id: session!.id,
      p_waiter_id: r.waiters.ravi,
      p_force: true,
    })
    .throwOnError();
  const { data } = await owner
    .rpc('admin_generate_bill', {
      p_session_id: session!.id,
      p_discount_type: 'none',
      p_discount_value: 0,
      p_discount_reason: '',
      p_apply_service_charge: false,
    })
    .throwOnError();
  const { data: bill } = await adminClient()
    .from('bills')
    .select('id, invoice_number, share_code')
    .eq('id', (data as { bill_id: string }).bill_id)
    .single()
    .throwOnError();
  return bill!;
}

/** A phone at table 5 that ordered these dishes and waits on the orders page. */
async function phoneThatOrdered(
  browser: Browser,
  baseURL: string,
  r: LiveRestaurant,
  dishes: string[],
) {
  const phone = await openCustomerPhone(browser, r.tables['5']!.url, baseURL);
  await phone.context.grantPermissions(['clipboard-read', 'clipboard-write']);
  for (const dish of dishes) await addDish(phone.page, dish);
  await placeOrderFromMenu(phone.page);
  return phone;
}

const shareRow = (page: Page, number: number) =>
  page.getByRole('listitem', { name: `Share ${number}`, exact: true });
const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test('two phones and a manager settle one bill in shares', async ({ browser, baseURL }) => {
  test.slow();
  const r = await createSplitRestaurant();
  // Asha orders ₹600, Vikram ₹280; Vikram's phone is in Hindi.
  const asha = await phoneThatOrdered(browser, baseURL!, r, ['Paneer Tikka', 'Chicken 65']);
  const vikram = await phoneThatOrdered(browser, baseURL!, r, ['Paneer Tikka']);
  await vikram.page.getByRole('button', { name: 'हिन्दी' }).click();
  await expect(vikram.page.getByRole('heading', { name: 'आपकी टेबल के ऑर्डर' })).toBeVisible();
  const counter = await openLiveScreen(browser, r, 'owner', '/admin/billing', baseURL!);

  // Billed: the phones find their shares by themselves, and the bill waits on the Billing page.
  const bill = await billTable5(r);
  const ashas = asha.page.getByRole('region', { name: 'Your share' });
  const vikrams = vikram.page.getByRole('region', { name: 'आपका हिस्सा' });
  await expect(ashas).toContainText('Share 1₹630', POLLED);
  await expect(ashas).toContainText('Tax, discount and charges₹30');
  await expect(vikrams).toContainText('हिस्सा 2₹294', POLLED);
  await expect(vikrams).toContainText('टैक्स, डिस्काउंट और शुल्क₹14');
  // Above the paper bill.
  await expect(
    asha.page.locator('section', { has: asha.page.getByRole('article') }).last(),
  ).toBeVisible();
  const cardTop = (await ashas.boundingBox())!.y;
  expect(cardTop).toBeLessThan((await asha.page.getByRole('article').boundingBox())!.y);
  const waiting = counter.page.getByRole('region', { name: 'Waiting for payment' });
  const waitingBill = waiting.getByRole('listitem');
  await expect(waitingBill).toContainText('Table 5', LIVE);
  await expect(waitingBill).toContainText('₹924.00 due');
  await expect(waitingBill).toContainText('0 of 2 shares received');
  await waiting.getByRole('link', { name: `Open bill ${bill.invoice_number}` }).click();
  const shares = counter.page.getByRole('region', { name: 'Shares' });
  await expect(shares).toContainText('₹924 of ₹924 due');
  await expect(shareRow(counter.page, 1)).toContainText('Chicken 65, Paneer Tikka');
  await expect(shareRow(counter.page, 1)).toContainText('₹630Not paid');

  // Asha shares a dish: her button stays under her finger, and the counter sees it at once.
  await ashas.getByRole('button', { name: 'Share? Chicken 65, with everyone' }).focus();
  await asha.page.keyboard.press('Enter');
  const takeBack = ashas.getByRole('button', { name: 'Take back Chicken 65' });
  await expect(takeBack).toBeFocused();
  await expect(ashas).toContainText('Share 1₹462');
  await expect(ashas).toContainText('Part of shared dishesChicken 65₹160');
  await expect(shareRow(counter.page, 2)).toContainText('₹462', LIVE);
  await expect(shares).toContainText('Shared by all: Chicken 65');

  // Vikram, in Hindi, tries equal parts, then goes back: the shared dish is still shared.
  await vikrams.getByRole('button', { name: 'बराबर-बराबर' }).click();
  await expect(vikrams).toContainText('2 लोग');
  await vikrams.getByRole('button', { name: 'एक व्यक्ति और' }).click();
  await expect(vikrams).toContainText('हिस्सा 2₹308');
  await expect(shares).toContainText('3 people', LIVE);
  await vikrams.getByRole('button', { name: 'डिश के हिसाब से' }).click();
  await expect(vikrams).toContainText('हिस्सा 2₹462');

  // He pays by copying, and tells the staff. That is only a note, and it closes the split.
  await vikrams.getByRole('button', { name: 'कॉपी करें UPI ID' }).click();
  await expect(vikrams.getByRole('button', { name: 'कॉपी हो गया UPI ID' })).toBeVisible();
  expect(await copied(vikram.page)).toBe('e2e.cafe@okicici');
  await vikrams.getByRole('button', { name: 'कॉपी करें रकम' }).click();
  await expect.poll(() => copied(vikram.page)).toBe('462');
  await expect(vikrams.getByRole('img')).toHaveCount(0);
  await expect(vikrams.getByRole('link')).toHaveCount(0);
  // Asha takes her dish back while he is in his UPI app: his phone won't say he paid the new amount,
  // not even when it had to load the page again.
  const iPaid = vikrams.getByRole('button', { name: /^मैंने/ });
  await expect(iPaid).toHaveText('मैंने ₹462 का भुगतान कर दिया');
  await takeBack.click();
  await expect(vikrams).toContainText('कॉपी करते समय आपका हिस्सा ₹462 था, अब ₹294 है।', POLLED);
  await expect(iPaid).toHaveCount(0);
  await vikram.page.reload();
  await expect(vikrams).toContainText('कॉपी करते समय आपका हिस्सा ₹462 था, अब ₹294 है।');
  await expect(iPaid).toHaveCount(0);
  await ashas.getByRole('button', { name: 'Share? Chicken 65, with everyone' }).click();
  await expect(iPaid).toHaveText('मैंने ₹462 का भुगतान कर दिया', POLLED);
  await iPaid.click();
  await expect(vikrams).toContainText('आपने बताया है कि भुगतान हो गया।');
  await expect(shareRow(counter.page, 2)).toContainText(/₹462Says paid \d/, LIVE);
  await expect(counter.page.getByText('Unpaid', { exact: true })).toBeVisible();
  await expect(ashas).toContainText('The split can’t be changed here any more.', POLLED);
  await expect(ashas.getByRole('button', { name: 'Equally' })).toHaveCount(0);

  // The counter checks its UPI app, then receives the share from its code.
  await shareRow(counter.page, 2).getByRole('button', { name: 'QR for Share 2' }).click();
  const code = counter.page.getByRole('dialog', { name: 'Share 2' });
  await expect(code).toContainText('Scan to pay ₹462 to E2E Cafe');
  await expect(code.getByRole('img', { name: 'UPI QR code for Share 2' })).toBeVisible();
  await code.getByRole('button', { name: 'Received' }).click();
  const receive = counter.page.getByRole('dialog', { name: 'Share 2 received' });
  await expect(receive.getByRole('button', { name: 'UPI' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await receive.getByRole('textbox', { name: 'Reference (optional)' }).fill('UTR-E2E');
  await receive.getByRole('button', { name: 'Received' }).click();
  await expect(receive).toBeHidden();
  await expect(shareRow(counter.page, 2)).toContainText('₹462Received · UPI');
  await expect(shareRow(counter.page, 2)).toBeFocused();
  await expect(shares).toContainText('₹462 of ₹924 due');
  await expect(counter.page.getByText('Part paid', { exact: true })).toBeVisible();
  const payments = counter.page.getByRole('region', { name: 'Payments' });
  await expect(payments).toContainText('UPI · Share 2 · UTR-E2E');
  await expect(vikrams).toContainText('स्टाफ़ को आपका हिस्सा मिल गया।', POLLED);

  // On paper, each share still to pay has a code of its own; the ordinary print asks for the rest.
  await counter.context.addInitScript(() => {
    window.print = () => undefined;
  });
  const opened = counter.context.waitForEvent('page');
  await shares.getByRole('button', { name: 'Print shares' }).click();
  const paper = await opened;
  const sheet = paper.getByRole('article');
  await expect(sheet.getByRole('listitem')).toHaveCount(2);
  await expect(sheet.getByRole('listitem').first()).toContainText('Scan to pay ₹462 to E2E Cafe');
  await expect(sheet.getByRole('listitem').last()).toContainText('Received');
  await expect(sheet.locator('figure')).toHaveCount(1);
  await expect(paper.getByRole('link', { name: /copy$/ })).toHaveCount(0);
  await paper.goto(`/admin/bills/${bill.id}/print`);
  await expect(sheet).toContainText('Scan to pay the remaining ₹462 to E2E Cafe');
  await expect(sheet.getByRole('listitem')).toHaveCount(0);
  await paper.close();

  // Someone with only the bill's link sees who still has to pay, and where.
  const friend = await openCustomerPhone(browser, `/t/${bill.share_code}/bill`, baseURL!);
  const listed = friend.page.getByRole('region', { name: 'How the bill is split' });
  await expect(listed.getByRole('listitem').first()).toContainText('Share 1Not paid yet₹462');
  await expect(listed.getByRole('listitem').last()).toContainText('Share 2Paid₹462');
  await expect(listed).toContainText('e2e.cafe@okicici');
  await expect(listed.getByRole('button')).toHaveCount(1);
  const html = await friend.page.content();
  for (const staffOnly of [bill.id, 'UTR-E2E', 'E2E Cafe']) expect(html).not.toContain(staffOnly);

  // The UPI payment had failed after all: undone, then taken in cash.
  await shareRow(counter.page, 2)
    .getByRole('button', { name: 'Undo the payment of Share 2' })
    .click();
  await counter.page.getByRole('alertdialog').getByRole('button', { name: 'Undo payment' }).click();
  await expect(shareRow(counter.page, 2)).toContainText(/₹462Says paid/);
  await expect(payments).toContainText(/undone/);
  await shareRow(counter.page, 2).getByRole('button', { name: 'Received for Share 2' }).click();
  await receive.getByRole('button', { name: 'Cash' }).click();
  await receive.getByRole('textbox', { name: 'Cash received (₹)' }).fill('500');
  await expect(receive).toContainText('Change to return: ₹38.00');
  await receive.getByRole('button', { name: 'Received' }).click();
  await expect(shareRow(counter.page, 2)).toContainText('₹462Received · Cash');

  // Part paid in Total orders, then the whole rest in one payment.
  await counter.page.goto('/admin/total-orders?payment=unpaid');
  const row = counter.page.getByRole('row', { name: new RegExp(bill.invoice_number) });
  await expect(row).toContainText('Part paidCash₹462.00 due');
  await row.getByRole('link').click();
  await counter.page.getByRole('button', { name: 'Record payment' }).click();
  const rest = counter.page.getByRole('dialog', { name: 'Record payment' });
  await expect(rest).toContainText('₹462.00 due of ₹924.00');
  await expect(rest.getByRole('textbox', { name: 'Amount (₹)' })).toHaveValue('462.00');
  await rest.getByRole('button', { name: 'Card' }).click();
  await rest.getByRole('button', { name: 'Record payment' }).click();
  await expect(rest).toBeHidden();
  await expect(counter.page.getByText('Paid', { exact: true })).toBeVisible();
  await expect(shareRow(counter.page, 1)).toContainText('Paid with the rest');
  await expect(shares.getByRole('button')).toHaveCount(0);

  await expect(ashas).toContainText('The whole bill is paid. Thank you!', POLLED);
  await expect(vikrams).toContainText('पूरे बिल का भुगतान हो गया है।', POLLED);
  await friend.page.reload();
  await expect(friend.page.getByRole('article')).toBeVisible();
  await expect(listed).toHaveCount(0);
  await counter.page.goto('/admin/total-orders');
  await expect(row).toContainText('PaidCash, Card');
  await expect(row).not.toContainText('UPI');
  await counter.page.goto('/admin/billing');
  await expect(counter.page.getByRole('heading', { name: 'Billing' })).toBeVisible();
  await expect(waiting).toHaveCount(0);

  for (const screen of [asha, vikram, counter, friend]) await screen.context.close();
});

test('a guest splits a bill alone, staff change it, and a void says what was received', async ({
  browser,
  baseURL,
}) => {
  test.slow();
  const r = await createSplitRestaurant();
  // ₹600 from one phone: ₹630 with GST.
  const guest = await phoneThatOrdered(browser, baseURL!, r, ['Paneer Tikka', 'Chicken 65']);
  const bill = await billTable5(r);
  const counter = await openLiveScreen(browser, r, 'owner', `/admin/bills/${bill.id}`, baseURL!);
  await expect(counter.page.getByRole('region', { name: 'Split the bill' })).toBeVisible();

  // No card on its own, only a quiet button; what this guest starts, they can stop.
  const start = guest.page.getByRole('button', { name: 'Split the bill' });
  await expect(start).toBeVisible(POLLED);
  const mine = guest.page.getByRole('region', { name: 'Your share' });
  await expect(mine).toHaveCount(0);
  await start.click();
  await expect(mine.getByRole('heading')).toBeFocused();
  await expect(mine).toContainText('Share 1₹315');
  await expect(mine.getByRole('button', { name: 'By dishes' })).toHaveCount(0);
  await expect(shareRow(counter.page, 2)).toContainText('Equal part₹315Not paid', LIVE);
  await mine.getByRole('button', { name: 'Don’t split' }).click();
  await expect(start).toBeFocused();
  await expect(counter.page.getByRole('region', { name: 'Split the bill' })).toBeVisible(LIVE);
  await start.click();
  await mine.getByRole('button', { name: 'One person more' }).click();
  await expect(mine).toContainText('3 people');
  await expect(mine).toContainText('Share 1₹210');

  // Staff go by dishes, which one phone can't: a dish to a new share, and then that guest leaves.
  const shares = counter.page.getByRole('region', { name: 'Shares' });
  await expect(shares).toContainText('3 people', LIVE);
  await shares.getByRole('button', { name: 'By dishes' }).click();
  await expect(shareRow(counter.page, 1)).toContainText('₹630');
  await expect(shareRow(counter.page, 2)).toContainText('₹0Nothing to pay');
  await shares.getByRole('button', { name: 'Move dishes' }).click();
  const box = counter.page.getByRole('dialog', { name: 'Move dishes' });
  await box.getByRole('combobox', { name: /^Chicken 65/ }).selectOption('New share (Share 3)');
  await box.getByRole('button', { name: 'Save' }).click();
  await expect(box).toBeHidden();
  await expect(shareRow(counter.page, 3)).toContainText('Chicken 65₹336Not paid');
  await expect(mine).toContainText('Share 1₹294', POLLED);
  await shareRow(counter.page, 3).getByRole('button', { name: 'More for Share 3' }).click();
  await counter.page.getByRole('menuitem', { name: 'Move to the others' }).click();
  await counter.page
    .getByRole('alertdialog', { name: 'Move Share 3 to the others?' })
    .getByRole('button', { name: 'Move to the others' })
    .click();
  await expect(shareRow(counter.page, 3)).toHaveCount(0);
  await expect(shareRow(counter.page, 1)).toContainText('₹462');
  await expect(shareRow(counter.page, 2)).toContainText('Only what is shared₹168');

  // One share in, the rest divided again, and a mistake on the bill: the void box says what to do.
  await shareRow(counter.page, 1).getByRole('button', { name: 'Received for Share 1' }).click();
  await counter.page
    .getByRole('dialog', { name: 'Share 1 received' })
    .getByRole('button', { name: 'Received' })
    .click();
  await expect(shareRow(counter.page, 1)).toContainText('₹462Received · UPI');
  await shares.getByRole('button', { name: 'Divide the rest equally' }).click();
  await expect(shares).toContainText('The rest between');
  await expect(shareRow(counter.page, 3)).toContainText('₹84Not paid');
  await expect(shareRow(counter.page, 1)).toContainText('₹462Received · UPI');
  await counter.page.getByRole('button', { name: 'Void bill' }).click();
  const voidBox = counter.page.getByRole('dialog', { name: /^Void INV/ });
  await expect(voidBox).toContainText(
    '₹462 was received on this bill. Give it back, or record it again on the new bill.',
  );
  await voidBox.getByRole('radio', { name: 'Wrong dishes' }).click();
  await voidBox.getByRole('button', { name: 'Void bill' }).click();
  await expect(voidBox).toBeHidden();
  await expect(counter.page.getByText('Void', { exact: true })).toBeVisible();
  await expect(shares).toHaveCount(0);
  await expect(counter.page.getByRole('region', { name: 'Payments' })).toContainText(
    'UPI · Share 1',
  );
  await expect(mine).toHaveCount(0, POLLED);

  await Promise.all([guest.context.close(), counter.context.close()]);
});

test('Starter has no shares anywhere', async ({ browser, baseURL }) => {
  const r = await createSplitRestaurant({ plan: 'starter' });
  const guest = await phoneThatOrdered(browser, baseURL!, r, ['Paneer Tikka']);
  await placeCustomerOrder(r.tables['5']!.token, [{ menu_item_id: r.item.chicken65, quantity: 1 }]);
  const bill = await billTable5(r);
  await guest.page.reload();
  await expect(guest.page.getByRole('region', { name: 'Your bill' })).toBeVisible();
  await expect(guest.page.getByRole('region', { name: 'Your share' })).toHaveCount(0);
  await expect(guest.page.getByRole('button', { name: 'Split the bill' })).toHaveCount(0);
  const counter = await openLiveScreen(browser, r, 'owner', '/admin/billing', baseURL!);
  // The list of bills to be paid is for every plan.
  const waiting = counter.page.getByRole('region', { name: 'Waiting for payment' });
  await expect(waiting.getByRole('listitem')).toContainText('₹630.00 due');
  await expect(waiting).not.toContainText('share');
  await waiting.getByRole('link', { name: `Open bill ${bill.invoice_number}` }).click();
  await expect(counter.page.getByRole('region', { name: 'Payments' })).toBeVisible();
  await expect(counter.page.getByRole('region', { name: /^(Shares|Split the bill)$/ })).toHaveCount(
    0,
  );
  await Promise.all([guest.context.close(), counter.context.close()]);
});

test('split screens fit a phone and read in both themes', async ({ browser, baseURL }) => {
  test.slow();
  const r = await createSplitRestaurant();
  const guest = await phoneThatOrdered(browser, baseURL!, r, ['Paneer Tikka', 'Chicken 65']);
  const other = await phoneThatOrdered(browser, baseURL!, r, ['Chicken 65']);
  const bill = await billTable5(r);
  const found: string[] = [];
  const owner = await openPhone(browser, r.slug, 'owner', baseURL!);
  await guest.page.setViewportSize({ width: 360, height: 740 });
  await guest.page.emulateMedia({ reducedMotion: 'reduce' });
  await guest.page.reload();
  const friend = await openCustomerPhone(browser, `/t/${bill.share_code}/bill`, baseURL!);
  await friend.page.setViewportSize({ width: 360, height: 740 });
  await friend.page.emulateMedia({ reducedMotion: 'reduce' });

  for (const colorScheme of ['light', 'dark'] as const) {
    for (const [language, title] of [
      ['English', 'Your share'],
      ['हिन्दी', 'आपका हिस्सा'],
    ] as const) {
      await guest.page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      const change = guest.page.getByRole('button', { name: language });
      if (await change.count()) await change.click();
      await expect(guest.page.getByRole('region', { name: title })).toBeVisible();
      found.push(...(await faults(guest.page, `${language} card`, 'main')));
    }
    await friend.page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await friend.page.reload();
    await expect(friend.page.getByRole('region', { name: 'How the bill is split' })).toBeVisible();
    found.push(...(await faults(friend.page, 'link', 'main')));

    await owner.page.emulateMedia({ colorScheme });
    await owner.page.goto(`/admin/bills/${bill.id}`);
    await expect(owner.page.getByRole('region', { name: 'Shares' })).toBeVisible();
    found.push(...(await faults(owner.page, 'bill', 'main')));
    await owner.page.getByRole('button', { name: 'Move dishes' }).click();
    found.push(...(await faults(owner.page, 'move dishes', '[role=dialog]')));
    await owner.page.keyboard.press('Escape');
    await owner.page.getByRole('button', { name: 'QR for Share 1' }).click();
    found.push(...(await faults(owner.page, 'code', '[role=dialog]')));
    await owner.page.getByRole('dialog').getByRole('button', { name: 'Received' }).click();
    await owner.page.getByRole('dialog').getByRole('button', { name: 'Cash' }).click();
    found.push(...(await faults(owner.page, 'receive', '[role=dialog]')));
    await owner.page.keyboard.press('Escape');
  }

  // With a share in and another said to be paid, the amber badge and the note are on the page too.
  await shareRow(owner.page, 1).getByRole('button', { name: 'Received for Share 1' }).click();
  await owner.page.getByRole('dialog').getByRole('button', { name: 'Received' }).click();
  await expect(owner.page.getByText('Part paid', { exact: true })).toBeVisible();
  await other.page.reload();
  await other.page.getByRole('button', { name: 'I’ve paid' }).click();
  await expect(other.page.getByText('You said you’ve paid.')).toBeVisible();
  for (const colorScheme of ['light', 'dark'] as const) {
    await owner.page.emulateMedia({ colorScheme });
    await owner.page.goto(`/admin/bills/${bill.id}`);
    await expect(shareRow(owner.page, 2)).toContainText('Says paid');
    found.push(...(await faults(owner.page, 'part paid', 'main')));
    await owner.page.goto('/admin/billing');
    await expect(owner.page.getByText('Share 2 says paid')).toBeVisible();
    found.push(...(await faults(owner.page, 'billing', 'main')));
    await other.page.emulateMedia({ colorScheme });
    found.push(...(await faults(other.page, 'said paid', 'main')));
  }
  expect(found).toEqual([]);

  for (const screen of [guest, other, friend, owner]) await screen.context.close();
});
