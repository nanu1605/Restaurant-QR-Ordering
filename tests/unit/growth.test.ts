import { describe, expect, it } from 'vitest';

import { formatShare, sourceLabel } from '@/features/growth/funnel';
import {
  followUpOverdue,
  fromIndiaInput,
  HAND_CHANNELS,
  LEAD_CHANNELS,
  leadArrivalLine,
  leadChannelLabel,
  leadEventLine,
  leadMessageLabel,
  newLeadSchema,
  readLeadFilters,
  toIndiaInput,
  type LeadEvent,
} from '@/features/growth/leads';
import { readRestaurantFilters } from '@/features/platform/params';

describe('the funnel', () => {
  it('shows a share with its fraction, and only the fraction below 5', () => {
    expect(formatShare(2, 3)).toBe('2 of 3');
    expect(formatShare(430, 612)).toBe('430 of 612, 70%');
    expect(formatShare(0, 5)).toBe('0 of 5, 0%');
    expect(formatShare(0, 0)).toBe('—');
  });

  it('names a website source by its utm source, else the site that linked', () => {
    expect(sourceLabel({ utm_source: 'google', referrer: null })).toBe('google');
    expect(sourceLabel({ utm_source: null, referrer: 'news.example' })).toBe('From news.example');
    expect(sourceLabel({ utm_source: null, referrer: null })).toBe('Direct or not known');
  });
});

describe('leads', () => {
  it('reads a time into a datetime-local field in India time, and back with its offset', () => {
    expect(toIndiaInput('2026-10-16T10:00:00Z')).toBe('2026-10-16T15:30');
    expect(toIndiaInput('2026-10-16T19:00:00Z')).toBe('2026-10-17T00:30');
    expect(toIndiaInput(null)).toBe('');
    expect(fromIndiaInput('2026-10-16T15:30')).toBe('2026-10-16T15:30:00+05:30');
    expect(fromIndiaInput('2026-10-16')).toBeNull();
    expect(fromIndiaInput('')).toBeNull();
  });

  it('flags a follow-up that has passed, only while the lead is in play', () => {
    const now = new Date('2026-10-16T10:00:00Z');
    const past = '2026-10-16T09:59:00Z';
    expect(followUpOverdue({ follow_up_at: past, stage: 'contacted' }, now)).toBe(true);
    expect(followUpOverdue({ follow_up_at: '2026-10-16T10:01:00Z', stage: 'new' }, now)).toBe(
      false,
    );
    expect(followUpOverdue({ follow_up_at: past, stage: 'won' }, now)).toBe(false);
    expect(followUpOverdue({ follow_up_at: null, stage: 'new' }, now)).toBe(false);
  });

  it('keeps known filters from the URL and drops the rest', () => {
    expect(
      readLeadFilters({
        stage: 'demo_done',
        assignee: 'me',
        channel: 'field_visit',
        due: 'overdue',
        q: ' Asha ',
        page: '2',
        view: 'board',
      }),
    ).toEqual({
      stage: 'demo_done',
      assignee: 'me',
      channel: 'field_visit',
      due: 'overdue',
      q: 'Asha',
      page: 2,
      view: 'board',
    });
    expect(
      readLeadFilters({ stage: 'maybe', assignee: 'bob', channel: 'tv', due: 'soon', page: '0' }),
    ).toEqual({ page: 1 });
  });

  it('says what changed in its history, and who did it', () => {
    const event = (patch: Partial<LeadEvent>): LeadEvent => ({
      id: 'e',
      kind: 'stage',
      actor: 'asha@menumesh.test',
      automatic: false,
      from: null,
      to: null,
      from_label: null,
      to_label: null,
      body: null,
      at: '2026-10-16T10:00:00Z',
      ...patch,
    });
    expect(leadEventLine(event({ from: 'lost:price', to: 'lost:no_response' }))).toBe(
      'Lost (price) to Lost (no response), by asha@menumesh.test',
    );
    expect(leadEventLine(event({ from: 'new', to: 'contacted' }))).toBe(
      'New to Contacted, by asha@menumesh.test',
    );
    expect(
      leadEventLine(event({ from: 'contacted', to: 'trial', automatic: true, actor: null })),
    ).toBe('Contacted to Trial, automatically');
    expect(
      leadEventLine(
        event({
          kind: 'restaurant',
          to: 'r1',
          to_label: 'Asha Cafe',
          automatic: true,
          actor: null,
        }),
      ),
    ).toBe('Linked to Asha Cafe, automatically (same mobile)');
    expect(leadEventLine(event({ kind: 'restaurant', from: 'r1', from_label: 'Asha Cafe' }))).toBe(
      'Unlinked from Asha Cafe, by asha@menumesh.test',
    );
    expect(
      leadEventLine(event({ kind: 'assignee', to: 'u1', to_label: 'ravi@menumesh.test' })),
    ).toBe('Assigned to ravi@menumesh.test, by asha@menumesh.test');
    expect(leadEventLine(event({ kind: 'follow_up', actor: null }))).toBe(
      'Follow-up cleared, by a former team member',
    );
  });

  it('says how a lead came, by its channel, and whose words its message is', () => {
    const lead = { created_by: null, source: null };
    expect(leadArrivalLine({ ...lead, channel: 'website_lead' })).toBe('sent from the website');
    expect(
      leadArrivalLine({ ...lead, channel: 'ad_form', source: { platform: 'instagram' } }),
    ).toBe('came in from the Instagram lead form');
    expect(leadArrivalLine({ ...lead, channel: 'ad_form', source: { platform: 'google' } })).toBe(
      'came in from the Google Ads lead form',
    );
    expect(leadArrivalLine({ ...lead, channel: 'ad_form' })).toBe(
      'came in from the Other lead form',
    );
    expect(
      leadArrivalLine({ ...lead, channel: 'field_visit', created_by: 'asha@menumesh.test' }),
    ).toBe('added by asha@menumesh.test');
    // Added by hand by someone no longer on the team: not a website lead.
    expect(leadArrivalLine({ ...lead, channel: 'referral' })).toBe('added by a former team member');

    expect(leadMessageLabel('website_lead')).toBe('Their message');
    expect(leadMessageLabel('ad_form')).toBe('Their message');
    expect(leadMessageLabel('phone')).toBe('What they need');
  });

  it('takes a lead added by hand with a mobile written any way', () => {
    const lead = newLeadSchema.parse({
      name: ' Ravi ',
      restaurantName: 'Ravi Dhaba',
      city: 'Bhopal',
      phone: '+91 98765 43210',
      email: ' Ravi@Example.TEST ',
      channel: 'field_visit',
      stage: 'contacted',
      message: '',
      assignee: '',
    });
    expect(lead).toMatchObject({ name: 'Ravi', phone: '9876543210', email: 'ravi@example.test' });
    expect(
      newLeadSchema
        .safeParse({ ...lead, phone: '98765', channel: 'website_lead' })
        .error?.issues.map((issue) => issue.path[0]),
    ).toEqual(['phone', 'channel']);
    expect(newLeadSchema.safeParse({ ...lead, channel: 'ad_form' }).success).toBe(false);
  });

  it('has a channel for ad lead forms that only the intake sets (SA-116)', () => {
    expect(LEAD_CHANNELS.slice(0, 3)).toEqual(['website_lead', 'ad_form', 'field_visit']);
    expect(leadChannelLabel('ad_form')).toBe('Ad lead form');
    expect(HAND_CHANNELS).toEqual([
      'field_visit',
      'referral',
      'phone',
      'whatsapp',
      'social',
      'other',
    ]);
    expect(readLeadFilters({ channel: 'ad_form' })).toEqual({ channel: 'ad_form', page: 1 });
    expect(readRestaurantFilters({ channel: 'ad_form' }).channel).toBe('ad_form');
  });
});
