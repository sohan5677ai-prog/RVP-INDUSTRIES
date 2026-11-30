import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('./stockEngine.js', () => ({ computeUnifiedStockEngine: vi.fn() }));
vi.mock('../controllers/loan.controller.js', () => ({ getCurrentLoanRate: vi.fn() }));
vi.mock('../controllers/unfixedContract.controller.js', () => ({ openContractsForExposure: vi.fn() }));

const { pappuCostPerKg, crushMarginPerKg, crushValuePerSeedKg } = await import('./marketInsights.service.js');

const A = { outTurn: 0.6, huskYield: 0.25, processingPerKg: 2.5, huskPrice: 12 };

describe('crushing maths (Order Planner rule)', () => {
  it('costs pappu as (seed + processing − husk credit) ÷ out-turn', () => {
    // (28 + 2.5 − 0.25 × 12) / 0.6 = 27.5 / 0.6
    expect(pappuCostPerKg(28, A)).toBeCloseTo(45.8333, 3);
  });

  it('margin is pappu price minus that cost', () => {
    expect(crushMarginPerKg(28, 46, A)).toBeCloseTo(0.1667, 3);
    expect(crushMarginPerKg(30, 46, A)).toBeLessThan(0);
  });

  it('crush value per kg seed is consistent with the margin', () => {
    // Value of 1 kg seed crushed minus its price = margin × out-turn.
    expect(crushValuePerSeedKg(46, A) - 28).toBeCloseTo(crushMarginPerKg(28, 46, A) * 0.6, 6);
  });
});
