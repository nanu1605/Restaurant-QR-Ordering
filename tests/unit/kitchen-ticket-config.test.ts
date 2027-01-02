// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// How a device prints kitchen tickets, in its localStorage (docs/DECISIONS.md P11-24). Loaded afresh
// for each test, as a page is.

const KEY = 'tableorder:kitchen-printer';
const SETUP = { method: 'serial', paper: '58mm', stationIds: ['s1', 's2'], running: true } as const;
const setup = { ...SETUP, stationIds: [...SETUP.stationIds] };

const load = async () => {
  vi.resetModules();
  return import('@/features/kitchen-tickets/printer-config');
};
type Module = Awaited<ReturnType<typeof load>>;
let page: Module;

beforeEach(async () => {
  window.localStorage.clear();
  page = await load();
});

describe('the device’s set-up', () => {
  it('is none until it is saved, and then survives a reload', async () => {
    expect(page.readPrinterConfig()).toBeNull();
    const config = page.savePrinterSetup(setup);
    expect(config).toEqual({ ...setup, deviceId: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) });
    expect(page.readPrinterConfig()).toBe(config);
    expect((await load()).readPrinterConfig()).toEqual(config);
  });

  it('keeps the device’s name when something else is chosen', () => {
    const { deviceId } = page.savePrinterSetup(setup);
    const changed = { method: 'system', paper: '80mm', stationIds: null, running: false } as const;
    expect(page.savePrinterSetup(changed)).toEqual({ ...changed, deviceId });
  });

  it('gives every device a name of its own', () => {
    const names = Array.from({ length: 50 }, page.newDeviceId);
    expect(new Set(names).size).toBe(50);
    for (const name of names) expect(name).toMatch(/^[0-9a-f]{32}$/);
  });

  it.each([
    ['no JSON', '{not json'],
    ['nothing in it', 'null'],
    ['another version', (value: object) => ({ ...value, v: 2 })],
    ['an unknown way to print', (value: object) => ({ ...value, method: 'usb' })],
    ['an unknown paper', (value: object) => ({ ...value, paper: 'a4' })],
    ['a name the database refuses', (value: object) => ({ ...value, deviceId: 'a b' })],
    ['no station at all', (value: object) => ({ ...value, stationIds: [] })],
    ['a damaged ticket in hand', (value: object) => ({ ...value, held: { ticketId: 't1' } })],
  ])('counts a damaged value as none: %s', async (_, damage) => {
    page.savePrinterSetup(setup);
    const stored = JSON.parse(window.localStorage.getItem(KEY)!) as object;
    window.localStorage.setItem(
      KEY,
      typeof damage === 'string' ? damage : JSON.stringify(damage(stored)),
    );
    expect(page.readPrinterConfig()).toBeNull();
    expect(page.heldTicket.get()).toBeNull();
    // Set up again it works as on a new device.
    expect(page.savePrinterSetup(setup)).toMatchObject(setup);
    expect((await load()).readPrinterConfig()).toMatchObject(setup);
  });

  it('tells of a change here and in another tab', () => {
    const changed = vi.fn();
    const stop = page.subscribePrinterConfig(changed);
    page.savePrinterSetup(setup);
    expect(changed).toHaveBeenCalledTimes(1);

    const other = { ...JSON.parse(window.localStorage.getItem(KEY)!), running: false };
    window.localStorage.setItem(KEY, JSON.stringify(other));
    window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
    expect(changed).toHaveBeenCalledTimes(2);
    expect(page.readPrinterConfig()).toMatchObject({ running: false });

    window.dispatchEvent(new StorageEvent('storage', { key: 'tableorder:sound' }));
    expect(changed).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(changed).toHaveBeenCalledTimes(3);

    stop();
    page.savePrinterSetup(setup);
    expect(changed).toHaveBeenCalledTimes(3);
  });
});

describe('the ticket in hand', () => {
  it('survives a reload, and a change of the set-up', async () => {
    page.savePrinterSetup(setup);
    expect(page.heldTicket.get()).toBeNull();
    page.heldTicket.set({ ticketId: 't1', result: 'unsure' });
    page = await load();
    expect(page.heldTicket.get()).toEqual({ ticketId: 't1', result: 'unsure' });
    page.savePrinterSetup({ ...setup, running: false });
    expect(page.heldTicket.get()).toEqual({ ticketId: 't1', result: 'unsure' });
    page.heldTicket.set(null);
    expect((await load()).heldTicket.get()).toBeNull();
  });

  it('doesn’t count as a change, so a screen that follows the set-up stays as it is', () => {
    const config = page.savePrinterSetup(setup);
    const changed = vi.fn();
    page.subscribePrinterConfig(changed);
    page.heldTicket.set({ ticketId: 't1', result: 'not_sent' });
    expect(changed).not.toHaveBeenCalled();
    expect(page.readPrinterConfig()).toBe(config);

    // Another tab's ticket neither.
    const other = { ...JSON.parse(window.localStorage.getItem(KEY)!), held: null };
    window.localStorage.setItem(KEY, JSON.stringify(other));
    expect(page.heldTicket.get()).toBeNull();
    expect(page.readPrinterConfig()).toBe(config);
  });

  it('is nowhere to keep without a set-up', () => {
    page.heldTicket.set({ ticketId: 't1', result: 'unsure' });
    expect(window.localStorage.length).toBe(0);
  });
});

describe('where nothing can be stored', () => {
  const refuse = () => {
    throw new DOMException('no', 'SecurityError');
  };

  it('lasts until the page closes when site data is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);
    expect(page.readPrinterConfig()).toBeNull();
    const config = page.savePrinterSetup(setup);
    page.heldTicket.set({ ticketId: 't1', result: 'printed' });
    expect(page.readPrinterConfig()).toBe(config);
    expect(page.heldTicket.get()).toEqual({ ticketId: 't1', result: 'printed' });
  });

  it('lasts until the page closes when the storage is full', () => {
    page.savePrinterSetup(setup);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);
    page.heldTicket.set({ ticketId: 't1', result: 'unsure' });
    expect(page.heldTicket.get()).toEqual({ ticketId: 't1', result: 'unsure' });
    page.savePrinterSetup({ ...setup, paper: '80mm' });
    expect(page.readPrinterConfig()).toMatchObject({ paper: '80mm' });
    expect(page.heldTicket.get()).toEqual({ ticketId: 't1', result: 'unsure' });
  });
});
