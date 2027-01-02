import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { readAuditFilters } from '@/features/platform/params';
import { formatPeriod, qrCodeDataUrl, todayInIndia } from '@/features/platform/platform';
import {
  generatePassword,
  isWholeRupees,
  manualPaymentSchema,
  onboardSchema,
  paymentLinkSchema,
  periodEnd,
  planFormSchema,
  platformSettingsSchema,
  suggestRestaurantCode,
  WHOLE_RUPEES,
} from '@/features/platform/schemas';
import { FEE_GST_BPS, feeGst, splitGst, withGst } from '@/features/subscriptions/gst';
import {
  discountEndsAt,
  discountLastDay,
  setupFeeDiscountPaise,
} from '@/features/platform/setup-fee';

// Super-admin helpers (spec §13.4, docs/DECISIONS.md P7-4, P7-9).

describe('periodEnd', () => {
  it('ends the day before the same date next month', () => {
    expect(periodEnd('2026-09-01', 'monthly')).toBe('2026-09-30');
    expect(periodEnd('2026-09-15', 'monthly')).toBe('2026-10-14');
  });

  it('crosses the year', () => {
    expect(periodEnd('2026-12-10', 'monthly')).toBe('2027-01-09');
  });

  it('stops at the end of a shorter month', () => {
    expect(periodEnd('2026-01-31', 'monthly')).toBe('2026-02-28');
    expect(periodEnd('2028-01-30', 'monthly')).toBe('2028-02-29');
  });

  it('runs a year less a day', () => {
    expect(periodEnd('2026-09-19', 'yearly')).toBe('2027-09-18');
    expect(periodEnd('2028-02-29', 'yearly')).toBe('2029-02-28');
  });
});

describe('formatPeriod', () => {
  it('shows the last day, not the next business day the period ends at', () => {
    expect(formatPeriod('2026-08-31T22:30:00Z', '2026-09-30T22:30:00Z')).toBe(
      '1 Sept 2026 – 30 Sept 2026',
    );
  });

  it('is a dash without dates', () => {
    expect(formatPeriod(null, null)).toBe('—');
  });
});

describe('todayInIndia', () => {
  it('uses India time, not UTC', () => {
    expect(todayInIndia(new Date('2026-09-19T19:00:00Z'))).toBe('2026-09-20');
    expect(todayInIndia(new Date('2026-09-19T18:00:00Z'))).toBe('2026-09-19');
  });
});

describe('suggestRestaurantCode', () => {
  it('turns a name into a code', () => {
    expect(suggestRestaurantCode("Sharma's Dhaba & Grill")).toBe('sharmas-dhaba-grill');
    expect(suggestRestaurantCode('  Café  Mocha 2 ')).toBe('cafe-mocha-2');
  });

  it('keeps codes to 32 characters without a trailing hyphen', () => {
    const code = suggestRestaurantCode('The Very Long Restaurant Name Of Indore City');
    expect(code.length).toBeLessThanOrEqual(32);
    expect(code).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
  });

  it('gives nothing for names too short to make a code', () => {
    expect(suggestRestaurantCode('A1')).toBe('');
    expect(suggestRestaurantCode('दाल')).toBe('');
  });
});

describe('generatePassword', () => {
  it('makes readable passwords without look-alike characters', () => {
    const password = generatePassword();
    expect(password).toHaveLength(12);
    expect(password).not.toMatch(/[0O1lI]/);
    expect(generatePassword()).not.toBe(password);
  });
});

describe('paymentLinkSchema', () => {
  const link = { purpose: 'subscription', amount: '2697', months: '3', description: 'Growth' };

  it('needs 1 to 24 whole months for a subscription link', () => {
    expect(paymentLinkSchema.safeParse(link).success).toBe(true);
    for (const months of ['', '0', '25', '1.5', 'x']) {
      const result = paymentLinkSchema.safeParse({ ...link, months });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['months']);
    }
  });

  it('ignores months for a setup fee, whose field is hidden', () => {
    expect(
      paymentLinkSchema.safeParse({ ...link, purpose: 'setup_fee', amount: '1499', months: '' })
        .success,
    ).toBe(true);
  });

  it('keeps amounts between ₹1 and ₹10,00,000', () => {
    expect(paymentLinkSchema.safeParse({ ...link, amount: '0.5' }).success).toBe(false);
    expect(paymentLinkSchema.safeParse({ ...link, amount: '1000001' }).success).toBe(false);
  });
});

describe('manualPaymentSchema', () => {
  const valid = {
    amount: '₹899',
    mode: 'upi',
    billingCycle: 'monthly',
    periodStart: '2026-09-01',
    periodEnd: '2026-09-30',
    notes: '',
  } as const;

  it('accepts a payment', () => {
    expect(manualPaymentSchema.safeParse(valid).success).toBe(true);
  });

  it('needs a positive amount', () => {
    expect(manualPaymentSchema.safeParse({ ...valid, amount: '0' }).success).toBe(false);
    expect(manualPaymentSchema.safeParse({ ...valid, amount: 'free' }).success).toBe(false);
  });

  it('needs the last day on or after the first', () => {
    const result = manualPaymentSchema.safeParse({ ...valid, periodEnd: '2026-08-31' });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['periodEnd']);
    expect(manualPaymentSchema.safeParse({ ...valid, periodEnd: '2026-09-01' }).success).toBe(true);
  });

  it('is a subscription unless it says setup fee, which has no period', () => {
    expect(manualPaymentSchema.parse(valid).purpose).toBe('subscription');
    expect(
      manualPaymentSchema.safeParse({ ...valid, purpose: 'setup_fee', periodEnd: '2026-08-31' })
        .success,
    ).toBe(true);
    // The hidden dates don't block a setup fee, but a subscription needs real ones.
    expect(
      manualPaymentSchema.safeParse({ ...valid, purpose: 'setup_fee', periodStart: '' }).success,
    ).toBe(true);
    expect(
      manualPaymentSchema.safeParse({ ...valid, periodStart: '' }).error?.issues[0]?.path,
    ).toEqual(['periodStart']);
  });
});

describe('splitGst', () => {
  it('splits what was paid back into the fee and its GST', () => {
    expect(splitGst(106082)).toEqual({ basePaise: 89900, gstPaise: 16182 });
    expect(splitGst(58882)).toEqual({ basePaise: 49900, gstPaise: 8982 });
    expect(splitGst(withGst(39900))).toEqual({ basePaise: 39900, gstPaise: feeGst(39900) });
  });

  it('uses the rate the database uses (private.fee_gst_bps)', () => {
    const sql = readFileSync(
      'supabase/migrations/20261015100000_payment_purpose_and_gst.sql',
      'utf8',
    );
    const rate = /function private\.fee_gst_bps\(\)[\s\S]*?select (\d+);/.exec(sql)?.[1];
    expect(Number(rate)).toBe(FEE_GST_BPS);
  });
});

describe('onboardSchema', () => {
  const valid = {
    name: 'Spice Route',
    slug: 'Spice-Route',
    cuisine: 'north_indian',
    acquisitionChannel: 'field_visit',
    legalName: '',
    addressLine: '',
    city: 'Indore',
    state: '',
    pincode: '',
    phone: '',
    email: '',
    ownerName: 'Anita',
    ownerUsername: 'Owner',
    ownerEmail: '',
    ownerPassword: 'long-enough',
    gstMode: 'none',
    gstRateBps: 500,
    pricesIncludeTax: false,
    plan: 'growth',
    trialDays: '14',
  } as const;

  it('normalises the code and username', () => {
    const result = onboardSchema.parse(valid);
    expect(result.slug).toBe('spice-route');
    expect(result.ownerUsername).toBe('owner');
    expect(result.trialDays).toBe(14);
  });

  it('checks what the database would refuse', () => {
    expect(onboardSchema.safeParse({ ...valid, acquisitionChannel: '' }).success).toBe(false);
    expect(onboardSchema.safeParse({ ...valid, slug: '-bad-' }).success).toBe(false);
    expect(onboardSchema.safeParse({ ...valid, pincode: '012345' }).success).toBe(false);
    expect(onboardSchema.safeParse({ ...valid, gstRateBps: 700 }).success).toBe(false);
    expect(onboardSchema.safeParse({ ...valid, trialDays: '0' }).success).toBe(false);
    expect(onboardSchema.safeParse({ ...valid, ownerPassword: 'short' }).success).toBe(false);
    expect(onboardSchema.safeParse({ ...valid, ownerEmail: 'not-an-email' }).success).toBe(false);
  });
});

describe('planFormSchema', () => {
  const valid = {
    name: 'Growth',
    priceMonthly: '899',
    priceYearly: '8,990',
    maxTables: '',
    maxStaff: '15',
    features: {
      kds: true,
      kot_printing: true,
      discounts: true,
      split_payments: true,
      upi_qr_on_bill: true,
      advanced_reports: true,
      waiter_reports: true,
      csv_export: true,
      remove_branding: false,
    },
    razorpayMonthly: 'plan_Growth123',
    razorpayYearly: '',
    isActive: true,
    sortOrder: '2',
  };

  it('accepts empty limits (unlimited) and blank Razorpay ids', () => {
    expect(planFormSchema.safeParse(valid).success).toBe(true);
  });

  it('refuses a zero limit or a Razorpay id with spaces', () => {
    expect(planFormSchema.safeParse({ ...valid, maxStaff: '0' }).success).toBe(false);
    expect(planFormSchema.safeParse({ ...valid, razorpayMonthly: 'plan 1' }).success).toBe(false);
  });

  // docs/DECISIONS.md SA-104: CGST and SGST on every charge are then equal halves.
  it('takes prices in whole rupees only, as the database does', () => {
    for (const price of ['899.50', '899.5', '0.99']) {
      expect(planFormSchema.safeParse({ ...valid, priceMonthly: price }).error?.issues).toEqual([
        expect.objectContaining({ path: ['priceMonthly'], message: WHOLE_RUPEES }),
      ]);
    }
    expect(planFormSchema.safeParse({ ...valid, priceYearly: '8,990.00' }).success).toBe(true);
    expect(
      planFormSchema.safeParse({ ...valid, priceYearly: '8,990.01' }).error?.issues[0]?.path,
    ).toEqual(['priceYearly']);
  });
});

describe('isWholeRupees', () => {
  it('is a price without paise', () => {
    expect(['899', '₹1,499', '899.00', '0'].map(isWholeRupees)).toEqual([true, true, true, true]);
    expect(['899.50', '899.5', '0.01', 'free', ''].map(isWholeRupees)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe('list filters from the URL', () => {
  it('reads audit filters safely', () => {
    expect(
      readAuditFilters({
        restaurant: 'not-a-uuid',
        actor: 'platform_admin',
        action: 'Restaurant.',
        page: '3',
      }),
    ).toEqual({
      restaurant_id: undefined,
      actor_type: 'platform_admin',
      action: 'restaurant.',
      from: undefined,
      to: undefined,
      page: 3,
    });
    expect(readAuditFilters({ action: 'drop table;' }).action).toBeUndefined();
  });
});

describe('qrCodeDataUrl', () => {
  it('percent-encodes the raw svg GoTrue returns and drops the trailing newline', () => {
    const svg = '<?xml version="1.0"?>\n<svg fill="#000"></svg>';
    const url = qrCodeDataUrl(`data:image/svg+xml;utf-8,${svg}\n`);
    expect(url).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    expect(url).not.toMatch(/[\s#<]/);
  });

  it('accepts bare svg and keeps base64 data urls as they are', () => {
    expect(qrCodeDataUrl('<svg></svg>')).toBe(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg></svg>')}`,
    );
    expect(qrCodeDataUrl(' data:image/png;base64,iVBORw0KGgo= ')).toBe(
      'data:image/png;base64,iVBORw0KGgo=',
    );
  });
});

describe('setupFeeDiscountPaise', () => {
  const now = new Date('2026-12-31T18:30:00Z');
  const row = (ends: string | null) => ({
    setup_fee_discount_paise: 50000,
    setup_fee_discount_ends_at: ends,
  });

  it('applies with no end', () => {
    expect(setupFeeDiscountPaise(row(null), now)).toBe(50000);
  });

  it('applies until its end', () => {
    expect(setupFeeDiscountPaise(row('2026-12-31T18:30:01Z'), now)).toBe(50000);
  });

  it('stops at its end and after', () => {
    expect(setupFeeDiscountPaise(row('2026-12-31T18:30:00Z'), now)).toBe(0);
    expect(setupFeeDiscountPaise(row('2026-01-01T00:00:00Z'), now)).toBe(0);
  });
});

describe('the offer last day', () => {
  it('ends at the next midnight in India', () => {
    expect(discountEndsAt('2026-12-31')).toBe('2026-12-31T18:30:00.000Z');
  });

  it('reads back as the same day', () => {
    expect(discountLastDay('2026-12-31T18:30:00.000Z')).toBe('2026-12-31');
    expect(discountLastDay(discountEndsAt('2027-02-28'))).toBe('2027-02-28');
  });
});

describe('platformSettingsSchema', () => {
  const valid = {
    trialDays: '14',
    graceDays: '7',
    setupFee: '999',
    setupFeeDiscount: '500',
    discountLastDay: '',
    supportPhone: '',
    supportEmail: '',
    healthSetupDays: '14',
    healthInactiveDays: '7',
    healthSlowingPercent: '50',
    healthSlowingMinOrders: '10',
    dbLimitMb: '',
    storageLimitMb: '',
  };

  it('accepts the launch settings', () => {
    expect(platformSettingsSchema.safeParse(valid).success).toBe(true);
    expect(
      platformSettingsSchema.safeParse({ ...valid, discountLastDay: '2026-12-31' }).success,
    ).toBe(true);
  });

  it('takes the plan limits in whole MB, or empty (SA-90)', () => {
    expect(platformSettingsSchema.safeParse({ ...valid, dbLimitMb: '8192' }).success).toBe(true);
    for (const bad of ['0', '8.5', '8 GB', '10000001'])
      expect(platformSettingsSchema.safeParse({ ...valid, storageLimitMb: bad }).success).toBe(
        false,
      );
  });

  it('keeps the discount below the fee', () => {
    const result = platformSettingsSchema.safeParse({ ...valid, setupFeeDiscount: '999' });
    expect(result.error?.issues[0]?.path).toEqual(['setupFeeDiscount']);
  });

  it('takes the fee and its discount in whole rupees only (SA-104)', () => {
    const issues = (patch: Partial<typeof valid>) =>
      platformSettingsSchema
        .safeParse({ ...valid, ...patch })
        .error?.issues.map((issue) => [issue.path.join('.'), issue.message]);
    expect(issues({ setupFee: '999.50' })).toEqual([['setupFee', WHOLE_RUPEES]]);
    expect(issues({ setupFeeDiscount: '500.50' })).toEqual([['setupFeeDiscount', WHOLE_RUPEES]]);
    expect(platformSettingsSchema.safeParse({ ...valid, setupFee: '₹1,499.00' }).success).toBe(
      true,
    );
  });

  it('refuses a fee under ₹1, a bad date, bad days or a bad email', () => {
    expect(
      platformSettingsSchema.safeParse({ ...valid, setupFee: '0.50', setupFeeDiscount: '0' })
        .success,
    ).toBe(false);
    expect(
      platformSettingsSchema.safeParse({ ...valid, discountLastDay: '31-12-2026' }).success,
    ).toBe(false);
    expect(platformSettingsSchema.safeParse({ ...valid, trialDays: '0' }).success).toBe(false);
    expect(platformSettingsSchema.safeParse({ ...valid, graceDays: '91' }).success).toBe(false);
    expect(platformSettingsSchema.safeParse({ ...valid, graceDays: '' }).success).toBe(false);
    expect(platformSettingsSchema.safeParse({ ...valid, graceDays: '  ' }).success).toBe(false);
    expect(platformSettingsSchema.safeParse({ ...valid, graceDays: 0 }).data?.graceDays).toBe(0);
    expect(platformSettingsSchema.safeParse({ ...valid, supportEmail: 'help' }).success).toBe(
      false,
    );
  });

  it('keeps the health rules in range', () => {
    const refused = (patch: Partial<typeof valid>) =>
      platformSettingsSchema.safeParse({ ...valid, ...patch }).success === false;
    expect(refused({ healthSetupDays: '0' })).toBe(true);
    expect(refused({ healthInactiveDays: '61' })).toBe(true);
    expect(refused({ healthSlowingPercent: '100' })).toBe(true);
    expect(refused({ healthSlowingMinOrders: '10001' })).toBe(true);
    expect(refused({ healthSlowingPercent: '99', healthSlowingMinOrders: '1' })).toBe(false);
  });
});
