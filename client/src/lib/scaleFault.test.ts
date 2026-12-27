import { describe, expect, it } from 'vitest';
import { createFaultTracker, detectScaleFault } from './scaleFault';

describe('scale fault detection', () => {
  it('leaves a normal weight alone', () => {
    expect(detectScaleFault('  24560 kg')).toBeNull();
    expect(detectScaleFault('')).toBeNull();
    expect(detectScaleFault(null)).toBeNull();
  });

  it('names the fault the indicator shows', () => {
    expect(detectScaleFault('NO DLC')).toBe('NO DLC');
    expect(detectScaleFault('NO DLS')).toBe('NO DLS');
    expect(detectScaleFault('OVERLOAD')).toBe('OVERLOAD');
  });

  it('waits for a second bad frame before raising a fault, and to clear it', () => {
    const tracker = createFaultTracker();
    expect(tracker.push('NO DLC')).toBeNull();
    expect(tracker.push('NO DLC')).toBe('NO DLC');
    expect(tracker.push(null)).toBe('NO DLC');
    expect(tracker.push(null)).toBeNull();
  });

  it('ignores a single glitch between good frames', () => {
    const tracker = createFaultTracker();
    tracker.push('OVERLOAD');
    tracker.push(null);
    expect(tracker.push('OVERLOAD')).toBeNull();
  });
});
