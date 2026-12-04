import { describe, expect, it } from 'vitest';
import { alreadyInspecting, isSeedArrival, isSeedMaterial, MAX_LINK_RENEWALS, pickPoForArrival, shouldRenewLink } from './qualityAuto.js';

const t = (over: Partial<Parameters<typeof isSeedArrival>[0]> = {}) => ({
  status: 'PENDING_SECOND', loadType: 'LOAD', material: 'TAMARIND SEED', partyName: 'RAMAKRISHNA',
  isStorageTransfer: false, vehicleNumber: 'AP39UX9108', ...over,
});

describe('isSeedArrival', () => {
  it('accepts a loaded black-seed first weight', () => {
    expect(isSeedArrival(t())).toBe(true);
    expect(isSeedArrival(t({ material: 'TAMARIND' }))).toBe(true);
    expect(isSeedArrival(t({ material: 'NALLA CHINTAPANDU' }))).toBe(true);
    expect(isSeedArrival(t({ material: null }))).toBe(true);
  });

  it('rejects completed, empty, transfer, KNM and non-seed tickets', () => {
    expect(isSeedArrival(t({ status: 'COMPLETED' }))).toBe(false);
    expect(isSeedArrival(t({ loadType: 'EMPTY' }))).toBe(false);
    expect(isSeedArrival(t({ isStorageTransfer: true }))).toBe(false);
    expect(isSeedArrival(t({ partyName: 'KNM STOCK' }))).toBe(false);
    expect(isSeedArrival(t({ partyName: null }))).toBe(false);
    expect(isSeedArrival(t({ material: 'PAPPU' }))).toBe(false);
    expect(isSeedArrival(t({ material: 'T SHELL' }))).toBe(false);
    expect(isSeedArrival(t({ material: 'PRE CLEANER DUST' }))).toBe(false);
  });
});

describe('pickPoForArrival', () => {
  const d = (day: number) => new Date(Date.UTC(2026, 10, day));
  const po = (id: string, over: Partial<Parameters<typeof pickPoForArrival>[1][number]> = {}) => ({
    id, partyName: 'RAMAKRISHNA ', status: 'PENDING', poDate: d(1), lorryCount: 1, inspections: 0, stockIns: 0, ...over,
  });

  it('matches the party by name and picks the oldest PO still expecting a lorry', () => {
    const out = pickPoForArrival('Ramakrishna', [
      po('done', { poDate: d(1), inspections: 1 }),
      po('newer', { poDate: d(5) }),
      po('older', { poDate: d(3) }),
      po('other', { partyName: 'Seshadri Chintamani', poDate: d(1) }),
    ]);
    expect(out?.id).toBe('older');
  });

  it('prefers a PO that has not arrived, and respects multi-lorry POs', () => {
    expect(pickPoForArrival('Ramakrishna', [
      po('arrived', { status: 'ARRIVED', poDate: d(1), lorryCount: 2, stockIns: 1 }),
      po('pending', { poDate: d(4) }),
    ])?.id).toBe('pending');
    expect(pickPoForArrival('Ramakrishna', [po('two', { lorryCount: 2, inspections: 1 })])?.id).toBe('two');
  });

  it('is null when no PO is for this party', () => {
    expect(pickPoForArrival('Unknown Party', [po('x')])).toBeNull();
  });

  it('reserves the earliest POs for lorries that already arrived', () => {
    const pos = ['01', '02', '03', '04', '05'].map((id, i) => po(id, { poDate: d(i + 1) }));
    // 4 earlier arrivals waiting -> a lorry on the scale now takes the 5th PO.
    expect(pickPoForArrival('Ramakrishna', pos, 4)?.id).toBe('05');
    // With one already taken (an inspection on 05), the next still reserves 4 -> 06.
    const pos2 = ['01', '02', '03', '04', '05', '06'].map((id, i) => po(id, { poDate: d(i + 1), inspections: id === '05' ? 1 : 0 }));
    expect(pickPoForArrival('Ramakrishna', pos2, 4)?.id).toBe('06');
    // reserve 0 keeps the plain oldest-expecting behaviour.
    expect(pickPoForArrival('Ramakrishna', pos, 0)?.id).toBe('01');
  });

  it('never reserves past the last open PO', () => {
    const pos = ['01', '02'].map((id, i) => po(id, { poDate: d(i + 1) }));
    // 9 arrivals but only 2 open POs: take the last open one, not nothing.
    expect(pickPoForArrival('Ramakrishna', pos, 9)?.id).toBe('02');
  });
});

describe('isSeedMaterial', () => {
  it('accepts seed and blank, rejects by-products', () => {
    expect(isSeedMaterial('TAMARIND SEED')).toBe(true);
    expect(isSeedMaterial(null)).toBe(true);
    expect(isSeedMaterial('')).toBe(true);
    expect(isSeedMaterial('PRE CLEANER DUST')).toBe(false);
    expect(isSeedMaterial('HUSK')).toBe(false);
  });
});

describe('alreadyInspecting', () => {
  it('matches the lorry ignoring spacing, but not rejected inspections', () => {
    expect(alreadyInspecting('AP39 UX 9108', [{ lorryNumber: 'AP39UX9108', status: 'AWAITING_UPLOAD' }])).toBe(true);
    expect(alreadyInspecting('AP39UX9108', [{ lorryNumber: 'AP39UX9108', status: 'REJECTED' }])).toBe(false);
  });
});

describe('shouldRenewLink', () => {
  const now = new Date('2026-12-02T10:00:00Z');
  const past = new Date('2026-12-02T09:00:00Z');
  it('renews an expired, unsubmitted link up to the limit', () => {
    expect(shouldRenewLink({ status: 'AWAITING_UPLOAD', tokenExpiresAt: past, linkRenewals: 0 }, now)).toBe(true);
    expect(shouldRenewLink({ status: 'RESHOOT', tokenExpiresAt: past, linkRenewals: MAX_LINK_RENEWALS - 1 }, now)).toBe(true);
    expect(shouldRenewLink({ status: 'AWAITING_UPLOAD', tokenExpiresAt: past, linkRenewals: MAX_LINK_RENEWALS }, now)).toBe(false);
  });

  it('never renews a submitted inspection or a link still valid', () => {
    expect(shouldRenewLink({ status: 'SUBMITTED', tokenExpiresAt: past, linkRenewals: 0 }, now)).toBe(false);
    expect(shouldRenewLink({ status: 'AWAITING_UPLOAD', tokenExpiresAt: new Date('2026-12-02T11:00:00Z'), linkRenewals: 0 }, now)).toBe(false);
  });
});
