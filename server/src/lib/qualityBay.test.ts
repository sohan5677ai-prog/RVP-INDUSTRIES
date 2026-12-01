import { beforeAll, describe, expect, it } from 'vitest';
import { BAY_TOKEN_TTL_MS, bayKey, bayKeyMatches, mintBayToken, verifyBayToken } from './qualityBay.js';

beforeAll(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-bay-tokens';
  delete process.env.QUALITY_BAY_KEY;
});

const ID = 'cmx4pnb8t0001s8l4g6c5nk9f';

describe('bay tokens', () => {
  it('round-trips for its inspection and expires after 12 h', () => {
    const now = Date.UTC(2026, 11, 2, 6, 0, 0);
    const tok = mintBayToken(ID, now);
    expect(verifyBayToken(tok, now)).toEqual({ ok: true, inspectionId: ID });
    expect(verifyBayToken(tok, now + BAY_TOKEN_TTL_MS + 1000)).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects a token edited to point at another inspection or to live longer', () => {
    const tok = mintBayToken(ID);
    const [, , exp, sig] = tok.split('.');
    expect(verifyBayToken(`b.cmx4aaaaaaaaaaaaaaaaaaaaa.${exp}.${sig}`).ok).toBe(false);
    expect(verifyBayToken(`b.${ID}.${Number(exp) + 86400}.${sig}`).ok).toBe(false);
    expect(verifyBayToken('b.nonsense').ok).toBe(false);
  });
});

describe('bay key', () => {
  it('matches only itself', () => {
    expect(bayKey()).toHaveLength(24);
    expect(bayKeyMatches(bayKey())).toBe(true);
    expect(bayKeyMatches(bayKey().slice(0, -1) + 'x')).toBe(false);
    expect(bayKeyMatches('short')).toBe(false);
  });

  it('uses QUALITY_BAY_KEY when set (rotation)', () => {
    process.env.QUALITY_BAY_KEY = 'printed-bay-key-2026-12';
    expect(bayKey()).toBe('printed-bay-key-2026-12');
    delete process.env.QUALITY_BAY_KEY;
  });
});
