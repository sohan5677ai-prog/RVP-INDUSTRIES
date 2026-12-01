import cron from 'node-cron';
import { logger } from '../lib/logger.js';
import { RETENTION_ENABLED, retentionDays, runQualityRetention } from '../services/qualityRetention.service.js';

/**
 * 03:55 IST nightly quality-media retention - after the 03:40 invoice-bucket
 * prune so the two never list storage at the same time. On Render's free
 * instance the server may be asleep at 03:55; the Quality page then triggers a
 * catch-up run (maybeRunQualityRetention), so nothing depends on this firing.
 */
export function registerQualityRetentionCron(): void {
  const { videoDays, photoDays } = retentionDays();
  if (!RETENTION_ENABLED) {
    logger.info('[quality-retention] disabled (QUALITY_RETENTION_ENABLED=false)');
    return;
  }
  cron.schedule(
    '55 3 * * *',
    () => {
      runQualityRetention().catch((err) => logger.error('[quality-retention] nightly run failed:', err));
    },
    { timezone: 'Asia/Kolkata' },
  );
  logger.info(`[quality-retention] scheduled 03:55 IST; videos kept ${videoDays}d, full photos ${photoDays}d (thumbnails and report cards kept)`);
}
