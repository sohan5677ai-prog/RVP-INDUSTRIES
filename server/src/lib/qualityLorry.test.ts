import { describe, expect, it } from 'vitest';
import { lorryCandidates, partyNamesMatch } from './qualityLorry.js';

const d = (day: number) => new Date(Date.UTC(2026, 11, day));

describe('partyNamesMatch', () => {
  it('ignores case, spaces and punctuation, and allows a shortened name', () => {
    expect(partyNamesMatch('RAMAKRISHNA ', 'Ramakrishna')).toBe(true);
    expect(partyNamesMatch('Sri Lakshmi', 'Sri Lakshmi Traders')).toBe(true);
    expect(partyNamesMatch('KNM STOCK', 'Ramakrishna')).toBe(false);
    expect(partyNamesMatch('AB', 'AB Traders')).toBe(false);
  });
});

describe('lorryCandidates', () => {
  const base = {
    partyName: 'RAMAKRISHNA ',
    pendingTickets: [
      { vehicleNumber: 'AP39UX9108', partyName: 'RAMAKRISHNA', createdAt: d(1) },
      { vehicleNumber: 'TN28BF7423', partyName: 'KNM STOCK', createdAt: d(1) },
    ],
    bookings: [
      { lorryNumber: 'KA40 B 3908', status: 'WAITING', createdAt: d(1) },
      { lorryNumber: 'KA01AA0001', status: 'DISMISSED', createdAt: d(1) },
    ],
    stockIns: [{ lorryNumber: 'AP39UX9105', arrivalDate: d(1) }],
    inspected: [] as string[],
  };

  it('orders on-scale, then booked, then stocked-in, for this party only', () => {
    expect(lorryCandidates(base).map((c) => [c.lorryNumber, c.source])).toEqual([
      ['AP39UX9108', 'ON_SCALE'],
      ['KA40 B 3908', 'BOOKED'],
      ['AP39UX9105', 'STOCKED_IN'],
    ]);
  });

  it('drops lorries already inspected and duplicates across sources', () => {
    const out = lorryCandidates({
      ...base,
      bookings: [{ lorryNumber: 'ap39ux9108', status: 'USED', createdAt: d(1) }],
      inspected: ['AP39 UX 9105'],
    });
    expect(out.map((c) => c.lorryNumber)).toEqual(['AP39UX9108']);
  });
});
