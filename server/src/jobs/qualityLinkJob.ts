import cron from 'node-cron';
import { logger } from '../lib/logger.js';
import { MAX_LINK_RENEWALS } from '../lib/qualityAuto.js';
import { catchUpAutoStarts, renewExpiredLinks } from '../services/qualityAuto.service.js';

/**
 * Every 30 min: re-send inspection links that expired without a submission
 * (up to MAX_LINK_RENEWALS times), and open inspections for lorries still on
 * the scale whose PO was entered after they weighed in (catchUpAutoStarts).
 * Render's free server may be asleep; the weighbridge, the Quality page, the
 * bay QR page and PO creation each also trigger these (maybeRenewLinks /
 * maybeCatchUpAutoStarts), so nothing depends on this timer alone.
 */
export function registerQualityLinkCron(): void {
  cron.schedule(
    '*/30 * * * *',
    () => {
      renewExpiredLinks().catch((err) => logger.error('[quality-auto] scheduled renewal failed:', err));
      catchUpAutoStarts().catch((err) => logger.error('[quality-auto] scheduled catch-up failed:', err));
    },
    { timezone: 'Asia/Kolkata' },
  );
  logger.info(`[quality-auto] link renewal every 30 min (up to ${MAX_LINK_RENEWALS} re-sends); auto-start on first weight ${process.env.QUALITY_AUTO_START === 'false' ? 'OFF' : 'ON'}`);
}
