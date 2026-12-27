import { afterEach, describe, expect, it, vi } from 'vitest';

const write = vi.fn();
vi.mock('../lib/prisma.js', () => ({ prisma: { consolidatedEwb: { create: write }, deliveryChallan: { update: write } } }));
vi.mock('../controllers/settings.controller.js', () => ({
  getCompanyProfileRow: vi.fn(async () => ({ gstin: '37AABCR1234F1Z5', taxproSandbox: false })),
}));
const { TaxproService } = await import('./taxpro.service.js');

describe('TaxPro without credentials, outside the test suite', () => {
  afterEach(() => vi.unstubAllEnvs());
  const gstin = '29AABCT1332L1ZA';
  const cases: [string, () => Promise<unknown>][] = [
    ['consolidated EWB', () => TaxproService.generateConsolidatedEwb({ vehicleNo: 'AP03TA1234', fromPlace: 'Punganur', fromState: 37, ewbNumbers: ['331000000001'] } as any)],
    ['filing status', () => TaxproService.getTaxpayerFiling(gstin)],
    ['GSTIN lookup', () => TaxproService.lookupGstin(gstin)],
    ['live IRN', () => TaxproService.getLiveIRN('abc')],
    ['cancel EWB', () => TaxproService.cancelEwbNumber('331000000001', '1', '')],
    ['GSTR-2B', () => TaxproService.fetchGstr2b('082026')],
  ];
  it.each(cases)('%s refuses instead of inventing an answer', async (_name, run) => {
    vi.stubEnv('NODE_ENV', 'production');
    await expect(run()).rejects.toMatchObject({ status: 400 });
    expect(write).not.toHaveBeenCalled();
  });
});
