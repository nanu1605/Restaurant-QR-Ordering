import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  kitchenTicketJson,
  parseKitchenTicketState,
  parseNextKitchenTicket,
} from '@/features/kitchen-tickets/ticket';

// What the database sends about kitchen tickets (docs/DECISIONS.md P11-24).

const json = {
  id: 't1',
  number: 47,
  kind: 'order',
  status: 'printing',
  station_id: 's1',
  station: 'Tandoor',
  table: '12',
  token_number: null,
  round_number: 2,
  moved_from: null,
  for_numbers: [],
  note: 'serve together',
  lines: [
    {
      quantity: 2,
      name: 'Paneer Tikka',
      variant: 'Half',
      addons: ['Mint chutney'],
      note: 'less spicy',
    },
  ],
  again: false,
  claimable: true,
  created_at: '2027-01-02T15:12:00+00:00',
  printed_at: null,
};

const ticket = {
  id: 't1',
  number: 47,
  kind: 'order',
  status: 'printing',
  stationId: 's1',
  station: 'Tandoor',
  table: '12',
  tokenNumber: null,
  roundNumber: 2,
  movedFrom: null,
  forNumbers: [],
  note: 'serve together',
  lines: json.lines,
  again: false,
  claimable: true,
  createdAt: '2027-01-02T15:12:00+00:00',
  printedAt: null,
};

describe('kitchen tickets from the database', () => {
  it('reads the printer page’s lists, with this device’s clock beside the server’s', () => {
    const state = {
      enabled: true,
      now: '2027-01-02T15:13:00+00:00',
      timezone: 'Asia/Kolkata',
      paper_width: '58mm',
      stations: [{ id: 's1', name: 'Tandoor' }],
      waiting: [json],
      printed: [{ ...json, status: 'printed', printed_at: '2027-01-02T15:12:04+00:00' }],
    };
    expect(parseKitchenTicketState(state, 1000)).toEqual({
      enabled: true,
      now: '2027-01-02T15:13:00+00:00',
      fetchedAt: 1000,
      timezone: 'Asia/Kolkata',
      paperWidth: '58mm',
      stations: [{ id: 's1', name: 'Tandoor' }],
      waiting: [ticket],
      printed: [{ ...ticket, status: 'printed', printedAt: '2027-01-02T15:12:04+00:00' }],
    });
    expect(
      parseKitchenTicketState({ ...state, enabled: false, stations: [], waiting: [], printed: [] }),
    ).toMatchObject({ enabled: false, waiting: [], printed: [] });
  });

  it('reads the next ticket, and that there is none', () => {
    expect(parseNextKitchenTicket({ enabled: true, ticket: json })).toEqual({
      enabled: true,
      ticket,
    });
    expect(parseNextKitchenTicket({ enabled: false, ticket: null })).toEqual({
      enabled: false,
      ticket: null,
    });
  });

  it('reads a list of them inside another answer, as the board’s', () => {
    const board = z.object({
      kitchen_tickets: z.array(kitchenTicketJson).nullable().default(null),
    });
    const moved = { ...json, kind: 'moved', moved_from: '5', for_numbers: [47], lines: [] };
    expect(board.parse({ kitchen_tickets: [moved] }).kitchen_tickets).toEqual([
      { ...ticket, kind: 'moved', movedFrom: '5', forNumbers: [47], lines: [] },
    ]);
    expect(board.parse({}).kitchen_tickets).toBeNull();
  });

  it('fails loudly when the shape is another one', () => {
    expect(() =>
      parseNextKitchenTicket({ enabled: true, ticket: { ...json, kind: 'x' } }),
    ).toThrow();
    expect(() => parseNextKitchenTicket({ ticket: null })).toThrow();
  });
});
