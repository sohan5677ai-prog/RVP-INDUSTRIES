import cron from 'node-cron';
import { logger } from '../lib/logger.js';
import { getGstHubConfig, sessionState } from '../services/gstPortal.service.js';
import { computeBills, digestText, notifyOwners, previousPeriod, runChaser, summarize, sync2a, sync2b } from '../services/gstHub.service.js';

/**
 * GST Hub automations. Each one is OFF until switched on in GST Hub → Settings,
 * because each spends TaxPro credits or sends WhatsApp messages.
 *
 *  - 14th, 10:00 IST: pull last month's GSTR-2B (it is generated on the 14th).
 *  - 5th and 10th, 10:00 IST: pull last month's GSTR-2A, to see who hasn't
 *    filed before the 11th GSTR-1 deadline.
 *  - Mondays, 11:00 IST: WhatsApp chaser to suppliers with missing bills, and
 *    an owner digest (missing bills, hold-back, 180-day rule).
 *
 * The portal needs an OTP login that lasts hours, not days, so a pull that
 * finds no live session tells the owners to log in instead of failing quietly.
 */
async function pull(kind: '2B' | '2A') {
  const cfg = await getGstHubConfig();
  if (kind === '2B' ? !cfg.auto2bEnabled : !cfg.auto2aEnabled) return;
  const period = previousPeriod();
  if (!sessionState(cfg).active) {
    await notifyOwners(
      `GST Hub: login needed for GSTR-${kind}`,
      `Today's automatic GSTR-${kind} download for ${period.slice(0, 2)}/${period.slice(2)} could not run because the GST portal is not logged in. Open GST Hub, log in with the OTP, then press Download GSTR-${kind}.`,
    );
    return;
  }
  try {
    const r = kind === '2B' ? await sync2b(period, 'scheduler') : await sync2a(period, 'scheduler');
    const sum = summarize(await computeBills());
    await notifyOwners(`GST Hub: GSTR-${kind} ${period.slice(0, 2)}/${period.slice(2)} downloaded`, `${r.invoices} supplier invoices. ${digestText(sum)}`);
  } catch (err: any) {
    logger.error(`[gst-hub] scheduled GSTR-${kind} pull failed`, err);
    await notifyOwners(`GST Hub: GSTR-${kind} download failed`, String(err?.message || err).slice(0, 400));
  }
}

async function weekly() {
  const cfg = await getGstHubConfig();
  if (cfg.chaserEnabled) {
    const results = await runChaser({ userName: 'scheduler' });
    const sent = results.filter((r) => r.status === 'SENT').length;
    if (results.length) logger.info(`[gst-hub] chaser: ${sent}/${results.length} supplier reminders sent`);
  }
  const sum = summarize(await computeBills());
  if (sum.missing.count || sum.itcAge.warn || sum.itcAge.over180) {
    await notifyOwners('GST Hub weekly check', digestText(sum));
  }
}

export function registerGstHubCron() {
  if (process.env.NODE_ENV === 'test') return;
  const tz = { timezone: 'Asia/Kolkata' } as const;
  const safe = (name: string, fn: () => Promise<void>) => () =>
    void fn().catch((err) => logger.error(`[gst-hub] ${name} failed`, err));
  cron.schedule('0 10 14 * *', safe('2B pull', () => pull('2B')), tz);
  cron.schedule('0 10 5,10 * *', safe('2A pull', () => pull('2A')), tz);
  cron.schedule('0 11 * * 1', safe('weekly', weekly), tz);
  logger.info('[gst-hub] cron registered (2B on 14th, 2A on 5th/10th, weekly Monday) - each runs only if enabled in GST Hub settings');
}
