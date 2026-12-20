/**
 * The hourly chain check reads only new rows between daily full walks. What
 * matters is that this saves the reads without going blind: new rows are still
 * verified, a known break is not forgotten, and a full walk still comes round.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GENESIS_HASH, hashRow, type StoredRow } from '../lib/auditChain.js';

const NOW = new Date('2026-12-20T06:00:00.000Z');
let rows: StoredRow[] = [];
let anchor: { createdAt: Date; newValues: unknown } | null = null;
const read: number[] = [];

vi.mock('../lib/prisma.js', () => ({
  registerAuditHooks: vi.fn(),
  prisma: {
    auditLog: {
      findFirst: async () => anchor,
      findMany: async (a: { where: { seq: { gt: bigint } }; take: number }) => {
        const out = rows.filter((r) => BigInt(r.seq) > a.where.seq.gt).slice(0, a.take);
        read.push(...out.map((r) => Number(r.seq)));
        return out;
      },
    },
  },
}));

const { fullCheckDetail, verifyAuditChain, verifyRecentAuditChain } = await import('./audit.service.js');

function build(count: number): StoredRow[] {
  const out: StoredRow[] = [];
  let prevHash = GENESIS_HASH;
  for (let i = 1; i <= count; i++) {
    const r = { seq: BigInt(i), action: 'payment.update', newValues: { amount: i }, createdAt: NOW };
    const hash = hashRow(r, prevHash);
    out.push({ ...r, hash, prevHash });
    prevHash = hash;
  }
  return out;
}

/** Record a full walk over the first `n` rows, `hours` ago. */
async function walked(n: number, hours: number) {
  const all = rows;
  rows = all.slice(0, n);
  anchor = {
    createdAt: new Date(NOW.getTime() - hours * 3600_000),
    newValues: fullCheckDetail(await verifyAuditChain()),
  };
  rows = all;
  read.length = 0;
}

beforeEach(() => {
  rows = build(10);
  anchor = null;
  read.length = 0;
});

describe('verifyRecentAuditChain', () => {
  it('walks everything when no full walk is on record', async () => {
    const r = await verifyRecentAuditChain(NOW);
    expect(r).toMatchObject({ full: true, failureCount: 0 });
    expect(read).toHaveLength(10);
  });

  it('reads only the rows added since the last full walk', async () => {
    await walked(7, 5);
    const r = await verifyRecentAuditChain(NOW);
    expect(r).toMatchObject({ full: false, failureCount: 0 });
    expect(read).toEqual([8, 9, 10]);
  });

  it('catches an altered new row', async () => {
    await walked(7, 5);
    rows[8] = { ...rows[8], newValues: { amount: 999 } };
    expect((await verifyRecentAuditChain(NOW)).failureCount).toBe(1);
  });

  it('catches the first new row being deleted', async () => {
    await walked(7, 5);
    rows.splice(7, 1);
    expect((await verifyRecentAuditChain(NOW)).failureCount).toBeGreaterThan(0);
  });

  it('walks in full again after a day, catching an altered old row', async () => {
    await walked(7, 24);
    rows[2] = { ...rows[2], newValues: { amount: 999 } };
    expect(await verifyRecentAuditChain(NOW)).toMatchObject({ full: true, failureCount: 1 });
  });

  it('keeps reporting a break the full walk found, until a full walk clears it', async () => {
    const good = rows[2];
    rows[2] = { ...good, newValues: { amount: 999 } };
    await walked(7, 5);
    expect(await verifyRecentAuditChain(NOW)).toMatchObject({ full: false, failureCount: 1 });
    rows[2] = good;
    expect(await verifyRecentAuditChain(NOW, true)).toMatchObject({ full: true, failureCount: 0 });
  });

  it('does not trust a record from the future or one without a position', async () => {
    await walked(7, -5);
    expect((await verifyRecentAuditChain(NOW)).full).toBe(true);
    anchor = { createdAt: NOW, newValues: { full: true, ok: true, checked: 7, failures: 0 } };
    expect((await verifyRecentAuditChain(NOW)).full).toBe(true);
  });
});
