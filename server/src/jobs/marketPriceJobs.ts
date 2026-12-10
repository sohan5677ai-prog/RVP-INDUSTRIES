import { logger } from '../lib/logger.js';
import { syncLegacyBlackSeedRates } from '../services/marketPrice.service.js';

/**
 * Market-price background jobs: a one-off legacy black-seed rate copy on boot.
 * (The daily WhatsApp reminders and the phase-3 alerts / forecasts / weekly
 * summary were taken out.)
 */
export function registerMarketPriceCron() {
  void syncLegacyBlackSeedRates()
    .then((n) => n && logger.info(`[market-price] copied ${n} black-seed day(s) from the unfixed rate history`))
    .catch((err) => logger.error('[market-price] legacy rate sync failed', err));
}
