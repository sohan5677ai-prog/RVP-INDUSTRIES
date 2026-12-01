import cron from 'node-cron';
import { logger } from '../lib/logger.js';
import { MAX_LINK_RENEWALS } from '../lib/qualityAuto.js';
import { renewExpiredLinks } from '../services/qualityAuto.service.js';

/**
 * Every 30 min: re-send inspection links that expired without a submission
 * (up to MAX_LINK_RENEWALS times). Render's free server may be asleep; the
 * weighbridge, the Quality page and the bay QR page each also trigger a
 * catch-up (maybeRenewLinks), so nothing depends on this timer alone.
 */
export function registerQualityLinkCron(): void {
  cron.schedule(
    '*/30 * * * *',
    () => {
      renewExpiredLinks().catch((err) => logger.error('[quality-auto] scheduled renewal failed:', err));
    },
    { timezone: 'Asia/Kolkata' },
  );
  logger.info(`[quality-auto] link renewal every 30 min (up to ${MAX_LINK_RENEWALS} re-sends); auto-start on first weight ${process.env.QUALITY_AUTO_START === 'false' ? 'OFF' : 'ON'}`);
}
