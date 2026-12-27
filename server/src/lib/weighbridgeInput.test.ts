import type { Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import { checkWeighbridgeInput } from './weighbridgeInput.js';

function run(body: unknown): { error?: { message: string }; body: unknown } {
  const req = { body } as Request;
  let error: { message: string } | undefined;
  checkWeighbridgeInput(req, {} as Response, (e?: unknown) => {
    error = e as { message: string } | undefined;
  });
  return { error, body: req.body };
}

describe('weighbridge input check', () => {
  it('lets through what the screens send', () => {
    const { error } = run({
      vehicleNumber: 'AP39UX9108', partyName: null, partyMobile: '', material: 'HUSK',
      firstWeightKg: 11710, secondWeightKg: '32270', netWeightKg: '', isStorageTransfer: false,
      snapCam1: 'data:image/jpeg;base64,' + 'A'.repeat(500_000), somethingNew: { a: 1 },
    });
    expect(error).toBeUndefined();
  });

  it('lets through a scale reading while the indicator shows a fault', () => {
    const { error } = run({
      liveWeight: null, isStable: false, rawText: 'NO DLC', port: 'COM4', isConnected: true, fault: 'NO DLC', error: null,
    });
    expect(error).toBeUndefined();
  });

  it('turns a number typed into a text box into text', () => {
    expect(run({ remarks: 42 }).body).toEqual({ remarks: '42' });
  });

  it('ignores camera frames and empty requests', () => {
    expect(run(Buffer.from('jpeg')).error).toBeUndefined();
    expect(run(undefined).error).toBeUndefined();
  });

  it.each([
    [{ vehicleNumber: { $ne: '' } }, /must be text/],
    [{ firstWeightKg: 'heavy' }, /must be a number/],
    [{ firstWeightKg: [100] }, /must be a number/],
    [{ remarks: 'x'.repeat(5000) }, /too long/],
    [[1, 2], /Invalid request/],
  ])('refuses %o', (body, message) => {
    expect(run(body).error?.message).toMatch(message);
  });
});
