import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { LedgerService } from './ledger.service.js';
import { istCalendar, istMidnight, daysInMonth } from '../lib/istDate.js';

/**
 * Monthly auto-salaries (Expenses → Storage Maintenance → Salaries).
 *
 * Each SalaryRecurrence posts one SALARY StorageMaintenanceExpense per month on
 * its `payDay`, through the same linked-Payment path a hand-entered salary uses,
 * so it reaches the ledger, P&L and husk pool with no extra wiring.
 *
 * Cursor-driven exactly like subscriptionExpense.service: only months whose pay
 * date is after `generatedThrough` (and on/before today, IST) are created, so a
 * deleted month stays deleted. A start date in the past back-fills every month
 * from there to today on the first run.
 */

export function istToday(now: Date = new Date()): Date {
  const { year, month, day } = istCalendar(now);
  return istMidnight(year, month, day);
}

/** Pay dates owed: strictly after the cursor (or from startDate) up to today. */
export function duePayDates(
  cfg: { payDay: number; startDate: Date; generatedThrough: Date | null },
  today: Date,
): { date: Date; periodKey: string }[] {
  const floor = cfg.generatedThrough ?? new Date(cfg.startDate.getTime() - 1);
  const out: { date: Date; periodKey: string }[] = [];
  let { year, month } = istCalendar(floor);
  const to = istCalendar(today);
  for (let guard = 0; guard < 600; guard++) {
    const date = istMidnight(year, month, Math.min(cfg.payDay, daysInMonth(year, month)));
    if (date > today) break;
    if (date > floor) out.push({ date, periodKey: `${year}-${String(month).padStart(2, '0')}` });
    month++;
    if (month > 12) { month = 1; year++; }
    if (year > to.year + 1) break;
  }
  return out;
}

/**
 * Create every auto-salary that has come due. Runs from the daily cron, on boot,
 * and lazily whenever the Salaries list is read (Render may have slept through
 * the 1st). Pass `onlyId` to catch up a single recurrence right after it's saved.
 * Returns the number of salary rows created.
 */
export async function ensureSalaryCharges(now: Date = new Date(), onlyId?: string): Promise<number> {
  const today = istToday(now);
  const recurrences = await prisma.salaryRecurrence.findMany({
    where: { enabled: true, ...(onlyId ? { id: onlyId } : {}) },
  });
  let created = 0;

  for (const cfg of recurrences) {
    for (const { date, periodKey } of duePayDates(cfg, today)) {
      try {
        const made = await prisma.$transaction(async (tx) => {
          // Serialise concurrent runs (cron vs. boot vs. page load) per recurrence,
          // then re-check the cursor: if another run already posted this month, skip.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'salary:' + cfg.id}))`;
          const fresh = await tx.salaryRecurrence.findUnique({ where: { id: cfg.id } });
          if (!fresh || !fresh.enabled || (fresh.generatedThrough && fresh.generatedThrough >= date)) return false;
          const row = await tx.storageMaintenanceExpense.create({
            data: {
              date,
              kind: 'SALARY',
              label: cfg.employee,
              amount: cfg.amount,
              note: cfg.note,
              recurrenceId: cfg.id,
              periodKey,
            },
          });
          await LedgerService.recordLinkedPayment(tx, {
            date,
            amount: Number(cfg.amount),
            type: 'STORAGE_SALARY',
            payee: cfg.employee,
            description: cfg.note ?? `Salary ${periodKey}`,
            refKey: `STORAGEEXP-${row.id}`,
          });
          // Same transaction: a salary row and the cursor saying it exists never disagree.
          await tx.salaryRecurrence.update({ where: { id: cfg.id }, data: { generatedThrough: date } });
          return true;
        });
        if (made) created++;
      } catch (e) {
        logger.error(`[salary] failed to generate ${cfg.employee} ${periodKey}:`, e);
        break; // cursor stays put; next run retries this month
      }
    }
  }
  return created;
}
