import cron from 'node-cron';
import { logger } from '../lib/logger.js';
import { syncLegacyBlackSeedRates } from '../services/marketPrice.service.js';
import { seedDefaultAlerts } from '../services/marketAlert.service.js';
import { runForecastJob } from '../services/marketForecast.service.js';
import { runWeeklyDigest } from '../services/marketDigest.service.js';

/**
 * Market-price background jobs: a legacy black-seed rate copy and default alerts
 * on boot, nightly forecast scoring, and the weekly summary (gated by
 * WHATSAPP_CRON_ENABLED like every other scheduled WhatsApp job).
 */
export function registerMarketPriceCron() {
  void syncLegacyBlackSeedRates()
    .then((n) => n && logger.info(`[market-price] copied ${n} black-seed day(s) from the unfixed rate history`))
    .catch((err) => logger.error('[market-price] legacy rate sync failed', err));

  void seedDefaultAlerts().catch((err) => logger.error('[market-alert] default alerts failed', err));

  // Forecasts: nightly at 00:40 IST, and once on boot (Render may sleep through
  // it). Scoring + storing only - it sends nothing, so it is not gated.
  const forecastRun = (when: string) =>
    runForecastJob().catch((err) => logger.error(`[market-forecast] ${when} run failed`, err));
  cron.schedule('40 0 * * *', () => void forecastRun('nightly'), { timezone: 'Asia/Kolkata' });
  void forecastRun('boot');

  if (process.env.WHATSAPP_CRON_ENABLED !== 'true') return;

  // Weekly summary: Monday 09:30 IST, with a boot catch-up later on Monday.
  const digest = (when: string) =>
    runWeeklyDigest()
      .then((r) => r.status !== 'already-sent' && logger.info(`[market-digest] ${when}: ${r.status}`))
      .catch((err) => logger.error(`[market-digest] ${when} failed`, err));
  cron.schedule('30 9 * * 1', () => void digest('scheduled'), { timezone: 'Asia/Kolkata' });
  const nowIst = new Date(Date.now() + 5.5 * 3600_000);
  if (nowIst.getUTCDay() === 1 && nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes() >= 9 * 60 + 30) void digest('boot');
}
