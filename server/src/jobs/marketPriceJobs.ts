import cron from 'node-cron';
import { logger } from '../lib/logger.js';
import { syncLegacyBlackSeedRates } from '../services/marketPrice.service.js';
import { REMINDER_SLOTS, currentSlot, runMarketPriceReminder } from '../services/marketPriceWhatsapp.service.js';

/**
 * Daily market-price reminders at 11:00, 12:00, 13:00 and 14:00 IST. Each slot
 * only sends while today's black-seed or white-pappu price is still missing, so
 * the chasing stops the moment both are in. Gated by WHATSAPP_CRON_ENABLED like
 * every other scheduled WhatsApp job.
 *
 * Render may sleep through a slot, so on boot the slot "now" falls in is sent
 * if it was not already (the reminder row's unique (day, slot) makes it safe).
 */
export function registerMarketPriceCron() {
  void syncLegacyBlackSeedRates()
    .then((n) => n && logger.info(`[market-price] copied ${n} black-seed day(s) from the unfixed rate history`))
    .catch((err) => logger.error('[market-price] legacy rate sync failed', err));

  if (process.env.WHATSAPP_CRON_ENABLED !== 'true') return;

  const run = (slot: number, when: string) =>
    runMarketPriceReminder(slot)
      .then((r) => {
        if (r.status !== 'not-needed' && r.status !== 'already-sent') {
          logger.info(`[market-price] ${when} slot ${slot}: ${r.status}${r.error ? ` - ${r.error}` : ''}`);
        }
      })
      .catch((err) => logger.error(`[market-price] ${when} reminder failed`, err));

  cron.schedule(`0 ${REMINDER_SLOTS.join(',')} * * *`, () => {
    const slot = currentSlot();
    if (slot != null) void run(slot, 'scheduled');
  }, { timezone: 'Asia/Kolkata' });

  const bootSlot = currentSlot();
  if (bootSlot != null) void run(bootSlot, 'boot');
}
