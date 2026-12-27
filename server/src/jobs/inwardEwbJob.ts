import cron from 'node-cron';
import { logger } from '../lib/logger.js';
import { inwardEwbSyncEnabled, runInwardEwbSync } from '../services/inwardEwb.service.js';

/**
 * Pull suppliers' inward e-way bills for lorry autofill at the kata.
 * 00:30 IST is the first moment NIC lists yesterday's bills; 06:00, 12:00 and
 * 18:00 retry (and catch Part-B vehicles filled in late). Each run skips what
 * is already fresh, so the extra runs cost credits only when there is work.
 * Off with INWARD_EWB_SYNC=false.
 */
export function registerInwardEwbCron(): void {
  if (!inwardEwbSyncEnabled()) {
    logger.info('[inward-ewb] sync OFF (INWARD_EWB_SYNC=false)');
    return;
  }
  const run = () => {
    runInwardEwbSync().catch((err) => logger.error('[inward-ewb] scheduled sync failed:', err));
  };
  cron.schedule('30 0 * * *', run, { timezone: 'Asia/Kolkata' });
  cron.schedule('0 6,12,18 * * *', run, { timezone: 'Asia/Kolkata' });
  // Catch up on boot: the free server may have slept through 00:30.
  setTimeout(run, 60_000);
  logger.info('[inward-ewb] sync at 00:30, 06:00, 12:00, 18:00 IST');
}
