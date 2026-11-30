import type { MarketCommodity } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import {
  normalizeWhatsAppNumber,
  resolveAlertRecipients,
  resolveOwnerNumber,
  sendSessionTextMessage,
  sendWhatsAppTemplate,
  templateId,
  fmtDateTime,
} from './whatsapp.service.js';
import {
  COMMODITY_LABEL,
  SANITY_LIMIT_PCT,
  fmtRate,
  isSameAsYesterday,
  isYes,
  missingCommodities,
  parsePriceReply,
  pctChange,
  previousPrice,
  saveMarketPrice,
  todayIst,
} from './marketPrice.service.js';
import { istHour24 } from '../lib/istDate.js';
import { destinationLanes, destinationRatesFor, saveDestinationQuote } from './pappuDestination.service.js';
import { freightDestinationKey } from '../lib/transportFreight.js';
import { insightLines } from './marketInsights.service.js';

/**
 * The WhatsApp side of daily market prices:
 *  - the 11/12/1/2 o'clock reminder to the internal members until both prices are in;
 *  - reading their reply ("BS 92.5 WP 128") straight into the price table.
 */

/** IST hours a reminder goes out at. The last one also reaches the owner. */
export const REMINDER_SLOTS = [11, 12, 13, 14] as const;
const LAST_SLOT = REMINDER_SLOTS[REMINDER_SLOTS.length - 1];

const slotLabel = (h: number) => `${h > 12 ? h - 12 : h}:00 ${h >= 12 ? 'PM' : 'AM'}`;

/** dd-MMM-yyyy for a yyyy-mm-dd key. */
function fmtDayKey(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${String(d).padStart(2, '0')}-${months[m - 1]}-${y}`;
}

async function isInternalSender(from: string): Promise<boolean> {
  const digits = from.replace(/\D/g, '').slice(-10);
  if (digits.length < 10) return false;
  const pool = [...(await resolveAlertRecipients()), await resolveOwnerNumber(), process.env.WHATSAPP_TEST_NUMBER ?? null];
  return pool.some((p) => p && p.replace(/\D/g, '').slice(-10) === digits);
}

/** Who the reminder goes to: the alert members, plus the owner on the last slot. */
async function reminderRecipients(slot: number): Promise<string[]> {
  const list = await resolveAlertRecipients();
  if (slot >= LAST_SLOT) {
    const owner = normalizeWhatsAppNumber(await resolveOwnerNumber());
    if (owner && !list.includes(owner)) list.push(owner);
  }
  return list;
}

export interface ReminderResult {
  day: string;
  slot: number;
  status: 'sent' | 'not-needed' | 'already-sent' | 'failed' | 'no-recipients';
  missing: string[];
  recipients: number;
  error?: string;
}

/**
 * Send one reminder slot for today if any price is still missing. The slot is
 * claimed in MarketPriceReminder BEFORE sending, so the boot catch-up and the
 * cron firing together can never double-send. `force` re-sends a slot (manual
 * "Remind now" from the page) under a separate slot number.
 */
export async function runMarketPriceReminder(slot: number, opts: { force?: boolean } = {}): Promise<ReminderResult> {
  const day = todayIst();
  const missing = await missingCommodities(day);
  const missingLabels = missing.map((c) => COMMODITY_LABEL[c]);
  if (!missing.length) return { day, slot, status: 'not-needed', missing: [], recipients: 0 };

  // A manual send uses slot 100+n so it never blocks a scheduled one.
  let claimSlot = slot;
  if (opts.force) {
    const manual = await prisma.marketPriceReminder.count({ where: { day, slot: { gte: 100 } } });
    claimSlot = 100 + manual;
  }
  const recipients = await reminderRecipients(slot);
  if (!recipients.length) return { day, slot, status: 'no-recipients', missing: missingLabels, recipients: 0 };

  let claim;
  try {
    claim = await prisma.marketPriceReminder.create({
      data: { day, slot: claimSlot, missing: missingLabels.join(', '), recipients: recipients.length, ok: false },
    });
  } catch {
    return { day, slot, status: 'already-sent', missing: missingLabels, recipients: 0 };
  }

  const scheduledIndex = REMINDER_SLOTS.indexOf(slot as (typeof REMINDER_SLOTS)[number]);
  const attempt = opts.force ? 'Manual reminder' : `Reminder ${scheduledIndex + 1} of ${REMINDER_SLOTS.length}`;
  const missingText = missingLabels.join(' & ');
  const useOwn = Boolean(templateId('MARKET_PRICE_REMINDER'));
  const [lastBs, lastWp] = await Promise.all([previousPrice('BLACK_SEED', day), previousPrice('WHITE_PAPPU', day)]);
  const lastText = (p: { day: string; rate: number } | null) => (p ? `${fmtRate(p.rate)} on ${fmtDayKey(p.day).slice(0, 6)}` : 'not recorded yet');
  const nextSlot = opts.force ? REMINDER_SLOTS.find((h) => h > istHour24(new Date())) : REMINDER_SLOTS.find((h) => h > slot);
  const nextText = nextSlot != null ? `${slotLabel(nextSlot)} if still pending` : 'none today - this is the last one';
  // Template variables cannot carry line breaks, so the fallback is one line.
  const fallbackText =
    `${attempt}: today's (${fmtDayKey(day)}) market price for ${missingText} is not entered yet. ` +
    `Last: black seed ${lastText(lastBs)}, white pappu ex-factory ${lastText(lastWp)}. ` +
    `Reply with e.g. BS 28.50 WP 46.25 (rupees per kg; add e.g. BARSHI 47.50 to quote a destination), reply SAME if nothing changed, or enter it in the ERP under Market Prices. ` +
    `Next reminder: ${nextText}.`;

  const viaAlertTemplate = (to: string) =>
    sendWhatsAppTemplate({
      templateKey: 'INBOUND_MESSAGE',
      to,
      variables: ['RVP Market Price Reminder', fmtDateTime(new Date()), fallbackText],
      relatedType: 'MARKET_PRICE_REMINDER',
      relatedId: claim.id,
    });
  const results = await Promise.all(
    recipients.map(async (to) => {
      if (!useOwn) return viaAlertTemplate(to);
      const own = await sendWhatsAppTemplate({
        templateKey: 'MARKET_PRICE_REMINDER',
        to,
        // Order must match the `mpprice` template (docs/whatsapp-market-price-template.md).
        variables: [fmtDayKey(day), attempt, missingText, lastText(lastBs), lastText(lastWp), nextText],
        relatedType: 'MARKET_PRICE_REMINDER',
        relatedId: claim.id,
      });
      // Not approved yet (or rejected/paused by Meta): the reminder still goes out.
      return own.ok || own.skipped ? own : viaAlertTemplate(to);
    })
  );
  const ok = results.some((r) => r.ok);
  const error = ok ? undefined : results.find((r) => r.error)?.error ?? 'Send failed';
  await prisma.marketPriceReminder.update({ where: { id: claim.id }, data: { ok, error: error ?? null } });
  logger.info(`[market-price] ${day} slot ${claimSlot}: ${ok ? 'sent' : `failed (${error})`} - missing ${missingText}`);
  return { day, slot, status: ok ? 'sent' : 'failed', missing: missingLabels, recipients: recipients.length, error };
}

/**
 * Send one internal message (alert, weekly summary) to every alert member on
 * the approved inbound-alert template. Template variables cannot carry line
 * breaks, so the text is flattened to one line and capped at 900 characters.
 */
export async function sendInternalNotice(args: { title: string; text: string; relatedType: string; relatedId?: string }) {
  const recipients = await resolveAlertRecipients();
  if (!recipients.length) return { ok: false, sent: 0, error: 'No alert recipients configured' };
  let body = args.text.replace(/\s*\n+\s*/g, ' · ').replace(/\s{2,}/g, ' ').trim();
  if (body.length > 900) body = `${body.slice(0, 897)}...`;
  const results = await Promise.all(
    recipients.map((to) =>
      sendWhatsAppTemplate({
        templateKey: 'INBOUND_MESSAGE',
        to,
        variables: [args.title, fmtDateTime(new Date()), body],
        relatedType: args.relatedType,
        relatedId: args.relatedId,
      })
    )
  );
  const sent = results.filter((r) => r.ok).length;
  return { ok: sent > 0, sent, error: sent ? undefined : results.find((r) => r.error)?.error ?? 'Send failed' };
}

/** The scheduled slot "now" falls in, or null outside the reminder window. */
export function currentSlot(now = new Date()): number | null {
  const h = istHour24(now);
  if (h < REMINDER_SLOTS[0]) return null;
  // After the last slot the day's reminders are over - a late boot sends nothing.
  if (h > LAST_SLOT) return null;
  return h;
}

/**
 * Handle an inbound WhatsApp message as a price reply. Returns true when it was
 * one (or a YES to a held price), so the other inbound handlers skip it.
 */
export async function processMarketPriceReply(log: { id: string; from: string | null; text: string | null }): Promise<boolean> {
  const from = log.from;
  const text = (log.text ?? '').trim();
  if (!from || !text) return false;

  const day = todayIst();

  if (isYes(text)) {
    const pending = await prisma.marketPrice.findMany({ where: { day, status: 'PENDING' } });
    if (!pending.length) return false;
    if (!(await isInternalSender(from))) return false;
    for (const p of pending) {
      await saveMarketPrice({
        commodity: p.commodity,
        day,
        rate: Number(p.rate),
        source: 'WHATSAPP',
        by: p.enteredBy,
        phone: from,
        note: `Confirmed by ${from.slice(-10)}`,
      });
    }
    const lines = pending.map((p) => `${COMMODITY_LABEL[p.commodity]}: ${fmtRate(Number(p.rate))}`).join('\n');
    await reply(from, `✅ Confirmed today's price:\n${lines}${await stillMissingLine(day)}`);
    return true;
  }

  // "Same as yesterday" quick-reply button (or typing SAME): carry the last
  // recorded rate forward for whatever is still missing today.
  if (isSameAsYesterday(text)) {
    if (!(await isInternalSender(from))) return false;
    const missing = await missingCommodities(day);
    if (!missing.length) {
      await reply(from, `✅ Both of today's prices are already in - nothing to copy.`);
      return true;
    }
    const lines: string[] = [];
    for (const commodity of missing) {
      const prev = await previousPrice(commodity, day);
      if (!prev) {
        lines.push(`${COMMODITY_LABEL[commodity]}: no earlier rate to copy - please send it, e.g. ${commodity === 'BLACK_SEED' ? 'BS 28.50' : 'WP 46.25'}`);
        continue;
      }
      await saveMarketPrice({ commodity, day, rate: prev.rate, source: 'WHATSAPP', by: from.slice(-10), phone: from, note: `Same as ${prev.day}` });
      lines.push(`${COMMODITY_LABEL[commodity]}: ${fmtRate(prev.rate)} (same as ${fmtDayKey(prev.day).slice(0, 6)})`);
    }
    await reply(from, `✅ Saved today's market price:\n${lines.join('\n')}${await stillMissingLine(day)}`);
    return true;
  }

  // Lane names plus the old spellings people still type; each folds onto its lane.
  const lanes = new Map((await destinationLanes()).map((l) => [l.key, l.name]));
  const destNames = [...lanes.values(), 'Ahmednagar', 'Nagar', 'Sahada'];
  const parsed = parsePriceReply(text, destNames);
  if (!parsed) return false;
  if (!(await isInternalSender(from))) return false;

  const quotes: Record<string, number> = {};
  for (const [typed, rate] of Object.entries(parsed.quotes)) {
    const destination = lanes.get(freightDestinationKey(typed));
    if (destination) quotes[destination] = rate;
  }
  parsed.quotes = quotes;
  for (const [destination, rate] of Object.entries(quotes)) {
    await saveDestinationQuote({ day, destination, rate, source: 'WHATSAPP', by: from.slice(-10) });
  }

  const saved: string[] = [];
  const held: string[] = [];
  for (const [commodity, rate] of Object.entries(parsed.prices) as Array<[MarketCommodity, number]>) {
    const prev = await previousPrice(commodity, day);
    const move = prev ? pctChange(prev.rate, rate) : 0;
    const suspicious = prev != null && Math.abs(move) > SANITY_LIMIT_PCT;
    const quintal = parsed.perQuintal.includes(commodity) ? ' (read as ₹/quintal ÷ 100)' : '';
    await saveMarketPrice({
      commodity,
      day,
      rate,
      source: 'WHATSAPP',
      status: suspicious ? 'PENDING' : 'CONFIRMED',
      by: from.slice(-10),
      phone: from,
      note: log.id ? `WhatsApp log ${log.id}` : null,
    });
    const vs = prev ? ` (${move >= 0 ? '+' : ''}${move.toFixed(1)}% vs ${fmtRate(prev.rate)})` : '';
    if (suspicious) held.push(`${COMMODITY_LABEL[commodity]}: ${fmtRate(rate)}${quintal}${vs}`);
    else saved.push(`${COMMODITY_LABEL[commodity]}: ${fmtRate(rate)}${quintal}${vs}`);
  }

  let msg = '';
  if (saved.length) msg += `✅ Saved today's market price:\n${saved.join('\n')}`;
  const quoted = Object.entries(parsed.quotes);
  if (quoted.length && !saved.length && !held.length) {
    msg += `✅ Saved quoted pappu rate(s): ${quoted.map(([d, r]) => `${d} ${fmtRate(r)}`).join(', ')}`;
  }
  if (held.length) {
    msg += `${msg ? '\n\n' : ''}⚠️ Moved more than ${SANITY_LIMIT_PCT}% from the last price, so held:\n${held.join('\n')}\nReply *YES* to confirm, or send the corrected price.`;
  }
  if (parsed.prices.WHITE_PAPPU != null || quoted.length) msg += await destinationLines(day);
  if (saved.length) {
    try {
      msg += await insightLines();
    } catch (err) {
      logger.error('[market-price] could not add insight lines to the reply', err);
    }
  }
  msg += await stillMissingLine(day);
  await reply(from, msg.trim());
  return true;
}

/**
 * Today's pappu rate for each destination we actually sell to, best net-back
 * first, so the team can spot a wrong one and see where to send the next lorry.
 */
async function destinationLines(day: string): Promise<string> {
  const { exFactory, rates } = await destinationRatesFor(day);
  const active = rates.filter((r) => r.rate != null && (r.orders > 0 || r.kind === 'QUOTED'));
  if (!active.length) return '';
  active.sort((a, b) => (b.netBack ?? 0) - (a.netBack ?? 0));
  const lines = active.map((r, i) => `${i === 0 ? '⭐ ' : ''}${r.destination}: ${fmtRate(r.rate!)}${r.kind === 'QUOTED' ? ' (quoted)' : ''}`);
  const head = exFactory != null ? `\n\n📍 Pappu by destination (ex-factory ${fmtRate(exFactory)}):` : `\n\n📍 Pappu quoted:`;
  return `${head}\n${lines.join('\n')}\n⭐ = best after freight`;
}

async function stillMissingLine(day: string): Promise<string> {
  const missing = await missingCommodities(day);
  return missing.length ? `\n\nStill needed today: ${missing.map((c) => COMMODITY_LABEL[c]).join(' & ')}.` : '';
}

async function reply(to: string, text: string) {
  try {
    await sendSessionTextMessage({ to, text, relatedType: 'MARKET_PRICE_REPLY' });
  } catch (err) {
    logger.error('[market-price] could not send the reply', err);
  }
}
