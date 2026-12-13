import { describe, expect, it } from 'vitest';
import { ORDER_CLOSED, ORDER_FILLED, arrivalKg, estimateLorries, planOrder, type PoPlan, type PoSlot } from './poBalance.js';

const slot = (n: number, over: Partial<PoSlot> = {}): PoSlot => ({
  id: `po${n}`, serial: n, cancelled: false, closedReason: null, tonnageKg: 25_000, arrivedKg: null, booked: false, ...over,
});

/** 20 POs of 25 t, the first lorries landed with the given weights. */
const order = (count: number, arrivals: number[]) =>
  Array.from({ length: count }, (_, i) => slot(i + 1, { arrivedKg: arrivals[i] ?? null }));

/** Apply a plan the way the service does. */
function apply(slots: PoSlot[], plan: PoPlan): PoSlot[] {
  const size = new Map([...plan.resize, ...plan.reopen].map((r) => [r.id, r.tonnageKg]));
  const reopened = new Set(plan.reopen.map((r) => r.id));
  const out = slots.map((s) => ({
    ...s,
    tonnageKg: size.get(s.id) ?? s.tonnageKg,
    ...(plan.close.includes(s.id) ? { cancelled: true, closedReason: ORDER_FILLED } : {}),
    ...(reopened.has(s.id) ? { cancelled: false, closedReason: null } : {}),
  }));
  plan.add.forEach((tonnageKg, i) => out.push(slot(slots.length + i + 1, { tonnageKg })));
  return out;
}
const live = (slots: PoSlot[]) => slots.filter((s) => !s.cancelled);
const sum = (slots: PoSlot[]) => live(slots).reduce((t, s) => t + s.tonnageKg, 0);

describe('planOrder', () => {
  it('500 t, ten lorries of 33 t: 170 t left on 5 POs, 5 closed', () => {
    const slots = order(20, Array(10).fill(33_000));
    const plan = planOrder(slots, 500_000, true)!;
    expect(plan).toMatchObject({ arrivedKg: 330_000, balanceKg: 170_000, openSlots: 5, askClose: false, add: [] });
    expect(plan.close).toEqual(['po16', 'po17', 'po18', 'po19', 'po20']);
    const after = apply(slots, plan);
    expect(after[10].tonnageKg).toBe(34_000);
    expect(sum(after)).toBe(500_000);
  });

  it('is stable: planning an already planned order changes nothing', () => {
    const slots = order(20, Array(10).fill(33_000));
    const after = apply(slots, planOrder(slots, 500_000, true)!);
    const again = planOrder(after, 500_000, true)!;
    expect([again.resize, again.close, again.reopen, again.add]).toEqual([[], [], [], []]);
  });

  it('an order with no stored total uses the sum of its live POs', () => {
    expect(planOrder(order(20, [33_000]), null, true)).toMatchObject({ orderedKg: 500_000, balanceKg: 467_000 });
  });

  it('lorry by lorry at 33 t never loses a kilo and ends filled', () => {
    let slots = order(20, []);
    for (let i = 0; i < 15; i++) {
      const next = slots.find((s) => !s.cancelled && s.arrivedKg === null)!;
      next.arrivedKg = 33_000;
      const plan = planOrder(slots, 500_000, true)!;
      slots = apply(slots, plan);
      if (i < 14) expect(sum(slots)).toBe(500_000);
    }
    // 495 t in, 5 t left: one slot held, the user is asked.
    expect(planOrder(slots, 500_000, true)).toMatchObject({ balanceKg: 5_000, openSlots: 1, askClose: true });
  });

  it('closes everything once the order is filled or over-delivered', () => {
    for (const last of [34_500, 40_000]) {
      const plan = planOrder(order(4, [33_000, 32_000, last]), 100_000, true)!;
      expect(plan).toMatchObject({ close: ['po4'], openSlots: 0, askClose: false });
    }
  });

  it('adds POs when lighter lorries use up every slot', () => {
    const plan = planOrder(order(20, Array(20).fill(20_000)), 500_000, true)!;
    expect(plan.add).toEqual([20_000, 20_000, 20_000, 20_000, 20_000]);
  });

  it('does not add POs for a small leftover or when not allowed', () => {
    expect(planOrder(order(4, [23_000, 23_000, 23_000, 23_000]), 100_000, true)).toMatchObject({ add: [], askClose: false });
    expect(planOrder(order(4, Array(4).fill(20_000)), 100_000, false)!.add).toEqual([]);
  });

  it('brings a closed slot back when a weight is corrected down', () => {
    const typo = order(4, [330_000]);
    const closed = apply(typo, planOrder(typo, 100_000, true)!);
    expect(live(closed)).toHaveLength(1);
    closed[0].arrivedKg = 33_000;
    const fixed = apply(closed, planOrder(closed, 100_000, true)!);
    expect(live(fixed).map((s) => s.id)).toEqual(['po1', 'po2', 'po3']);
    expect(sum(fixed)).toBe(100_000);
  });

  it('puts the original POs back when the only arrival is deleted', () => {
    const slots = order(4, [50_000]);
    const after = apply(slots, planOrder(slots, 100_000, true)!);
    after[0].arrivedKg = null;
    const back = apply(after, planOrder(after, 100_000, true)!);
    expect(live(back).map((s) => s.tonnageKg)).toEqual([25_000, 25_000, 25_000, 25_000]);
  });

  it('never closes a slot with a lorry on the road', () => {
    const slots = order(4, [50_000, 50_000]);
    slots[3].booked = true;
    expect(planOrder(slots, 100_000, true)).toMatchObject({ close: ['po3'], openSlots: 1 });
  });

  it('leaves slots the user cancelled alone', () => {
    const slots = order(4, [25_000]);
    slots[3].cancelled = true;
    expect(planOrder(slots, 75_000, true)).toMatchObject({ reopen: [], balanceKg: 50_000, openSlots: 2 });
  });

  it('keeps sizes the user typed while they still add up', () => {
    const slots = order(3, [25_000]);
    slots[1].tonnageKg = 20_000;
    slots[2].tonnageKg = 30_000;
    expect(planOrder(slots, 75_000, true)!.resize).toEqual([]);
  });

  it('stays out of an order the user closed', () => {
    const slots = order(4, [25_000]);
    slots[3] = { ...slots[3], cancelled: true, closedReason: ORDER_CLOSED };
    expect(planOrder(slots, 100_000, true)).toBeNull();
  });
});

describe('helpers', () => {
  it('prefers our net, then our kata, then the party papers', () => {
    const si = { rvpKataKg: 0, partyKataKg: 33_100, billingWeightKg: 33_000 };
    expect(arrivalKg(si)).toBe(33_100);
    expect(arrivalKg({ ...si, rvpKataKg: 32_900 })).toBe(32_900);
    expect(arrivalKg({ ...si, rvpKataKg: 32_900, purchase: { netWeightKg: 32_800 } })).toBe(32_800);
  });
  it('one freak small load cannot explode the lorry count', () => {
    expect(estimateLorries(100_000, [500])).toBe(10);
  });
});
