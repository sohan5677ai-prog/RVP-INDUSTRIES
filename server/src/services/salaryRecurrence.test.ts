import { describe, it, expect } from 'vitest';
import { duePayDates } from './salaryRecurrence.service.js';
import { istMidnight } from '../lib/istDate.js';

describe('duePayDates', () => {
  const today = istMidnight(2026, 11, 30);

  it('back-fills every month after the cursor up to today', () => {
    const due = duePayDates({ payDay: 1, startDate: istMidnight(2026, 5, 1), generatedThrough: istMidnight(2026, 7, 1) }, today);
    expect(due.map((d) => d.periodKey)).toEqual(['2026-08', '2026-09', '2026-10', '2026-11']);
  });

  it('includes the start month when there is no cursor yet', () => {
    const due = duePayDates({ payDay: 1, startDate: istMidnight(2026, 10, 1), generatedThrough: null }, today);
    expect(due.map((d) => d.periodKey)).toEqual(['2026-10', '2026-11']);
  });

  it('generates nothing until the pay day arrives', () => {
    const due = duePayDates({ payDay: 1, startDate: istMidnight(2026, 12, 1), generatedThrough: null }, today);
    expect(due).toEqual([]);
  });

  it('clamps a 31st pay day to short months', () => {
    const due = duePayDates({ payDay: 31, startDate: istMidnight(2026, 9, 1), generatedThrough: null }, today);
    // November has 30 days, so the 31st lands on 30 Nov - which is "today" here.
    expect(due.map((d) => d.date)).toEqual([istMidnight(2026, 9, 30), istMidnight(2026, 10, 31), istMidnight(2026, 11, 30)]);
  });
});
