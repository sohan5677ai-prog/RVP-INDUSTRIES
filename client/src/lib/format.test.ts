import { describe, expect, it } from 'vitest';
import { kg, rupees, rupeesShort, toTonnes, toYMD } from './format';

describe('money and weight formatting', () => {
  it('groups digits the Indian way', () => {
    expect(kg(1234567)).toBe('12,34,567 kg');
    expect(rupees(1234567.5)).toBe('₹12,34,567.50');
    expect(rupees('2500')).toBe('₹2,500.00');
  });

  it('shows a dash for a missing value but a real zero as zero', () => {
    expect(kg(null)).toBe('-');
    expect(rupees(undefined)).toBe('-');
    expect(kg(0)).toBe('0 kg');
    expect(rupees(0)).toBe('₹0.00');
  });

  it('shortens to lakhs and crores', () => {
    expect(rupeesShort(100000)).toBe('₹1.00 L');
    expect(rupeesShort(25000000)).toBe('₹2.50 Cr');
    expect(rupeesShort(99999)).toBe('₹99,999');
  });

  it('converts kg to tonnes', () => expect(toTonnes(24500)).toBe(24.5));

  it('keeps a plain date as it is', () => {
    expect(toYMD('2026-12-27')).toBe('2026-12-27');
    expect(toYMD(null)).toBe('');
  });
});
