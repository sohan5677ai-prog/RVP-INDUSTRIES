import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));

const { parsePriceReply, isYes } = await import('./marketPrice.service.js');

describe('parsePriceReply', () => {
  it('reads the short form', () => {
    expect(parsePriceReply('BS 92.5 WP 128')?.prices).toEqual({ BLACK_SEED: 92.5, WHITE_PAPPU: 128 });
  });

  it('reads full names, separators and rupee marks', () => {
    expect(parsePriceReply('Black seed - ₹92.50, White pappu: Rs 128')?.prices).toEqual({ BLACK_SEED: 92.5, WHITE_PAPPU: 128 });
    expect(parsePriceReply('*pappu* 131')?.prices).toEqual({ WHITE_PAPPU: 131 });
    expect(parsePriceReply('b.s 90')?.prices).toEqual({ BLACK_SEED: 90 });
  });

  it('reads a per-quintal figure as per kg and says so', () => {
    const r = parsePriceReply('BS 9250');
    expect(r?.prices).toEqual({ BLACK_SEED: 92.5 });
    expect(r?.perQuintal).toEqual(['BLACK_SEED']);
  });

  it('ignores lorry bookings and ordinary chat', () => {
    expect(parsePriceReply('Black seed 30 ton lorry KA01AB1234')).toBeNull();
    expect(parsePriceReply('seed 25 MT')).toBeNull();
    expect(parsePriceReply('send 2 bags of seed tomorrow')).toBeNull();
    expect(parsePriceReply('APPROVE TN28BF7423 24850')).toBeNull();
    expect(parsePriceReply('hello')).toBeNull();
  });

  it('refuses a message with stray numbers it cannot place', () => {
    expect(parsePriceReply('BS 92 call me at 3')).toBeNull();
  });
});

describe('parsePriceReply with destinations', () => {
  const DESTS = ['Surat', 'Barshi', 'Barshi - 1', 'Silvassa', 'Silvassa - 1', 'Nagar', 'Ahilyanagar'];

  it('reads the ex-factory rate plus quoted destinations', () => {
    const r = parsePriceReply('WP 48 BARSHI 49.5 surat: 51', DESTS);
    expect(r?.prices).toEqual({ WHITE_PAPPU: 48 });
    expect(r?.quotes).toEqual({ Barshi: 49.5, Surat: 51 });
  });

  it('keeps numbered variants apart from the base name', () => {
    expect(parsePriceReply('WP 48 Barshi-1 49 Barshi 50', DESTS)?.quotes).toEqual({ 'Barshi - 1': 49, Barshi: 50 });
    expect(parsePriceReply('pappu 48 ahilyanagar 50 nagar 49', DESTS)?.quotes).toEqual({ Ahilyanagar: 50, Nagar: 49 });
  });

  it('accepts black seed with pappu quotes in one message', () => {
    const r = parsePriceReply('BS 38 WP 48 Silvassa 51', DESTS);
    expect(r?.prices).toEqual({ BLACK_SEED: 38, WHITE_PAPPU: 48 });
    expect(r?.quotes).toEqual({ Silvassa: 51 });
  });

  it('never reads a destination without the word pappu', () => {
    expect(parsePriceReply('Surat 28', DESTS)).toBeNull();
    expect(parsePriceReply('BS 38 Surat 51', DESTS)).toBeNull();
  });
});

describe('isSameAsYesterday', () => {
  it('accepts the quick-reply button and short forms only', async () => {
    const { isSameAsYesterday } = await import('./marketPrice.service.js');
    expect(isSameAsYesterday('Same as yesterday')).toBe(true);
    expect(isSameAsYesterday('SAME')).toBe(true);
    expect(isSameAsYesterday('no change')).toBe(true);
    expect(isSameAsYesterday('same lorry tomorrow')).toBe(false);
    expect(parsePriceReply('Same as yesterday')).toBeNull();
  });
});

describe('isYes', () => {
  it('accepts a bare confirmation only', () => {
    expect(isYes('YES')).toBe(true);
    expect(isYes(' ok ')).toBe(true);
    expect(isYes('yes send the lorry')).toBe(false);
  });
});
