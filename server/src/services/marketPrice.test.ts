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

describe('isYes', () => {
  it('accepts a bare confirmation only', () => {
    expect(isYes('YES')).toBe(true);
    expect(isYes(' ok ')).toBe(true);
    expect(isYes('yes send the lorry')).toBe(false);
  });
});
