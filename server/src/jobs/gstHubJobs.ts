import cron from 'node-cron';
import { logger } from '../lib/logger.js';
import { clearComputeCache } from '../lib/computeCache.js';
import { GstPortal, getGstHubConfig, sessionState } from '../services/gstPortal.service.js';
import { computeBills, digestText, notifyOwners, previousPeriod, runChaser, summarize, sync2a, sync2b } from '../services/gstHub.service.js';
import { computeSalesCheck, gstr1DigestText, salesSummary, syncGstr1 } from '../services/gstSales.service.js';
import { cashDigestText, compute3b, syncLedger } from '../services/gst3b.service.js';
import { sendNewAlarms } from '../services/gstCompliance.service.js';
import { STATUS_TEXT, buildGstr1, checkGstr1Upload, uploadGstr1 } from '../services/gstr1Upload.service.js';

/**
 * GST Hub automations. Each one is OFF until switched on in GST Hub → Settings,
 * because each spends TaxPro credits or sends WhatsApp messages.
 *
 *  - 14th, 10:00 IST: pull last month's GSTR-2B (it is generated on the 14th).
 *  - 5th and 10th, 10:00 IST: pull last month's GSTR-2A, to see who hasn't
 *    filed before the 11th GSTR-1 deadline.
 *  - Mondays, 11:00 IST: WhatsApp chaser to suppliers with missing bills, and
 *    an owner digest (missing bills, hold-back, 180-day rule).
 *  - 9th, 10:00 IST: GSTR-1 pre-check from the books (free) to the owners,
 *    two days before RVP's own GSTR-1 is due.
 *  - 9th, 10:30 IST: upload last month's GSTR-1 to the portal as a draft
 *    (B2B without e-invoice, B2C, nil, HSN table 12, table 13), then tell the
 *    owners it is ready to file with the EVC. Filing stays on the portal.
 *  - 10th, 10:00 IST: pull last month's GSTR-1 from the portal (~2 credits)
 *    and send the owners what differs from the sales register.
 *  Both GSTR-1 automations follow the one "Automate GSTR-1" switch.
 *  - 15th, 10:00 IST: how much cash must be in the GST cash ledger by the
 *    20th, per IGST/CGST/SGST. Reads the portal balance (1 credit) when the
 *    portal is logged in, otherwise estimates from the books.
 *  - Daily, 09:30 IST: compliance alarms (returns past due and not marked
 *    filed, DRC-01B/01C mismatch triggers, notice reply dates), each sent once.
 *    Free: reads only what is already in the ERP.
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

async function gstr1Check(withPull: boolean) {
  const cfg = await getGstHubConfig();
  if (withPull ? !cfg.autoGstr1Enabled : !cfg.gstr1AlertEnabled) return;
  const period = previousPeriod();
  const label = `${period.slice(0, 2)}/${period.slice(2)}`;
  if (withPull) {
    if (!sessionState(cfg).active) {
      await notifyOwners(
        `GST Hub: login needed for GSTR-1 ${label}`,
        'The automatic GSTR-1 check could not download from the GST portal because it is not logged in. Open GST Hub, log in with the OTP, then press Download GSTR-1 in Sales Check.',
      );
      return;
    }
    try {
      await syncGstr1(period, 'scheduler');
    } catch (err: any) {
      logger.error('[gst-hub] scheduled GSTR-1 pull failed', err);
      await notifyOwners(`GST Hub: GSTR-1 ${label} download failed`, String(err?.message || err).slice(0, 400));
      return;
    }
  }
  const sum = salesSummary(await computeSalesCheck(), period);
  await notifyOwners(`GST Hub: GSTR-1 ${label} check (due 11th)`, gstr1DigestText(sum));
}

/** 9th: put last month's GSTR-1 on the portal so only the EVC filing is left. */
export async function autoUploadGstr1(sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))) {
  const cfg = await getGstHubConfig();
  if (!cfg.autoGstr1Enabled) return;
  const period = previousPeriod();
  const label = `${period.slice(0, 2)}/${period.slice(2)}`;
  if (!sessionState(cfg).active) {
    await notifyOwners(
      `GST Hub: login needed to upload GSTR-1 ${label}`,
      'The automatic GSTR-1 upload could not run because the GST portal is not logged in. Open GST Hub → GST Login & Settings, log in with the OTP, then press Upload to portal in GSTR-1 → Prepare & Upload. It is due on the 11th.',
    );
    return;
  }
  const build = await buildGstr1(period);
  if (build.blockers.length) {
    await notifyOwners(
      `GST Hub: GSTR-1 ${label} not uploaded`,
      `Fix these in the ERP first, then press Upload to portal (due on the 11th): ${build.blockers.slice(0, 5).join(' ')}${build.blockers.length > 5 ? ` …and ${build.blockers.length - 5} more.` : ''}`,
    );
    return;
  }
  try {
    await uploadGstr1(period, 'scheduler');
  } catch (err: any) {
    logger.error('[gst-hub] scheduled GSTR-1 upload failed', err);
    await notifyOwners(`GST Hub: GSTR-1 ${label} upload failed`, String(err?.message || err).slice(0, 400));
    return;
  }
  let st = { status: 'IP', errors: '' };
  for (let i = 0; i < 5 && (st.status === 'IP' || st.status === 'REC'); i++) {
    await sleep(15_000);
    st = await checkGstr1Upload(period, 'scheduler').catch(() => st);
  }
  const c = build.counts;
  const what = `${c.eInvoiced} e-invoiced invoices were already there by themselves; uploaded ${c.b2b} invoices without e-invoice, ${c.cdnr} notes, ${c.b2cs} B2C lines, ${c.hsnB2b + c.hsnB2c} HSN rows (table 12) and table 13.`;
  const verdict =
    st.status === 'P'
      ? 'Saved on the portal. Check it on gst.gov.in and file with the EVC OTP before the 11th.'
      : st.status === 'IP' || st.status === 'REC'
        ? 'The portal is still processing it. Open GSTR-1 → Prepare & Upload and press Check status.'
        : `${STATUS_TEXT[st.status] ?? st.status}: ${st.errors || 'see GSTR-1 → Prepare & Upload'}`;
  await notifyOwners(`GST Hub: GSTR-1 ${label} uploaded`, `${what} ${verdict}`);
}

async function cashForecast() {
  const cfg = await getGstHubConfig();
  if (!cfg.cashAlertEnabled) return;
  const period = previousPeriod();
  if (sessionState(cfg).active) {
    try {
      await syncLedger(period, 'scheduler');
    } catch (err) {
      logger.error('[gst-hub] scheduled ledger read failed', err);
    }
  }
  const x = await compute3b(period);
  if (x.filed) return; // already filed: no cash reminder
  await notifyOwners(`GST Hub: cash for GSTR-3B ${period.slice(0, 2)}/${period.slice(2)}`, cashDigestText(x));
}

async function complianceAlarms() {
  const cfg = await getGstHubConfig();
  if (!cfg.noticeAlertEnabled) return;
  await sendNewAlarms();
}

/**
 * Keep the GST portal login alive. GSTN issues 6-hour tokens; the portal's
 * "Manage API Access" duration (up to 30 days) is how long they may be renewed
 * without a new OTP. When under RENEW_WINDOW_MIN is left, renew. Once the
 * portal duration is over the renewal is refused, and the owners are told to
 * log in again just before the session actually ends.
 */
const RENEW_WINDOW_MIN = 40;
const RENEW_TICK_MIN = 10;
let renewing = false;
let warnedToken: string | null = null;

export async function autoRenewSession(now = Date.now()) {
  if (renewing) return;
  const cfg = await getGstHubConfig();
  const s = sessionState(cfg);
  if (!s.active || !s.expiresAt) return;
  const minsLeft = (new Date(s.expiresAt).getTime() - now) / 60_000;
  if (minsLeft > RENEW_WINDOW_MIN) return;
  renewing = true;
  try {
    const r = await GstPortal.refresh('auto-renew');
    logger.info(`[gst-hub] portal session renewed until ${r.expiresAt}`);
  } catch (err: any) {
    logger.warn(`[gst-hub] portal session renewal failed (${Math.round(minsLeft)} min left): ${err?.message || err}`);
    // Retry on later ticks; warn once, on the last tick before it lapses.
    const token = cfg.authToken ?? '';
    if (minsLeft <= RENEW_TICK_MIN + 6 && warnedToken !== token) {
      warnedToken = token;
      await notifyOwners(
        'GST Hub: portal login ending',
        `The ERP could not renew the GST portal login (${err?.message || 'unknown error'}). It ends in about ${Math.max(1, Math.round(minsLeft))} minutes. If the API access period set on gst.gov.in (My Profile → Manage API Access) is over, switch it on again there, then log in with a new OTP in GST Hub → GST Login & Settings.`,
      );
    }
  } finally {
    renewing = false;
  }
}

/**
 * Only one server may renew: a renewal swaps the token, so a second server
 * renewing the same token would fail or log the other out. Production (Render)
 * renews; a local dev server pointed at the same database does not, unless
 * GST_AUTO_RENEW=true.
 */
export function autoRenewOn() {
  const flag = (process.env.GST_AUTO_RENEW || '').toLowerCase();
  if (flag) return flag === 'true';
  return process.env.NODE_ENV === 'production';
}

export function registerGstHubCron() {
  if (process.env.NODE_ENV === 'test') return;
  const tz = { timezone: 'Asia/Kolkata' } as const;
  // Jobs write without an HTTP request, so they clear the report cache themselves.
  const safe = (name: string, fn: () => Promise<void>) => () =>
    void fn()
      .catch((err) => logger.error(`[gst-hub] ${name} failed`, err))
      .finally(clearComputeCache);
  cron.schedule('0 10 14 * *', safe('2B pull', () => pull('2B')), tz);
  cron.schedule('0 10 5,10 * *', safe('2A pull', () => pull('2A')), tz);
  cron.schedule('0 11 * * 1', safe('weekly', weekly), tz);
  cron.schedule('0 10 9 * *', safe('GSTR-1 pre-check', () => gstr1Check(false)), tz);
  cron.schedule('30 10 9 * *', safe('GSTR-1 upload', () => autoUploadGstr1()), tz);
  cron.schedule('0 10 10 * *', safe('GSTR-1 pull', () => gstr1Check(true)), tz);
  cron.schedule('0 10 15 * *', safe('3B cash forecast', cashForecast), tz);
  cron.schedule('30 9 * * *', safe('compliance alarms', complianceAlarms), tz);
  if (autoRenewOn()) cron.schedule(`*/${RENEW_TICK_MIN} * * * *`, safe('session renew', () => autoRenewSession()), tz);
  logger.info(`[gst-hub] cron registered (2B on 14th, 2A on 5th/10th, GSTR-1 check+upload on 9th, pull on 10th, 3B cash on 15th, compliance alarms daily 09:30, weekly Monday${autoRenewOn() ? ', portal session auto-renew every 10 min' : ''}) - each runs only if enabled in GST Hub settings`);
}
