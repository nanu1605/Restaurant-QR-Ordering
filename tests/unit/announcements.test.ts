import { describe, expect, it } from 'vitest';

import {
  announcementPayload,
  announcementSchema,
  announcementStatus,
  audienceLabel,
  bannerText,
  fromIndiaInput,
  toIndiaInput,
  type AnnouncementInput,
} from '@/features/announcements/announcements';
import { announcementEmail } from '@/features/announcements/email';

// Stop 14c: announcements (docs/DECISIONS.md SA-82, SA-83).

describe('banners', () => {
  const banner = { title: 'New menu', body: 'Text', title_hi: 'नया मेन्यू', body_hi: 'पाठ' };

  it('shows a Hindi login the Hindi text when there is one', () => {
    expect(bannerText(banner, 'hi')).toEqual({ title: 'नया मेन्यू', body: 'पाठ', lang: 'hi' });
    expect(bannerText({ ...banner, title_hi: null, body_hi: null }, 'hi')).toEqual({
      title: 'New menu',
      body: 'Text',
      lang: 'en',
    });
    expect(bannerText(banner, 'en').lang).toBe('en');
  });

  it('is live between its start and end, until ended', () => {
    const now = new Date('2026-10-16T10:00:00Z');
    const row = { starts_at: '2026-10-16T09:00:00Z', ends_at: null, ended_at: null };
    expect(announcementStatus(row, now)).toBe('live');
    expect(announcementStatus({ ...row, starts_at: '2026-10-16T11:00:00Z' }, now)).toBe(
      'scheduled',
    );
    expect(announcementStatus({ ...row, ends_at: '2026-10-16T10:00:00Z' }, now)).toBe('ended');
    expect(announcementStatus({ ...row, ended_at: '2026-10-16T09:30:00Z' }, now)).toBe('ended');
  });

  it('names its audience', () => {
    const none = { plan_codes: null, cities: null, restaurants: null };
    expect(audienceLabel(none, {})).toBe('Everyone');
    expect(audienceLabel({ ...none, plan_codes: ['growth', 'pro'] }, { growth: 'Growth' })).toBe(
      'Growth, pro',
    );
    expect(audienceLabel({ ...none, restaurants: [{ id: 'a', name: 'Spice Hub' }] }, {})).toBe(
      '1 restaurant: Spice Hub',
    );
  });
});

describe('India time inputs', () => {
  it('reads and writes India time', () => {
    expect(fromIndiaInput('2026-10-16T21:00')).toBe('2026-10-16T15:30:00.000Z');
    expect(toIndiaInput('2026-10-16T15:30:00.000Z')).toBe('2026-10-16T21:00');
    expect(fromIndiaInput('2026-10-16')).toBeNull();
    expect(fromIndiaInput('2026-13-40T99:00')).toBeNull();
  });
});

describe('the announcement form', () => {
  const form = (patch: Partial<AnnouncementInput> = {}): AnnouncementInput => ({
    title: 'New menu',
    body: 'Text',
    titleHi: '',
    bodyHi: '',
    panels: ['admin'],
    audience: 'everyone',
    planCodes: ['growth'],
    cities: [],
    restaurants: [],
    startsAt: '',
    endsAt: '',
    dismissible: true,
    email: false,
    ...patch,
  });
  const errors = (input: AnnouncementInput) => {
    const parsed = announcementSchema.safeParse(input);
    return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join('.'));
  };

  it('sends only the chosen kind of audience', () => {
    const payload = announcementPayload(announcementSchema.parse(form()));
    expect(payload).toMatchObject({ plan_codes: null, cities: null, restaurant_ids: null });
    expect(payload.starts_at).toBeNull();
    expect(
      announcementPayload(announcementSchema.parse(form({ audience: 'plans' }))).plan_codes,
    ).toEqual(['growth']);
  });

  it('asks for a choice, both Hindi parts and an end after the start', () => {
    expect(errors(form({ audience: 'cities' }))).toEqual(['cities']);
    expect(errors(form({ titleHi: 'नया' }))).toEqual(['bodyHi']);
    expect(errors(form({ panels: [] }))).toEqual(['panels']);
    expect(errors(form({ startsAt: '2026-10-16T21:00', endsAt: '2026-10-16T20:00' }))).toEqual([
      'endsAt',
    ]);
    expect(errors(form({ startsAt: '2026-10-16T21:00', endsAt: '2026-10-17T09:00' }))).toEqual([]);
  });

  it('emails the title and paragraphs, escaped', () => {
    const email = announcementEmail(
      { title: 'Prices <soon>', body: 'One & two\nlines\n\nNext' },
      'https://menumesh.in/',
    );
    expect(email.subject).toBe('MenuMesh: Prices <soon>');
    expect(email.html).toContain('>Prices &lt;soon&gt;</h1>');
    expect(email.html).toContain('<p>One &amp; two<br>lines</p>\n<p>Next</p>');
    expect(email.html).toContain('class="mm-button" href="https://menumesh.in/admin"');
    expect(email.text).toContain('Admin panel: https://menumesh.in/admin');
  });
});
