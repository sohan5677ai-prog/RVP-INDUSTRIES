import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { renderQualityReportPdf, type ReportPdfInput } from './qualityReportPdf.js';

const base: Omit<ReportPdfInput, 'photos'> = {
  company: { name: 'RVP INDUSTRIES', address: 'Punganur', gstin: '37AAAAA0000A1Z5', contact: '9999999999' },
  party: { name: 'P & Co', address: 'Chintamani', phone: '9000000000' },
  lorryNumber: 'AP03TX1234', poNumber: null, unloadedLabel: '01-12-2026 06:40 PM', approvedLabel: null,
  grade: 'C', score: 55,
  ratings: [
    { label: 'Neatness', value: 0, higherIsBetter: true },
    { label: 'Holes / Damage', value: 20, higherIsBetter: false },
    { label: 'Dust', value: null, higherIsBetter: false },
  ],
  damagedBags: 3, deductionKg: 120, deductionAmount: 3360, remarks: 'Torn bags near the tail gate.',
  videoCount: 1, galleryUrl: 'https://example.com/qr/x',
};

describe('renderQualityReportPdf', () => {
  it('is a summary page plus one page per four photos, with no stray blank pages', async () => {
    const jpg = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#556677' } }).jpeg().toBuffer();
    for (const [n, pages] of [[0, 1], [1, 2], [4, 2], [5, 3]] as const) {
      const buf = await renderQualityReportPdf({ ...base, photos: Array.from({ length: n }, () => ({ buffer: jpg, label: 'Photos of the load', takenAt: null })) });
      expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
      expect((await PDFDocument.load(buf)).getPageCount()).toBe(pages);
    }
  });
});
