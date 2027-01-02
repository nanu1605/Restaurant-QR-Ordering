import { type Browser, devices, expect, type Page, type Route, test } from '@playwright/test';

import { adminClient, logInWithCode, TEST_PASSWORD } from './helpers';
import {
  createLiveRestaurant,
  expectLive,
  type LiveRestaurant,
  openLiveScreen,
  placeCustomerOrder,
} from './live-fixtures';
import { ownerClient } from './report-fixtures';
import { faults, openPhone } from './screen-faults';

// Kitchen tickets (docs/DECISIONS.md P11-24), from Settings to paper: a page beside the printer prints
// each station's ticket by itself, and where no printer is open the board and Live orders say so. The
// printers are stand-ins: a browser that prints without asking, and a Bluetooth port that keeps bytes.

const LIVE = { timeout: 15_000 };

/** Signs in on a browser of its own, with what it prints on given first. */
async function openBrowser(
  browser: Browser,
  r: LiveRestaurant,
  username: string,
  baseURL: string,
  {
    device = devices['Desktop Chrome'],
    prepare = async () => {},
  }: {
    device?: (typeof devices)[string];
    prepare?: (page: Page) => Promise<void>;
  } = {},
) {
  const context = await browser.newContext({ ...device, baseURL });
  const page = await context.newPage();
  await prepare(page);
  await page.goto('/login');
  await logInWithCode(page, r.slug, username, TEST_PASSWORD);
  await page.waitForURL(/\/(staff|admin)/);
  return { context, page };
}

/** Chrome on a Windows PC as the shortcut starts it: window.print() prints, and the text is kept. */
function silentPrinter() {
  const papers: string[] = [];
  const prepare = async (page: Page) => {
    await page.exposeBinding('e2ePaper', (_source, text: string) => void papers.push(text));
    await page.addInitScript(() => {
      window.print = () => {
        window.dispatchEvent(new Event('beforeprint'));
        const ticket = document.querySelector('[data-kitchen-ticket]')?.lastElementChild;
        const text = ticket?.textContent?.replace(/\s+/g, ' ').trim();
        (window as unknown as { e2ePaper: (text?: string) => void }).e2ePaper(text);
        window.dispatchEvent(new Event('afterprint'));
      };
    });
  };
  return { papers, prepare };
}

/** A Bluetooth printer, paired with the device but not chosen on the page yet. */
function bluetoothPrinter() {
  const bytes: number[] = [];
  const prepare = async (page: Page) => {
    await page.exposeBinding('e2eBytes', (_source, piece: number[]) => void bytes.push(...piece));
    await page.addInitScript(() => {
      let allowed = false;
      let isOpen = false;
      let out: WritableStream<Uint8Array> | null = null;
      let answers: ReadableStream | null = null;
      const port = {
        get writable() {
          const end = () => void (out = null);
          const write = (piece: Uint8Array) =>
            (window as unknown as { e2eBytes: (piece: number[]) => Promise<void> }).e2eBytes(
              Array.from(piece),
            );
          return isOpen ? (out ??= new WritableStream({ write, close: end, abort: end })) : null;
        },
        get readable() {
          return isOpen ? (answers ??= new ReadableStream()) : null;
        },
        open: async () => void (isOpen = true),
        close: async () => {
          isOpen = false;
          out = answers = null;
        },
      };
      Object.defineProperty(navigator, 'serial', {
        value: {
          getPorts: async () => (allowed ? [port] : []),
          requestPort: async () => {
            allowed = true;
            return port;
          },
        },
      });
    });
  };
  /** What came out as plain letters. */
  const text = () => String.fromCharCode(...bytes.filter((byte) => byte >= 0x20 && byte < 0x7f));
  return { text, prepare };
}

/** Kitchen tickets on, with a Main kitchen and a Tandoor for the starters. */
async function turnOn(r: LiveRestaurant) {
  const db = adminClient();
  const stations = await db
    .from('kitchen_stations')
    .insert([
      { restaurant_id: r.restaurantId, name: 'Main kitchen', sort_order: 1 },
      { restaurant_id: r.restaurantId, name: 'Tandoor', sort_order: 2 },
    ])
    .select('id, name')
    .throwOnError();
  await db
    .from('menu_categories')
    .update({ kitchen_station_id: stations.data!.find(({ name }) => name === 'Tandoor')!.id })
    .eq('restaurant_id', r.restaurantId)
    .eq('name', 'Starters')
    .throwOnError();
  await db
    .from('restaurants')
    .update({ kitchen_tickets_enabled: true })
    .eq('id', r.restaurantId)
    .throwOnError();
}

/** As if the restaurant's tickets had been waiting this long already. */
async function age(r: LiveRestaurant, minutes: number) {
  const then = new Date(Date.now() - minutes * 60_000).toISOString();
  await adminClient()
    .from('kitchen_tickets')
    .update({ queued_at: then, created_at: then })
    .eq('restaurant_id', r.restaurantId)
    .eq('status', 'waiting')
    .throwOnError();
}

const status = (page: Page) =>
  page.getByRole('region', { name: 'Kitchen printer' }).getByRole('status');

/** Sets a PC up for every station, tests the printer and starts. */
async function setUpPc(page: Page) {
  await page.goto('/staff/printer');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: /^Printer installed on this computer/ }).click();
  await page.getByRole('button', { name: 'Carry on in this window' }).click();
  await page.getByRole('button', { name: 'Print a test ticket' }).click();
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(status(page)).toContainText('Ready');
  await expectLive(page);
}

test('each station’s ticket prints by itself, and so does every change', async ({
  browser,
  baseURL,
}) => {
  test.slow();
  const r = await createLiveRestaurant({ approval: false });
  const { context, page } = await openLiveScreen(
    browser,
    r,
    'owner',
    '/admin/settings?tab=kitchen',
    baseURL!,
  );

  // The owner makes a second station, for the starters.
  const tab = page.getByRole('tabpanel', { name: 'Kitchen tickets' });
  await tab.getByRole('switch', { name: 'Print kitchen tickets' }).click();
  await expect(tab.getByRole('textbox', { name: 'Name of station 1' })).toHaveValue('Main kitchen');
  await tab.getByRole('button', { name: 'Add station' }).click();
  await expect(tab.getByRole('textbox', { name: 'Name of station 2' })).toBeFocused();
  await page.keyboard.type('Tandoor');
  await tab.getByRole('combobox', { name: 'Starters' }).selectOption('Tandoor');
  await tab.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  await expect(tab.getByRole('link', { name: 'Open Kitchen printer' })).toBeVisible();
  await expect(
    tab.getByRole('combobox', { name: 'Starters' }).locator('option:checked'),
  ).toHaveText('Tandoor');

  const pc = silentPrinter();
  const kitchen = await openBrowser(browser, r, 'kitchen', baseURL!, pc);
  await expect(kitchen.page.getByRole('link', { name: 'Printer' })).toBeVisible();
  await setUpPc(kitchen.page);
  expect(pc.papers.splice(0)).toEqual([expect.stringMatching(/^MAIN KITCHEN TEST TABLE 12 KOT 0/)]);

  // A guest orders from both stations.
  const placed = await placeCustomerOrder(r.tables['5']!.token, [
    { menu_item_id: r.item.paneer, quantity: 2 },
    { menu_item_id: r.item.butterChicken, variant_id: r.variant.half, quantity: 1 },
  ]);
  const printed = async (count: number) => {
    await expect.poll(() => pc.papers.length, LIVE).toBe(count);
    return pc.papers.splice(0);
  };
  const [main, tandoor] = await printed(2);
  expect(main).toMatch(/^MAIN KITCHEN TABLE 5 KOT 1 Round 1 .+ 1 x BUTTER CHICKEN \(Half\)$/);
  expect(tandoor).toMatch(/^TANDOOR TABLE 5 KOT 2 Round 1 .+ 2 x PANEER TIKKA$/);
  const last = kitchen.page.getByRole('region', { name: 'Last printed' });
  await expect(last.getByRole('listitem')).toHaveCount(2, LIVE);
  await expect(last.getByRole('listitem').first()).toContainText('Table 5 KOT 2');
  await expect(last.getByRole('listitem').first()).toContainText('2 × Paneer Tikka');

  // One tikka less, and then the guests change tables.
  const owner = await ownerClient(r);
  const { data: tikka } = await adminClient()
    .from('order_items')
    .select('id, session_id')
    .eq('order_id', placed.order_id)
    .eq('menu_item_id', r.item.paneer)
    .single()
    .throwOnError();
  await owner
    .rpc('staff_remove_item', { p_order_item_id: tikka!.id, p_quantity: 1, p_reason: 'Wrong item' })
    .throwOnError();
  const [cancelled] = await printed(1);
  expect(cancelled).toMatch(
    /^TANDOOR CANCELLED TABLE 5 For KOT 2 KOT 3 Round 1 .+ 1 x PANEER TIKKA$/,
  );
  await owner
    .rpc('staff_move_session', {
      p_session_id: tikka!.session_id,
      p_target_table_id: r.tables['3']!.id,
    })
    .throwOnError();
  const moved = await printed(2);
  expect(moved[0]).toMatch(/^MAIN KITCHEN TABLE CHANGED TABLE 5 to TABLE 3 For KOT 1 KOT 4/);
  expect(moved[1]).toMatch(/^TANDOOR TABLE CHANGED TABLE 5 to TABLE 3 For KOT 2 KOT 5/);

  // Print again: with the table of now, and what is still wanted.
  await last.getByRole('button', { name: 'Print again KOT 2' }).click();
  const [again] = await printed(1);
  expect(again).toMatch(/^TANDOOR REPRINT TABLE 3 KOT 2 .+ 1 x PANEER TIKKA$/);

  // Opened again, after a power cut say, it starts without a tap.
  await kitchen.page.reload();
  await expect(status(kitchen.page)).toContainText('Ready');
  await placeCustomerOrder(r.tables['4']!.token, [{ menu_item_id: r.item.chicken65, quantity: 3 }]);
  expect((await printed(1))[0]).toMatch(/^TANDOOR TABLE 4 KOT 6 .+ 3 x CHICKEN 65$/);

  // Stopped, nothing prints; the next Start takes what waits.
  await kitchen.page.getByRole('button', { name: 'Stop' }).click();
  await expect(status(kitchen.page)).toContainText('Stopped');
  await placeCustomerOrder(r.tables['4']!.token, [{ menu_item_id: r.item.chicken65, quantity: 1 }]);
  const waiting = kitchen.page.getByRole('region', { name: /^Waiting/ });
  await expect(waiting).toContainText('KOT 7', LIVE);
  expect(pc.papers).toEqual([]);
  await kitchen.page.getByRole('button', { name: 'Start' }).click();
  expect((await printed(1))[0]).toMatch(/^TANDOOR TABLE 4 KOT 7 Round 2/);
  await expect(waiting).toContainText('No tickets waiting', LIVE);

  await Promise.all([context.close(), kitchen.context.close()]);
});

test('with no printer open, the board and Live orders say so', async ({ browser, baseURL }) => {
  test.slow();
  const r = await createLiveRestaurant({ approval: false });
  await turnOn(r);
  await placeCustomerOrder(r.tables['5']!.token, [
    { menu_item_id: r.item.paneer, quantity: 2 },
    { menu_item_id: r.item.butterChicken, variant_id: r.variant.full, quantity: 1 },
  ]);
  const ravi = await openLiveScreen(browser, r, 'ravi', '/staff', baseURL!);
  const warning = (page: Page) => page.getByRole('region', { name: 'Tickets not printed' });
  // The first minute is the printer's.
  await expect(warning(ravi.page)).toHaveCount(0);

  await age(r, 2);
  await ravi.page.reload();
  await expect(warning(ravi.page)).toContainText('2 kitchen tickets haven’t printed');
  await expect(warning(ravi.page)).toContainText('Oldest: Table 5 · Main kitchen · 2 min');
  await warning(ravi.page).getByRole('button', { name: 'See tickets' }).click();
  const list = ravi.page.getByRole('dialog', { name: 'Tickets not printed' });
  await expect(list.getByRole('article', { name: 'Table 5, KOT 2' })).toContainText(
    '2 × Paneer Tikka',
  );
  // Told in person.
  await list.getByRole('button', { name: 'Kitchen knows KOT 1' }).click();
  await expect(list.getByRole('article')).toHaveCount(1);
  await ravi.page.keyboard.press('Escape');
  await expect(warning(ravi.page)).toContainText('1 kitchen ticket hasn’t printed');

  // At the counter, the other one prints on the printer that is there.
  const counter = silentPrinter();
  const owner = await openBrowser(browser, r, 'owner', baseURL!, counter);
  await owner.page.goto('/admin/live');
  await expect(warning(owner.page)).toContainText('Table 5 · Tandoor');
  await warning(owner.page).getByRole('button', { name: 'See tickets' }).click();
  await owner.page.getByRole('button', { name: 'Print here KOT 2' }).click();
  await expect(owner.page.getByText('KOT 2 printed here')).toBeVisible();
  expect(counter.papers).toEqual([expect.stringMatching(/^TANDOOR TABLE 5 KOT 2/)]);
  await expect(warning(owner.page)).toHaveCount(0);

  const { data } = await adminClient()
    .from('kitchen_tickets')
    .select('ticket_number, status')
    .eq('restaurant_id', r.restaurantId)
    .order('ticket_number')
    .throwOnError();
  expect(data).toEqual([
    { ticket_number: 1, status: 'skipped' },
    { ticket_number: 2, status: 'printed' },
  ]);
  await Promise.all([ravi.context.close(), owner.context.close()]);
});

test('tickets go to a Bluetooth printer from an Android phone', async ({ browser, baseURL }) => {
  const r = await createLiveRestaurant({ approval: false });
  await turnOn(r);
  const printer = bluetoothPrinter();
  const { context, page } = await openBrowser(browser, r, 'kitchen', baseURL!, {
    device: devices['Pixel 7'],
    prepare: printer.prepare,
  });
  await page.goto('/staff/printer');
  // Only the tandoor's. How it is connected isn't asked: this is all Android can do.
  await page.getByRole('checkbox', { name: 'Main kitchen' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('heading', { name: 'Choose the Bluetooth printer' })).toBeVisible();
  await page.getByRole('button', { name: 'Choose printer' }).click();
  await page.getByRole('radio', { name: '58 mm (narrow)' }).click();
  await page.getByRole('button', { name: 'Print a test ticket' }).click();
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  expect(printer.text()).toContain('TABLE 12');
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(status(page)).toContainText('Ready');
  await expect(page.getByText('58 mm paper · Bluetooth printer')).toBeVisible();

  await expectLive(page);
  await placeCustomerOrder(r.tables['5']!.token, [
    { menu_item_id: r.item.paneer, quantity: 2 },
    { menu_item_id: r.item.butterChicken, variant_id: r.variant.full, quantity: 1 },
  ]);
  await expect(page.getByRole('region', { name: 'Last printed' })).toContainText('KOT 2', LIVE);
  expect(printer.text()).toContain('PANEER TIKKA');
  expect(printer.text()).not.toContain('BUTTER CHICKEN');
  await context.close();
});

test('tickets that waited too long are a person’s to decide', async ({ browser, baseURL }) => {
  const r = await createLiveRestaurant({ approval: false });
  await turnOn(r);
  await placeCustomerOrder(r.tables['5']!.token, [{ menu_item_id: r.item.paneer, quantity: 2 }]);
  await placeCustomerOrder(r.tables['4']!.token, [{ menu_item_id: r.item.chicken65, quantity: 1 }]);
  await age(r, 20);
  const pc = silentPrinter();
  const { context, page } = await openBrowser(browser, r, 'kitchen', baseURL!, pc);
  await setUpPc(page);
  const older = page.getByRole('region', { name: /^Older tickets/ });
  await expect(older.getByRole('listitem')).toHaveCount(2);
  expect(pc.papers.splice(0)).toHaveLength(1);

  await older.getByRole('button', { name: 'Clear' }).click();
  await expect(older).toHaveCount(0);
  await expect(page.getByText('2 tickets cleared')).toBeVisible();
  await page.getByRole('button', { name: 'Print after all' }).click();
  await expect.poll(() => pc.papers, LIVE).toHaveLength(2);
  expect(pc.papers.join()).toMatch(/TABLE 5 .+TABLE 4 /);
  await context.close();
});

test('a printer page from an older build refreshes by itself and prints on', async ({
  browser,
  baseURL,
}) => {
  const r = await createLiveRestaurant({ approval: false });
  await turnOn(r);
  const pc = silentPrinter();
  const { context, page } = await openBrowser(browser, r, 'kitchen', baseURL!, {
    prepare: async (one) => {
      await one.clock.install();
      await pc.prepare(one);
    },
  });
  await setUpPc(page);
  await page.evaluate(() => Object.assign(window, { e2eSamePage: true }));

  // The server answers the page's next action as a newer build would (docs/DECISIONS.md VPS-7).
  let met = false;
  await page.route('**/*', (route: Route) => {
    if (met || !route.request().headers()['next-action']) return route.fallback();
    met = true;
    return route.fulfill({
      status: 409,
      contentType: 'text/plain',
      headers: { 'x-nextjs-action-not-found': '1' },
      body: 'Server Action unavailable.',
    });
  });
  // Nobody taps anything for a quarter of an hour.
  await page.clock.fastForward('15:30');
  await expect.poll(() => met, LIVE).toBe(true);
  await page.waitForFunction(() => !('e2eSamePage' in window));
  await expect(status(page)).toContainText('Ready');
  pc.papers.length = 0;
  await placeCustomerOrder(r.tables['5']!.token, [{ menu_item_id: r.item.paneer, quantity: 2 }]);
  await expect.poll(() => pc.papers, LIVE).toEqual([expect.stringMatching(/^TANDOOR TABLE 5/)]);
  await context.close();
});

test('the printer page, the warning and the settings fit a phone and read in both themes', async ({
  browser,
  baseURL,
}) => {
  test.slow();
  const r = await createLiveRestaurant({ approval: false });
  await turnOn(r);
  await adminClient()
    .from('restaurant_members')
    .update({ ui_lang: 'hi' })
    .eq('id', r.logins.kitchen.memberId)
    .throwOnError();
  await placeCustomerOrder(r.tables['5']!.token, [
    { menu_item_id: r.item.paneer, quantity: 2 },
    { menu_item_id: r.item.chicken65, quantity: 1 },
    { menu_item_id: r.item.butterChicken, variant_id: r.variant.full, quantity: 1 },
  ]);
  await age(r, 20);

  const found: string[] = [];
  const pc = silentPrinter();
  for (const colorScheme of ['light', 'dark'] as const) {
    // In Hindi, which runs longer than English.
    const { context, page } = await openPhone(browser, r.slug, 'kitchen', baseURL!);
    await pc.prepare(page);
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.goto('/staff');
    await page.getByRole('button', { name: 'टिकट देखें' }).click();
    await expect(page.getByRole('dialog', { name: 'जो टिकट प्रिंट नहीं हुए' })).toBeVisible();
    found.push(...(await faults(page, 'unprinted tickets', '[role=dialog]')));
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
    found.push(...(await faults(page, 'board', 'main')));

    await page.goto('/staff/printer');
    for (const button of ['आगे', /^इस कंप्यूटर में लगा प्रिंटर/, 'इसी विंडो में आगे बढ़ें']) {
      await expect(page.getByRole('button', { name: button })).toBeVisible();
      if (button === 'इसी विंडो में आगे बढ़ें') await page.locator('summary').click();
      found.push(...(await faults(page, 'set-up', 'main')));
      await page.getByRole('button', { name: button }).click();
    }
    await page.getByRole('button', { name: 'टेस्ट टिकट प्रिंट करें' }).click();
    found.push(...(await faults(page, 'test ticket', 'main')));
    await page.getByRole('button', { name: 'नहीं', exact: true }).click();
    found.push(...(await faults(page, 'help', 'main')));
    await page.getByRole('button', { name: 'एक और टेस्ट टिकट प्रिंट करें' }).click();
    await page.getByRole('button', { name: 'हाँ', exact: true }).click();
    await page.getByRole('button', { name: 'शुरू करें' }).click();
    await expect(page.getByText('पुराने टिकट')).toBeVisible();
    found.push(...(await faults(page, 'printer', 'main')));
    await context.close();

    // The settings in English. Their fields are as high as the other tabs', not 44 px.
    const owner = await openPhone(browser, r.slug, 'owner', baseURL!);
    await owner.page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await owner.page.goto('/admin/settings?tab=kitchen');
    // The last of five tabs, scrolled into sight.
    await expect(owner.page.getByRole('tab', { name: 'Kitchen tickets' })).toBeInViewport({
      ratio: 1,
    });
    await expect(owner.page.getByRole('combobox', { name: 'Starters' })).toBeVisible();
    const settings = await faults(owner.page, 'settings', 'main');
    found.push(...settings.filter((fault) => !/ is \d+x\d+$/.test(fault)));
    await owner.context.close();
  }
  expect(found).toEqual([]);
});

test('kitchen tickets are locked on the Starter plan, and off until someone turns them on', async ({
  browser,
  baseURL,
}) => {
  const starter = await createLiveRestaurant({ plan: 'starter' });
  const owner = await openBrowser(browser, starter, 'owner', baseURL!);
  await owner.page.goto('/admin/settings?tab=kitchen');
  await expect(owner.page.getByRole('switch', { name: /Print kitchen tickets/ })).toBeDisabled();
  await expect(owner.page.getByText('Available on Growth')).toBeVisible();
  await owner.page.goto('/staff/printer');
  await expect(owner.page.getByText('Kitchen tickets aren’t in your plan')).toBeVisible();
  await owner.context.close();

  const r = await createLiveRestaurant();
  const manager = await openBrowser(browser, r, 'owner', baseURL!);
  await manager.page.goto('/staff/printer');
  await expect(manager.page.getByText('Kitchen tickets are off')).toBeVisible();
  await expect(manager.page.getByRole('link', { name: 'Printer' })).toHaveCount(0);
  await manager.page.getByRole('link', { name: 'Open settings' }).click();
  await expect(manager.page).toHaveURL(/\/admin\/settings\?tab=kitchen$/);
  await expect(manager.page.getByRole('tab', { name: 'Kitchen tickets' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await manager.context.close();
});
