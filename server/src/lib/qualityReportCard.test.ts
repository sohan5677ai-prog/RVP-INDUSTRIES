import { describe, expect, it } from 'vitest';
import { deductionLabel, escapeXml, renderQualityCard } from './qualityReportCard.js';

describe('deductionLabel', () => {
  it('formats kg, rupees, both, or none', () => {
    expect(deductionLabel(540, 48600)).toBe('540 kg (Rs 48,600)');
    expect(deductionLabel(540, null)).toBe('540 kg');
    expect(deductionLabel(null, 2000)).toBe('Rs 2,000');
    expect(deductionLabel(0, 0)).toBe('None');
  });
});

describe('escapeXml', () => {
  it('neutralises markup in party names', () => {
    expect(escapeXml(`A&B <x> "q" 'a'`)).toBe('A&amp;B &lt;x&gt; &quot;q&quot; &apos;a&apos;');
  });
});

describe('renderQualityCard', () => {
  it('renders a portrait JPEG even with no photos', async () => {
    const buf = await renderQualityCard({
      companyName: 'RVP <INDUSTRIES>', partyName: 'P & Co', lorryNumber: 'AP03 TX 1', poNumber: null,
      dateLabel: 'x', grade: null, score: null, ratings: [{ label: 'Neatness', value: null }],
      totalBags: null, damagedBags: null, wetBags: null, deductionLabel: 'None', photos: [],
    });
    expect(buf[0]).toBe(0xff);
    expect(buf[1]).toBe(0xd8);
  });
});
