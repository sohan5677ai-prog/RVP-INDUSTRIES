import { describe, expect, it } from 'vitest';
import { isPurgeable } from './qualityRetention.service.js';

const now = new Date('2026-12-01T00:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
const cfg = { videoDays: 30, photoDays: 90 };
const m = (over: Partial<Parameters<typeof isPurgeable>[0]> = {}) => ({
  kind: 'VIDEO' as const, createdAt: daysAgo(31), purgedAt: null, uploaded: true,
  inspection: { status: 'SENT_TO_PARTY', keepMedia: false }, ...over,
});

describe('isPurgeable', () => {
  it('removes videos after 30 days and photos after 90', () => {
    expect(isPurgeable(m(), now, cfg)).toBe(true);
    expect(isPurgeable(m({ createdAt: daysAgo(29) }), now, cfg)).toBe(false);
    expect(isPurgeable(m({ kind: 'PHOTO', createdAt: daysAgo(60) }), now, cfg)).toBe(false);
    expect(isPurgeable(m({ kind: 'PHOTO', createdAt: daysAgo(91) }), now, cfg)).toBe(true);
  });

  it('never touches unfinished inspections or a dispute hold', () => {
    for (const status of ['AWAITING_UPLOAD', 'RESHOOT', 'SUBMITTED']) {
      expect(isPurgeable(m({ createdAt: daysAgo(400), inspection: { status, keepMedia: false } }), now, cfg)).toBe(false);
    }
    expect(isPurgeable(m({ createdAt: daysAgo(400), inspection: { status: 'APPROVED', keepMedia: true } }), now, cfg)).toBe(false);
  });

  it('skips already-purged and never-confirmed files', () => {
    expect(isPurgeable(m({ purgedAt: daysAgo(1) }), now, cfg)).toBe(false);
    expect(isPurgeable(m({ uploaded: false }), now, cfg)).toBe(false);
  });
});
