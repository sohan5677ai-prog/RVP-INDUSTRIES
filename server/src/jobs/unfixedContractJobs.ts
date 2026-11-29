import cron from 'node-cron';
import { logger } from '../lib/logger.js';
import { runUnfixedDeadlineAutoFix } from '../controllers/unfixedContract.controller.js';

/**
 * Nightly deadline auto-fix for unfixed-price contracts. At 00:20 IST the
 * previous day's deadlines are over; any contract the party never fixed is
 * fixed at the market rate entered on its deadline day (see
 * runUnfixedDeadlineAutoFix for what blocks it).
 *
 * Not gated by WHATSAPP_CRON_ENABLED - it books the price difference, which
 * must happen whether or not messages are going out. The sweep is idempotent,
 * so it also runs once on boot: Render may have slept through 00:20.
 */
export function registerUnfixedContractCron() {
  const run = (when: string) =>
    runUnfixedDeadlineAutoFix()
      .then((r) => {
        if (r.fixed.length) logger.info(`[unfixed] ${when}: auto-fixed ${r.fixed.join(', ')}`);
        if (r.blocked.length) {
          logger.warn(`[unfixed] ${when}: ${r.blocked.length} past-deadline contract(s) need a manual fix - ${r.blocked.map((b) => `${b.contractNo}: ${b.reason}`).join(' | ')}`);
        }
      })
      .catch((err) => logger.error(`[unfixed] ${when} deadline auto-fix failed:`, err));

  cron.schedule('20 0 * * *', () => void run('nightly'), { timezone: 'Asia/Kolkata' });
  void run('boot');
}
