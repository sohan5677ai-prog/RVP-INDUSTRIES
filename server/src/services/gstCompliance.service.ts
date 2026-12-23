import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { istCalendar, istEndOfDay, istMidnight } from '../lib/istDate.js';
import { GstPortal, GstPortalError, getGstHubConfig, sessionState } from './gstPortal.service.js';
import { GST_WATCH_PERIOD, fyOf, notifyOwners, periodKey, periodOf, previousPeriod } from './gstHub.service.js';
import {
  GST_START_PERIOD,
  compute3b,
  erpRange,
  gstr3bDueDate,
  itcFrom2b,
  latestPull,
  parse3b,
  periodsBetween,
  total,
  type Heads,
} from './gst3b.service.js';
import { gstr9DueDate, yearEndRisks } from './gstYearEnd.service.js';
import { ledgerPeriodResolver } from './gstPortalSummary.service.js';

/**
 * GST Hub, phase D: compliance.
 *
 *  - Filing calendar: every month of the FY with GSTR-1 / GSTR-3B filed or
 *    not and the tax paid or not, and a running late-fee + interest meter for
 *    anything past its due date that is not marked filed. Filed status comes
 *    from the portal's return tracker (1 credit a year), a 3B approval marked
 *    filed, or a hand mark.
 *  - Notice alarms: the GST taxpayer API cannot read notices (the notice APIs
 *    are for tax officers), so the Hub warns about what *triggers* the
 *    automatic notices instead - a return not filed (GSTR-3A), 3B tax lower
 *    than GSTR-1 (DRC-01B, rule 88C), 3B credit higher than GSTR-2B (DRC-01C,
 *    rule 88D) - and keeps a register of notices received with reply dates.
 *  - Portal vs books: the portal's liability, credit and cash ledgers next to
 *    the ERP's own accounts (20220 GST payable, 12040 input tax credit).
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const zero = (): Heads => ({ igst: 0, cgst: 0, sgst: 0 });
const DAY = 86_400_000;
const DIFF_THRESHOLD = 100;
/** Rules 88C / 88D: the portal's automatic notice fires above ₹25 lakh and 20%. */
const NOTICE_AMOUNT = 25_00_000;
const NOTICE_PCT = 0.2;

export type ReturnType_ = 'GSTR1' | 'GSTR3B' | 'GSTR9';

// ── Periods ─────────────────────────────────────────────────────────────────

/** The 12 return periods of a FY ("2026-27" → 042026 … 032027). */
export function fyPeriods(fy: string): string[] {
  const start = Number(fy.slice(0, 4));
  return periodsBetween(`04${start}`, `03${start + 1}`);
}

export function validFy(raw: unknown, now = new Date()): string {
  if (raw === undefined || raw === '') return fyOf(now);
  const s = String(raw);
  if (!/^\d{4}-\d{2}$/.test(s) || (Number(s.slice(0, 4)) + 1) % 100 !== Number(s.slice(5))) {
    throw new GstPortalError('Financial year must look like 2026-27.');
  }
  return s;
}

/** GSTR-1 (monthly filer) is due on the 11th of the next month. */
export function gstr1DueFor(period: string): Date {
  return istEndOfDay(Number(period.slice(2)), Number(period.slice(0, 2)) + 1, 11);
}

export function dueFor(rt: ReturnType_, period: string): Date {
  if (rt === 'GSTR9') {
    const y = Number(period.slice(2));
    return gstr9DueDate(`${y - 1}-${String(y % 100).padStart(2, '0')}`);
  }
  return rt === 'GSTR1' ? gstr1DueFor(period) : gstr3bDueDate(period);
}

/**
 * Late fee per return: ₹50 a day (₹25 CGST + ₹25 SGST), ₹20 for a nil
 * return, capped by aggregate turnover (notification 19/2021 and 20/2021).
 */
export function lateFee(daysLate: number, opts: { nil: boolean; turnover: number }): number {
  if (daysLate <= 0) return 0;
  if (opts.nil) return Math.min(daysLate * 20, 500);
  const cap = opts.turnover <= 1.5e7 ? 2000 : opts.turnover <= 5e7 ? 5000 : 10000;
  return Math.min(daysLate * 50, cap);
}

/** 18% a year on the tax paid late in cash (section 50). */
export function lateInterest(cash: number, daysLate: number): number {
  return daysLate > 0 ? r2((cash * 0.18 * daysLate) / 365) : 0;
}

const daysBetween = (from: Date, to: Date) => Math.max(0, Math.ceil((to.getTime() - from.getTime()) / DAY));

/** "dd-mm-yyyy" or "dd/mm/yyyy" (the portal's date style) → IST midnight. */
export function portalDate(s: unknown): Date | null {
  const m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(String(s ?? '').trim());
  return m ? istMidnight(Number(m[3]), Number(m[2]), Number(m[1])) : null;
}

const label = (p: string) => new Date(Number(p.slice(2)), Number(p.slice(0, 2)) - 1, 1).toLocaleString('en-IN', { month: 'short', year: 'numeric' });
const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

// ── Filed marks ─────────────────────────────────────────────────────────────

export async function markFiled(rt: ReturnType_, period: string, opts: { filedOn?: Date | null; arn?: string | null; source?: string }, userName?: string | null) {
  const filedOn = opts.filedOn ?? new Date();
  if (filedOn.getTime() > Date.now() + DAY) throw new GstPortalError('The filing date cannot be in the future.');
  const data = { filedOn, arn: opts.arn?.trim() || null, source: opts.source ?? 'MANUAL', markedBy: userName ?? null };
  return prisma.gstFilingStatus.upsert({ where: { returnType_period: { returnType: rt, period } }, create: { returnType: rt, period, ...data }, update: data });
}

export async function unmarkFiled(rt: ReturnType_, period: string) {
  await prisma.gstFilingStatus.deleteMany({ where: { returnType: rt, period } });
  return { ok: true };
}

/** The portal's own record of RVP's filings for a FY (1 credit). LIVE results are saved as filed marks. */
export async function syncTracker(fy: string, userName?: string | null) {
  const r = await GstPortal.trackOwnReturns(fy, userName);
  const list: any[] = Array.isArray(r.data?.EFiledlist) ? r.data.EFiledlist : Array.isArray(r.data?.efiledlist) ? r.data.efiledlist : [];
  const filings = list
    .map((f) => ({
      returnType: String(f.rtntype || f.ret_typ || '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
      period: String(f.ret_prd || ''),
      filedOn: portalDate(f.dof),
      arn: f.arn ? String(f.arn) : null,
      status: String(f.status ?? 'Filed'),
    }))
    .filter((f) => (f.returnType === 'GSTR1' || f.returnType === 'GSTR3B') && /^\d{6}$/.test(f.period) && f.filedOn && /filed/i.test(f.status));
  if (r.mode === 'LIVE') {
    for (const f of filings) await markFiled(f.returnType as ReturnType_, f.period, { filedOn: f.filedOn, arn: f.arn, source: 'PORTAL' }, userName);
    await prisma.gstReturnPull.create({ data: { returnType: 'TRACK', section: 'RETTRACK', period: `04${fy.slice(0, 4)}`, docCount: filings.length, payload: filings as any, pulledBy: userName ?? null } });
  }
  return { mode: r.mode, saved: r.mode === 'LIVE', fy, filings };
}

// ── Calendar + notice alarms ────────────────────────────────────────────────

export type FilingState = 'FILED' | 'FILED_LATE' | 'NOT_DUE' | 'UNCONFIRMED';

export interface ReturnCell {
  due: string;
  state: FilingState;
  filedOn: string | null;
  arn: string | null;
  source: string | null;
  daysLate: number;
  lateFee: number;
}

export interface CalendarMonth {
  period: string;
  label: string;
  gstr1: ReturnCell;
  gstr3b: ReturnCell;
  /** Cash part of the month's 3B, from the books' month-by-month set-off. */
  cash: number;
  liability: number;
  paid: 'PAID' | 'NOTHING_DUE' | 'UNPAID' | 'NOT_DUE' | 'IN_PROGRESS';
  interest: number;
}

export interface Risk {
  key: string;
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  form: string;
  period: string | null;
  title: string;
  detail: string;
  action: string;
}

export function cellFor(rt: ReturnType_, period: string, mark: { filedOn: Date; arn: string | null; source: string } | undefined, now: Date, fee: { nil: boolean; turnover: number }): ReturnCell {
  const due = dueFor(rt, period);
  if (mark) {
    const daysLate = daysBetween(due, mark.filedOn);
    return { due: due.toISOString(), state: daysLate > 0 ? 'FILED_LATE' : 'FILED', filedOn: mark.filedOn.toISOString(), arn: mark.arn, source: mark.source, daysLate, lateFee: lateFee(daysLate, fee) };
  }
  if (now <= due) return { due: due.toISOString(), state: 'NOT_DUE', filedOn: null, arn: null, source: null, daysLate: 0, lateFee: 0 };
  const daysLate = daysBetween(due, now);
  return { due: due.toISOString(), state: 'UNCONFIRMED', filedOn: null, arn: null, source: null, daysLate, lateFee: lateFee(daysLate, fee) };
}

/** Rules 88C / 88D test: a gap above ₹25 lakh *and* above 20% draws the automatic notice. */
export function noticeGap(higher: number, lower: number) {
  const gap = r2(higher - lower);
  const pct = higher > 0 ? gap / higher : 0;
  return { gap, pct, triggers: gap > NOTICE_AMOUNT && pct > NOTICE_PCT, worthNoting: gap > DIFF_THRESHOLD };
}

export async function complianceOverview(fy: string, now = new Date()) {
  const current = periodOf(now);
  const fyMonths = fyPeriods(fy).filter((p) => periodKey(p) >= periodKey(GST_START_PERIOD) && periodKey(p) <= periodKey(current));
  // The calendar and alarms watch from November 2026; turnover (late-fee slab) still counts the whole year.
  const months = fyMonths.filter((p) => periodKey(p) >= periodKey(GST_WATCH_PERIOD));
  const cfg = await getGstHubConfig();
  if (months.length === 0) {
    return { fy, months: [], meter: { lateFee: 0, interest: 0, total: 0, returns: 0 }, risks: [] as Risk[], notices: await openNotices(), session: sessionState(cfg), trackerAt: null, turnover: 0 };
  }

  // One 3B computation for the last month gives every earlier month's cash
  // from the same month-by-month set-off the 3B tab uses.
  const lastDone = [...months].reverse().find((p) => periodKey(p) <= periodKey(previousPeriod(now)));
  const rangeP = erpRange(months[months.length - 1]);
  const cashBy = new Map<string, { cash: number; liability: number }>();
  if (lastDone) {
    const x = await compute3b(lastDone, now, { range: rangeP, lite: true });
    for (const h of x.history) cashBy.set(h.period, { cash: h.cash, liability: h.liability });
    cashBy.set(lastDone, { cash: x.forecast.cashTotal, liability: total(x.forecast.liability) });
  }
  const range = await rangeP;
  const turnover = fyMonths.reduce((s, p) => s + range.get(p).taxable, 0);

  const [marks, approvals, tracker] = await Promise.all([
    prisma.gstFilingStatus.findMany({ where: { period: { in: months } } }),
    prisma.gstr3bApproval.findMany({ where: { period: { in: months }, status: 'FILED' } }),
    latestPull('TRACK', 'RETTRACK', `04${fy.slice(0, 4)}`),
  ]);
  const markOf = (rt: ReturnType_, p: string) => {
    const m = marks.find((x) => x.returnType === rt && x.period === p);
    if (m) return { filedOn: m.filedOn, arn: m.arn, source: m.source };
    if (rt === 'GSTR3B') {
      const a = approvals.find((x) => x.period === p && x.filedAt);
      if (a) return { filedOn: a.filedAt!, arn: a.arn, source: 'APPROVAL' };
    }
    return undefined;
  };

  const calendar: CalendarMonth[] = months.map((p) => {
    const money = cashBy.get(p) ?? { cash: 0, liability: total(range.get(p).liability) };
    const nil3b = money.liability === 0;
    const nil1 = range.get(p).taxable === 0;
    const gstr1 = cellFor('GSTR1', p, markOf('GSTR1', p), now, { nil: nil1, turnover });
    const gstr3b = cellFor('GSTR3B', p, markOf('GSTR3B', p), now, { nil: nil3b, turnover });
    const running = periodKey(p) > periodKey(previousPeriod(now)); // the month is not over: its 3B money isn't known yet
    const paid: CalendarMonth['paid'] =
      gstr3b.state === 'FILED' || gstr3b.state === 'FILED_LATE' ? 'PAID' : running ? 'IN_PROGRESS' : money.cash <= 0 ? 'NOTHING_DUE' : gstr3b.state === 'NOT_DUE' ? 'NOT_DUE' : 'UNPAID';
    const interest = gstr3b.state === 'UNCONFIRMED' || gstr3b.state === 'FILED_LATE' ? lateInterest(money.cash, gstr3b.daysLate) : 0;
    return { period: p, label: label(p), gstr1, gstr3b, cash: money.cash, liability: money.liability, paid, interest };
  });

  // Running meter: only what is still open (past due and not marked filed).
  const open = calendar.flatMap((m) => [m.gstr1, m.gstr3b].filter((c) => c.state === 'UNCONFIRMED').map((c) => ({ m, c })));
  const meterFee = open.reduce((s, x) => s + x.c.lateFee, 0);
  const meterInterest = calendar.filter((m) => m.gstr3b.state === 'UNCONFIRMED').reduce((s, m) => s + m.interest, 0);

  const notices = await openNotices();
  const risks: Risk[] = [...(await filingRisks(calendar)), ...noticeRisks(notices, now), ...(await yearEndRisks(now))];
  risks.sort((a, b) => ['HIGH', 'MEDIUM', 'LOW'].indexOf(a.severity) - ['HIGH', 'MEDIUM', 'LOW'].indexOf(b.severity));

  return {
    fy,
    months: calendar,
    meter: { lateFee: r2(meterFee), interest: r2(meterInterest), total: r2(meterFee + meterInterest), returns: open.length },
    risks,
    notices,
    session: sessionState(cfg),
    trackerAt: tracker?.createdAt.toISOString() ?? null,
    turnover: r2(turnover),
  };
}

export type Compliance = Awaited<ReturnType<typeof complianceOverview>>;

/** Alarms from the filing calendar and the stored portal 3B / 2B figures. */
async function filingRisks(calendar: CalendarMonth[]): Promise<Risk[]> {
  const out: Risk[] = [];
  for (const m of calendar) {
    for (const [rt, cell] of [['GSTR1', m.gstr1], ['GSTR3B', m.gstr3b]] as const) {
      if (cell.state !== 'UNCONFIRMED') continue;
      const name = rt === 'GSTR1' ? 'GSTR-1' : 'GSTR-3B';
      const cost = rt === 'GSTR3B' && m.interest > 0 ? `Late fee so far ${inr(cell.lateFee)}, interest ${inr(m.interest)}.` : `Late fee so far ${inr(cell.lateFee)}.`;
      if (cell.daysLate >= 15) {
        out.push({
          key: `GSTR3A:${rt}:${m.period}`,
          severity: 'HIGH',
          form: 'GSTR-3A',
          period: m.period,
          title: `${name} ${m.label} not marked filed, ${cell.daysLate} days past due`,
          detail: `If it really is not filed, the portal sends a GSTR-3A non-filer notice once a return is 15 days late, and the officer can then assess the tax without RVP's figures (section 62). ${cost}`,
          action: 'File it today, or if it is already filed, mark it filed here (or press "Check filings on portal").',
        });
      } else {
        out.push({
          key: `LATE:${rt}:${m.period}`,
          severity: 'MEDIUM',
          form: 'Late',
          period: m.period,
          title: `${name} ${m.label} is ${cell.daysLate} day(s) past due`,
          detail: `A GSTR-3A notice follows at 15 days late. ${cost}`,
          action: 'File it, or mark it filed here if it already is.',
        });
      }
    }
    // The two automatic mismatch notices only bite once the 3B is filed, and
    // only the portal's own figures count.
    if (m.gstr3b.state !== 'FILED' && m.gstr3b.state !== 'FILED_LATE') continue;
    const [autoliab, retsum] = await Promise.all([latestPull('GSTR3B', 'AUTOLIAB', m.period), latestPull('GSTR3B', 'RETSUM', m.period)]); // only months with a filed 3B reach here
    const filed = (retsum?.payload as any)?.parsed as ReturnType<typeof parse3b> | undefined;
    const gstr1 = (autoliab?.payload as any)?.parsed as ReturnType<typeof parse3b> | undefined;
    if (filed?.liability && gstr1?.liability) {
      const g = noticeGap(total(gstr1.liability), total(filed.liability));
      if (g.worthNoting) {
        out.push({
          key: `DRC01B:${m.period}`,
          severity: g.triggers ? 'HIGH' : 'LOW',
          form: 'DRC-01B',
          period: m.period,
          title: `${m.label}: tax in GSTR-1 is ${inr(g.gap)} more than tax paid in 3B`,
          detail: g.triggers
            ? `That is over ₹25 lakh and ${Math.round(g.pct * 100)}% of the GSTR-1 tax, which draws an automatic DRC-01B notice (rule 88C). Until it is answered, the next GSTR-1 cannot be filed.`
            : 'Below the ₹25 lakh / 20% notice line, but the gap shows up again in the annual return (GSTR-9).',
          action: 'Pay the difference with DRC-03 (with interest) or keep the reason ready (e.g. a credit note issued later).',
        });
      }
    }
    if (filed?.itc) {
      const itc2b = await itcFrom2b(m.period);
      if (itc2b) {
        const g = noticeGap(total(filed.itc), total(itc2b));
        if (g.worthNoting) {
          out.push({
            key: `DRC01C:${m.period}`,
            severity: g.triggers ? 'HIGH' : 'LOW',
            form: 'DRC-01C',
            period: m.period,
            title: `${m.label}: credit claimed in 3B is ${inr(g.gap)} more than GSTR-2B`,
            detail: g.triggers
              ? `That is over ₹25 lakh and ${Math.round(g.pct * 100)}%, which draws an automatic DRC-01C notice (rule 88D). Until it is answered, the next GSTR-1 cannot be filed.`
              : 'Below the ₹25 lakh / 20% notice line. Extra credit over 2B is still not allowed and can be questioned later.',
            action: 'Reverse the extra credit in the next 3B, or keep the supplier bills ready to show they filed late.',
          });
        }
      }
    }
  }
  return out;
}

// ── Notice register ─────────────────────────────────────────────────────────

export const NOTICE_FORMS = ['GSTR-3A', 'ASMT-10', 'DRC-01', 'DRC-01A', 'DRC-01B', 'DRC-01C', 'REG-03', 'REG-17', 'ADT-01', 'OTHER'] as const;

async function openNotices() {
  return prisma.gstNotice.findMany({ orderBy: [{ status: 'asc' }, { replyBy: 'asc' }, { issuedOn: 'desc' }] });
}

export function noticeRisks(notices: { id: string; formType: string; refNo: string | null; replyBy: Date | null; status: string; description: string }[], now: Date): Risk[] {
  const out: Risk[] = [];
  const today = istCalendar(now);
  const todayStart = istMidnight(today.year, today.month, today.day).getTime();
  for (const n of notices) {
    if (n.status !== 'OPEN') continue;
    const name = `${n.formType}${n.refNo ? ` ${n.refNo}` : ''}`;
    if (!n.replyBy) {
      out.push({ key: `NOTICE:${n.id}:nodate`, severity: 'LOW', form: n.formType, period: null, title: `${name}: no reply date entered`, detail: n.description, action: 'Add the reply date from the notice so the Hub can remind you.' });
      continue;
    }
    const r = istCalendar(n.replyBy);
    const days = Math.round((istMidnight(r.year, r.month, r.day).getTime() - todayStart) / DAY);
    if (days > 7) continue;
    const bucket = days < 0 ? 'over' : days <= 1 ? 'd1' : days <= 3 ? 'd3' : 'd7';
    out.push({
      key: `NOTICE:${n.id}:${bucket}`,
      severity: days <= 3 ? 'HIGH' : 'MEDIUM',
      form: n.formType,
      period: null,
      title: days < 0 ? `${name}: reply was due ${-days} day(s) ago` : days === 0 ? `${name}: reply due today` : `${name}: reply due in ${days} day(s)`,
      detail: n.description,
      action: days < 0 ? 'Reply now, or ask the officer for more time on the portal.' : 'Prepare the reply with your CA.',
    });
  }
  return out;
}

function noticeData(body: any, partial: boolean) {
  const out: any = {};
  const date = (v: unknown, field: string) => {
    if (v === null || v === '') return null;
    const d = new Date(String(v));
    if (Number.isNaN(d.getTime())) throw new GstPortalError(`${field} is not a valid date.`);
    return d;
  };
  if (!partial || body.formType !== undefined) {
    const f = String(body.formType ?? '').trim().toUpperCase();
    if (!f) throw new GstPortalError('Choose the notice form (e.g. ASMT-10).');
    out.formType = f.slice(0, 20);
  }
  if (!partial || body.description !== undefined) {
    const d = String(body.description ?? '').trim();
    if (!d) throw new GstPortalError('Write what the notice is about.');
    out.description = d.slice(0, 2000);
  }
  if (!partial || body.issuedOn !== undefined) {
    const d = date(body.issuedOn, 'Issued on');
    if (!d) throw new GstPortalError('Enter the date the notice was issued.');
    out.issuedOn = d;
  }
  if (body.replyBy !== undefined) out.replyBy = date(body.replyBy, 'Reply by');
  if (body.repliedOn !== undefined) out.repliedOn = date(body.repliedOn, 'Replied on');
  for (const k of ['refNo', 'period', 'replyRef', 'note'] as const) if (body[k] !== undefined) out[k] = body[k] ? String(body[k]).trim().slice(0, 500) : null;
  if (body.amount !== undefined) {
    const a = body.amount === null || body.amount === '' ? null : Number(body.amount);
    if (a !== null && (!Number.isFinite(a) || a < 0)) throw new GstPortalError('Amount must be a positive number.');
    out.amount = a;
  }
  if (body.status !== undefined) {
    const s = String(body.status);
    if (!['OPEN', 'REPLIED', 'CLOSED'].includes(s)) throw new GstPortalError('Status must be OPEN, REPLIED or CLOSED.');
    out.status = s;
    if (s === 'REPLIED' && out.repliedOn === undefined) out.repliedOn = new Date();
  }
  return out;
}

export async function createNotice(body: any, userName?: string | null) {
  return prisma.gstNotice.create({ data: { ...noticeData(body ?? {}, false), createdBy: userName ?? null } });
}

export async function updateNotice(id: string, body: any) {
  const row = await prisma.gstNotice.findUnique({ where: { id } });
  if (!row) throw new GstPortalError('Notice not found', undefined, 404);
  return prisma.gstNotice.update({ where: { id }, data: noticeData(body ?? {}, true) });
}

export async function deleteNotice(id: string) {
  await prisma.gstNotice.deleteMany({ where: { id } });
  return { ok: true };
}

// ── Daily alarm to the owners ───────────────────────────────────────────────

/** Sends each HIGH/MEDIUM alarm once (GstAlertLog). Free: no portal call. */
export async function sendNewAlarms(now = new Date()) {
  const x = await complianceOverview(fyOf(now), now);
  const fresh = x.risks.filter((r) => r.severity !== 'LOW');
  if (!fresh.length) return { sent: 0 };
  const seen = new Set((await prisma.gstAlertLog.findMany({ where: { key: { in: fresh.map((r) => r.key) } } })).map((a) => a.key));
  const todo = fresh.filter((r) => !seen.has(r.key));
  if (!todo.length) return { sent: 0 };
  const lines = todo.slice(0, 8).map((r, i) => `${i + 1}. ${r.title}. ${r.action}`);
  if (todo.length > 8) lines.push(`…and ${todo.length - 8} more in GST Hub → Calendar & Notices.`);
  if (x.meter.total > 0) lines.push(`Running late cost if these are really unfiled: ${inr(x.meter.total)}.`);
  await notifyOwners(`GST Hub: ${todo.length} compliance alarm(s)`, lines.join(' '));
  await prisma.gstAlertLog.createMany({ data: todo.map((r) => ({ key: r.key })), skipDuplicates: true });
  logger.info(`[gst-hub] compliance alarms sent: ${todo.length}`);
  return { sent: todo.length };
}

// ── Portal ledgers vs books ─────────────────────────────────────────────────

export interface LedgerTxn {
  date: string | null;
  desc: string;
  refNo: string | null;
  period: string | null;
  type: 'Cr' | 'Dr' | null;
  amount: Heads;
}

export interface ParsedLedger {
  opening: Heads | null;
  closing: Heads | null;
  txns: LedgerTxn[];
}

const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const HEADS = ['igst', 'cgst', 'sgst'] as const;

/** Tax amount of one head in a ledger entry; cash/liability entries split tax/interest/fee, ITC entries do not. */
function entryHead(o: any, h: (typeof HEADS)[number]): number {
  const v = o?.[h];
  if (v && typeof v === 'object') return num(v.tx ?? v.tax ?? v.tot);
  if (v !== undefined && v !== null) return num(v);
  return num(o?.[`${h}TaxAmt`] ?? o?.[`${h}_amt`] ?? o?.[`${h}Amt`]);
}

function balanceHeads(b: any): Heads | null {
  if (!b || typeof b !== 'object') return null;
  const one = (h: (typeof HEADS)[number]) => {
    const x = b[`${h}bal`] ?? b[`${h}Bal`];
    if (x && typeof x === 'object') return num(x.tx ?? x.tot);
    if (x !== undefined && x !== null) return num(x);
    return b[`${h}TaxBal`] !== undefined ? num(b[`${h}TaxBal`]) : entryHead(b, h);
  };
  return { igst: r2(one('igst')), cgst: r2(one('cgst')), sgst: r2(one('sgst')) };
}

/** Cash, ITC or liability ledger as the portal sends it (GSTN layouts, top-level or wrapped). */
export function parseLedger(data: any): ParsedLedger | null {
  if (!data || typeof data !== 'object') return null;
  const root = data.itcLdgDtls ?? data.cashLdgDtls ?? data.taxLdgDtls ?? data.liabLdgDtls ?? data;
  if (!root || typeof root !== 'object' || (!('op_bal' in root) && !('cl_bal' in root) && !Array.isArray(root.tr))) return null;
  const txns: LedgerTxn[] = (Array.isArray(root.tr) ? root.tr : []).map((t: any) => {
    const d = portalDate(t.dt);
    const type = /^cr/i.test(String(t.tr_typ ?? '')) ? 'Cr' : /^dr/i.test(String(t.tr_typ ?? '')) ? 'Dr' : null;
    return {
      date: d ? d.toISOString() : null,
      desc: String(t.desc ?? ''),
      refNo: t.ref_no ? String(t.ref_no) : null,
      period: /^\d{6}$/.test(String(t.ret_period ?? '')) ? String(t.ret_period) : null,
      type,
      amount: { igst: r2(entryHead(t, 'igst')), cgst: r2(entryHead(t, 'cgst')), sgst: r2(entryHead(t, 'sgst')) },
    };
  });
  return { opening: balanceHeads(root.op_bal), closing: balanceHeads(root.cl_bal), txns };
}

const ddmmyyyy = (d: Date) => {
  const c = istCalendar(d);
  return `${String(c.day).padStart(2, '0')}-${String(c.month).padStart(2, '0')}-${c.year}`;
};

function fyBounds(fy: string, now: Date) {
  const start = Number(fy.slice(0, 4));
  const fyStart = istMidnight(start, 4, 1);
  const gstStart = istMidnight(Number(GST_START_PERIOD.slice(2)), Number(GST_START_PERIOD.slice(0, 2)), 1);
  const from = fyStart < gstStart ? gstStart : fyStart;
  const fyEnd = istEndOfDay(start + 1, 3, 31);
  const to = fyEnd < now ? fyEnd : now;
  return { from, to, key: `04${start}` };
}

/** The three portal ledgers for a FY (3 credits). LIVE results are saved. */
export async function syncPortalLedgers(fy: string, userName?: string | null, now = new Date()) {
  const { from, to, key } = fyBounds(fy, now);
  if (to < from) throw new GstPortalError('That financial year has not started yet.');
  const lastPeriod = periodKey(periodOf(to)) > periodKey(previousPeriod(now)) ? previousPeriod(now) : periodOf(to);
  const out: Record<string, { parsed: ParsedLedger | null; error?: string }> = {};
  let mode = 'SANDBOX';
  for (const kind of ['CASH', 'ITC', 'TAX'] as const) {
    try {
      const r =
        kind === 'TAX'
          ? await GstPortal.getLedger(kind, periodOf(from), lastPeriod, userName)
          : await GstPortal.getLedger(kind, ddmmyyyy(from), ddmmyyyy(to), userName);
      mode = r.mode;
      const parsed = r.empty ? { opening: null, closing: null, txns: [] } : parseLedger(r.data);
      out[kind] = parsed ? { parsed } : { parsed: null, error: 'The portal sent this ledger in an unknown shape.' };
      if (r.mode === 'LIVE' && parsed) {
        await prisma.gstReturnPull.create({ data: { returnType: 'LEDGER', section: kind, period: key, docCount: parsed.txns.length, payload: { parsed, from: from.toISOString(), to: to.toISOString() } as any, pulledBy: userName ?? null } });
      }
    } catch (e) {
      if (!(e instanceof GstPortalError) || e.code === 'NO_SESSION' || e.code === 'CAP' || e.code === 'RATE') throw e;
      out[kind] = { parsed: null, error: e.message };
    }
  }
  return { mode, saved: mode === 'LIVE', fy, cash: out.CASH, itc: out.ITC, tax: out.TAX };
}

const sumBy = (txns: LedgerTxn[], pick: (t: LedgerTxn) => boolean) => txns.filter(pick).reduce((s, t) => s + total(t.amount), 0);

export async function ledgerCheck(fy: string, now = new Date()) {
  const { from, to, key } = fyBounds(fy, now);
  const months = to < from ? [] : periodsBetween(periodOf(from), periodOf(to)).filter((p) => periodKey(p) <= periodKey(previousPeriod(now)));
  const [accounts, cashPull, itcPull, taxPull] = await Promise.all([
    prisma.account.findMany({ where: { code: { in: ['20220', '12040'] } }, select: { id: true, code: true, name: true, openingBalance: true } }),
    latestPull('LEDGER', 'CASH', key),
    latestPull('LEDGER', 'ITC', key),
    latestPull('LEDGER', 'TAX', key),
  ]);
  const payable = accounts.find((a) => a.code === '20220');
  const itcAcc = accounts.find((a) => a.code === '12040');
  const lines = await prisma.journalLine.findMany({
    where: { accountId: { in: accounts.map((a) => a.id) }, journalEntry: { date: { lte: to } } },
    select: { accountId: true, debit: true, credit: true, journalEntry: { select: { date: true } } },
  });
  const book = new Map<string, { tax: number; taxPaid: number; itc: number; itcUsed: number }>();
  let payableBal = num(payable?.openingBalance) * -1; // signed +Dr/-Cr → a liability's balance as a positive number
  let itcBal = num(itcAcc?.openingBalance);
  let payableDebitsInFy = 0;
  for (const l of lines) {
    const d = num(l.debit);
    const c = num(l.credit);
    const inFy = l.journalEntry.date >= from;
    const p = periodOf(l.journalEntry.date);
    const b = book.get(p) ?? { tax: 0, taxPaid: 0, itc: 0, itcUsed: 0 };
    if (l.accountId === payable?.id) {
      payableBal += c - d;
      if (inFy) {
        b.tax += c;
        b.taxPaid += d;
        payableDebitsInFy += d;
      }
    } else {
      itcBal += d - c;
      if (inFy) {
        b.itc += d;
        b.itcUsed += c;
      }
    }
    if (inFy) book.set(p, b);
  }

  const range = months.length ? await erpRange(months[months.length - 1]) : null;
  const cash = (cashPull?.payload as any)?.parsed as ParsedLedger | undefined;
  const itc = (itcPull?.payload as any)?.parsed as ParsedLedger | undefined;
  const tax = (taxPull?.payload as any)?.parsed as ParsedLedger | undefined;

  // The liability ledger leaves the return period empty: tie its rows to the return by ARN.
  const periodOfTxn = ledgerPeriodResolver(itc);
  const rows = months.map((p) => {
    const b = book.get(p) ?? { tax: 0, taxPaid: 0, itc: 0, itcUsed: 0 };
    const rep = range!.get(p);
    return {
      period: p,
      label: label(p),
      tax: { books: r2(b.tax), report: total(rep.liability), portal: tax ? r2(sumBy(tax.txns, (t) => periodOfTxn(t) === p && t.type === 'Dr')) : null },
      credit: { books: r2(b.itc), report: total(rep.bookItc), portal: itc ? r2(sumBy(itc.txns, (t) => t.period === p && t.type === 'Cr' && !/opening/i.test(t.desc))) : null },
      paid: {
        booksCash: r2(b.taxPaid),
        booksCredit: r2(b.itcUsed),
        portalCash: cash ? r2(sumBy(cash.txns, (t) => t.period === p && t.type === 'Dr')) : null,
        portalCredit: itc ? r2(sumBy(itc.txns, (t) => t.period === p && t.type === 'Dr')) : null,
        deposited: cash ? r2(sumBy(cash.txns, (t) => t.type === 'Cr' && !!t.date && periodOf(new Date(t.date)) === p)) : null,
      },
    };
  });

  const findings: string[] = [];
  if (months.length && payableDebitsInFy === 0) {
    findings.push(
      `The books never record GST being paid or set off: account 20220 (${payable?.name ?? 'GST payable'}) has only credits and 12040 (${itcAcc?.name ?? 'input tax credit'}) only debits this year, so they show ${inr(payableBal)} payable and ${inr(itcBal)} credit and keep growing. On the portal, a filed and paid 3B leaves nothing payable. Each month's set-off and cash payment needs a journal (Dr 20220 / Cr 12040 for credit used, Dr 20220 / Cr bank for cash).`,
    );
  }
  const reportGap = rows.filter((r) => Math.abs(r.tax.books - r.tax.report) > DIFF_THRESHOLD || Math.abs(r.credit.books - r.credit.report) > DIFF_THRESHOLD);
  if (reportGap.length) {
    findings.push(
      `In ${reportGap.length} month(s) the GST accounts and the GST report (Reports → Taxes) differ by more than ₹100: ${reportGap.slice(0, 6).map((r) => r.label).join(', ')}. A sale, purchase or note was posted with GST in one place and not the other.`,
    );
  }
  const portalGap = rows.filter((r) => (r.tax.portal !== null && Math.abs(r.tax.report - r.tax.portal) > DIFF_THRESHOLD) || (r.credit.portal !== null && Math.abs(r.credit.report - r.credit.portal) > DIFF_THRESHOLD));
  if (portalGap.length) {
    findings.push(`In ${portalGap.length} month(s) the portal ledgers differ from the books by more than ₹100: ${portalGap.slice(0, 6).map((r) => r.label).join(', ')}.`);
  }
  if (!cash && !itc && !tax) findings.push('The portal ledgers are not downloaded yet: press "Read portal ledgers" (3 credits) to compare.');

  return {
    fy,
    from: from.toISOString(),
    to: to.toISOString(),
    rows,
    books: { payable: { code: '20220', name: payable?.name ?? null, balance: r2(payableBal) }, itc: { code: '12040', name: itcAcc?.name ?? null, balance: r2(itcBal) } },
    portal: {
      at: { cash: cashPull?.createdAt.toISOString() ?? null, itc: itcPull?.createdAt.toISOString() ?? null, tax: taxPull?.createdAt.toISOString() ?? null },
      cashClosing: cash?.closing ?? null,
      itcClosing: itc?.closing ?? null,
      taxClosing: tax?.closing ?? null,
    },
    findings,
  };
}

export const _test = { zero, entryHead, balanceHeads };
