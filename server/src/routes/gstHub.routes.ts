import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { prisma } from '../lib/prisma.js';
import { getCompanyProfileRow } from '../controllers/settings.controller.js';
import { GstPortal, GstPortalError, getGstHubConfig, liveCallsThisMonth, liveRenewalsThisMonth, sessionState } from '../services/gstPortal.service.js';
import { autoRenewOn } from '../jobs/gstHubJobs.js';
import { cached } from '../lib/computeCache.js';
import { setTag, TagError } from '../services/gstr2bTag.service.js';
import {
  computeBills,
  summarize,
  holdbackByParty,
  sync2b,
  sync2a,
  validPeriod,
  previousPeriod,
  chaserGroups,
  chaserText,
  runChaser,
  recordManualReminder,
  checkSupplier,
  supplierHealthList,
} from '../services/gstHub.service.js';
import { buyerGuard, buyerHealthList, computeSalesCheck, salesSummary, syncGstr1 } from '../services/gstSales.service.js';
import { compute3b, decide3b, prepare3b, saveTable5Manual, sync3b, syncLedger } from '../services/gst3b.service.js';
import {
  complianceOverview,
  createNotice,
  deleteNotice,
  dueFor,
  ledgerCheck,
  markFiled,
  syncPortalLedgers,
  syncTracker,
  unmarkFiled,
  updateNotice,
  validFy,
  type ReturnType_,
} from '../services/gstCompliance.service.js';
import { portalSummary, pullFiled3b } from '../services/gstPortalSummary.service.js';
import { creditLost, gstr9Draft, lastDateToClaim, syncGstr9 } from '../services/gstYearEnd.service.js';
import { STATUS_TEXT, buildGstr1, checkGstr1Upload, lastUpload, uploadGstr1 } from '../services/gstr1Upload.service.js';

/**
 * GST Hub - /api/gst-hub/*. Reads need tax.view, everything else tax.manage
 * (see lib/routePermissions.ts). Every call that reaches the GST portal says
 * so in its name (sync, otp, login, check) because it spends TaxPro credits.
 */
const router = Router();

async function userName(req: Request): Promise<string | null> {
  if (!req.user?.userId) return null;
  const u = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true } });
  return u?.name ?? null;
}

/** Portal errors carry their own status and a message meant for the user. */
function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return asyncHandler(async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e instanceof GstPortalError) {
        res.status(e.status).json({ error: e.message, code: e.code });
        return;
      }
      throw e;
    }
  });
}

function publicConfig(cfg: Awaited<ReturnType<typeof getGstHubConfig>>) {
  const { authToken: _t, ...rest } = cfg;
  return rest;
}

router.get(
  '/status',
  handle(async (_req, res) => {
    // Kept light: every GST Hub page asks for this (and every minute). The
    // bills/sales summaries live on /bills and /sales, which only their pages call.
    const [cfg, company, used, renewals, totalCalls, recent] = await Promise.all([
      getGstHubConfig(),
      getCompanyProfileRow(),
      liveCallsThisMonth(),
      liveRenewalsThisMonth(),
      prisma.gstApiCall.count(),
      prisma.gstApiCall.findMany({ orderBy: { createdAt: 'desc' }, take: 25 }),
    ]);
    res.json({
      config: publicConfig(cfg),
      session: { ...sessionState(cfg), autoRenew: autoRenewOn() },
      company: { gstin: company.gstin, aspSet: !!(company.taxproGspId && company.taxproGspSecret) },
      credits: { liveThisMonth: used, renewalsThisMonth: renewals, totalCalls },
      recentCalls: recent,
      suggestedPeriod: previousPeriod(),
    });
  }),
);

router.put(
  '/config',
  handle(async (req, res) => {
    const b = req.body ?? {};
    const data: Record<string, unknown> = {};
    if (b.mode !== undefined) {
      if (!['SANDBOX', 'LIVE'].includes(b.mode)) throw new GstPortalError('Mode must be SANDBOX or LIVE');
      data.mode = b.mode;
    }
    if (b.portalUsername !== undefined) data.portalUsername = String(b.portalUsername || '').trim() || null;
    for (const k of ['auto2bEnabled', 'auto2aEnabled', 'chaserEnabled', 'holdbackEnabled', 'gstr1AlertEnabled', 'autoGstr1Enabled', 'buyerGuardEnabled', 'cashAlertEnabled', 'noticeAlertEnabled'] as const) {
      if (b[k] !== undefined) data[k] = !!b[k];
    }
    if (b.holdbackMode !== undefined) {
      if (!['OVERDUE', 'ALL'].includes(b.holdbackMode)) throw new GstPortalError('Hold-back mode must be OVERDUE or ALL');
      data.holdbackMode = b.holdbackMode;
    }
    const int = (k: string, min: number, max: number) => {
      if (b[k] === undefined) return;
      const n = Math.round(Number(b[k]));
      if (!Number.isFinite(n) || n < min || n > max) throw new GstPortalError(`${k} must be between ${min} and ${max}`);
      data[k] = n;
    };
    int('chaserIntervalDays', 1, 60);
    int('itcAgeWarnDays', 30, 179);
    int('buyerRecheckDays', 1, 365);
    await getGstHubConfig();
    const cfg = await prisma.gstHubConfig.update({ where: { id: 'default' }, data });
    res.json({ config: publicConfig(cfg), session: sessionState(cfg) });
  }),
);

router.post('/otp', handle(async (req, res) => { res.json(await GstPortal.requestOtp(await userName(req))); }));
router.post('/login', handle(async (req, res) => { res.json(await GstPortal.login(req.body?.otp, await userName(req))); }));
router.post('/refresh', handle(async (req, res) => { res.json(await GstPortal.refresh(await userName(req))); }));
router.post('/logout', handle(async (_req, res) => { res.json(await GstPortal.logout()); }));

router.post('/sync-2b', handle(async (req, res) => { res.json(await sync2b(validPeriod(req.body?.period), await userName(req))); }));
router.post('/sync-2a', handle(async (req, res) => { res.json(await sync2a(validPeriod(req.body?.period), await userName(req))); }));

router.get(
  '/bills',
  handle(async (_req, res) => {
    const r = await computeBills();
    res.json({ bills: r.bills, unbooked: r.unbooked, summary: summarize(r) });
  }),
);

router.get(
  '/holdback',
  handle(async (req, res) => {
    const r = await computeBills();
    const all = holdbackByParty(r);
    const partyId = typeof req.query.partyId === 'string' ? req.query.partyId : null;
    res.json({
      enabled: r.config.holdbackEnabled,
      mode: r.config.holdbackMode,
      parties: partyId ? all.filter((p) => p.partyId === partyId) : all,
    });
  }),
);

router.get(
  '/chaser',
  handle(async (_req, res) => {
    const [r, company] = await Promise.all([computeBills(), getCompanyProfileRow()]);
    const groups = chaserGroups(r).map((g) => ({ ...g, text: chaserText(g, company.gstin || '') }));
    const history = await prisma.gstSupplierReminder.findMany({ orderBy: { createdAt: 'desc' }, take: 60 });
    res.json({ enabled: r.config.chaserEnabled, intervalDays: r.config.chaserIntervalDays, groups, history });
  }),
);
router.post(
  '/chaser/run',
  handle(async (req, res) => {
    const partyIds = Array.isArray(req.body?.partyIds) ? req.body.partyIds.map(String) : undefined;
    res.json({ results: await runChaser({ partyIds, force: !!req.body?.force, userName: await userName(req) }) });
  }),
);
router.post(
  '/chaser/manual',
  handle(async (req, res) => { res.json(await recordManualReminder(String(req.body?.partyId || ''), await userName(req))); }),
);

// Tag a 2B invoice that has no ERP purchase (machinery, travel, blocked 17(5)...).
router.put(
  '/tag',
  handle(async (req, res) => {
    try {
      res.json({ tag: await setTag(req.body ?? {}, await userName(req)) });
    } catch (e) {
      if (e instanceof TagError) throw new GstPortalError(e.message);
      throw e;
    }
  }),
);

router.get('/suppliers', handle(async (_req, res) => { res.json({ suppliers: await supplierHealthList() }); }));
router.post('/suppliers/:partyId/check', handle(async (req, res) => { res.json(await checkSupplier(String(req.params.partyId), await userName(req))); }));

// ── Phase B: sales side ─────────────────────────────────────────────────────

router.get(
  '/sales',
  handle(async (_req, res) => {
    const r = await computeSalesCheck();
    res.json({
      eInvoiceFrom: r.eInvoiceFrom,
      docs: r.docs,
      extraOnPortal: r.extraOnPortal,
      numbering: r.numbering,
      periods: r.periods,
      summary: salesSummary(r, previousPeriod()),
    });
  }),
);
router.post('/sync-gstr1', handle(async (req, res) => { res.json(await syncGstr1(validPeriod(req.body?.period), await userName(req))); }));

// Live GSTR-1: preview what would be uploaded (free), upload as a draft, check the portal's verdict.
router.get(
  '/gstr1-upload',
  handle(async (req, res) => {
    const period = validPeriod(String(req.query.period || previousPeriod()));
    const [build, last, cfg] = await Promise.all([buildGstr1(period), lastUpload(period), getGstHubConfig()]);
    const { payload: _p, ...preview } = build;
    res.json({ ...preview, last, statusText: STATUS_TEXT, auto: cfg.autoGstr1Enabled, session: sessionState(cfg) });
  }),
);
router.post(
  '/sync-gstr1-upload',
  handle(async (req, res) => {
    const period = validPeriod(req.body?.period);
    const who = await userName(req);
    const up = await uploadGstr1(period, who);
    // The portal usually decides within seconds; one look now saves a click.
    await new Promise((r) => setTimeout(r, 4000));
    const status = await checkGstr1Upload(period, who).catch((e) => ({ refId: up.refId, status: 'IP', errors: '', mode: up.mode, note: String(e?.message || e) }));
    res.json({ ...up, ...status });
  }),
);
router.post('/check-gstr1-upload', handle(async (req, res) => { res.json(await checkGstr1Upload(validPeriod(req.body?.period), await userName(req))); }));

router.get('/buyers', handle(async (_req, res) => { res.json({ buyers: await buyerHealthList() }); }));
/** Free: books + cached portal status. Used by the Raise Invoice dialog. */
router.get('/buyers/:partyId/guard', handle(async (req, res) => { res.json(await buyerGuard(String(req.params.partyId))); }));
/** Portal check of any party (buyer or supplier). statusOnly = 1 credit, else 2 (adds the filing history). */
router.post(
  '/parties/:partyId/check',
  handle(async (req, res) => {
    res.json(await checkSupplier(String(req.params.partyId), await userName(req), { statusOnly: !!req.body?.statusOnly }));
  }),
);

// ── Phase C: GSTR-3B and payment ────────────────────────────────────────────

const periodOrPrevious = (raw: unknown) => (raw === undefined || raw === '' ? previousPeriod() : validPeriod(raw));

router.get('/3b', handle(async (req, res) => { const p = periodOrPrevious(req.query.period); res.json(await cached(`gst:3b:${p}`, () => compute3b(p))); }));
/** Portal 3B views (auto-calculated + saved), ~2 credits. */
router.post('/sync-3b', handle(async (req, res) => { res.json(await sync3b(validPeriod(req.body?.period), await userName(req))); }));
/** Cash and credit ledger balance, 1 credit. */
/** 3B & Payment summary from the portal ledgers (filed returns), free: reads stored pulls. */
router.get(
  '/3b/portal-summary',
  handle(async (req, res) => {
    const fy = validFy(req.query.fy);
    const period = req.query.period ? validPeriod(req.query.period) : null;
    res.json(await cached(`gst:3bportal:${fy}:${period ?? 'ALL'}`, () => portalSummary(fy, period)));
  }),
);
/** Filed GSTR-3B (RETSUM) for every filed month not read yet, 1 credit each. */
router.post('/3b/pull-filed', handle(async (req, res) => { res.json(await pullFiled3b(validFy(req.body?.fy), await userName(req))); }));
router.post('/ledger', handle(async (req, res) => { res.json(await syncLedger(validPeriod(req.body?.period), await userName(req))); }));
/** Hand-typed table 5 values (nil-rated purchases billed outside the ERP). No portal call. */
router.put(
  '/3b/table5',
  handle(async (req, res) => {
    res.json(await saveTable5Manual(validPeriod(req.body?.period), req.body ?? {}, await userName(req)));
  }),
);
/** Ask the portal's return tracker whether this month's 3B is filed (1 credit). */
router.post(
  '/3b/check-filed',
  handle(async (req, res) => {
    const p = validPeriod(req.body?.period);
    // MMYYYY → its financial year, e.g. 112026 → 2026-27, 022027 → 2026-27.
    const m = Number(p.slice(0, 2));
    const y = Number(p.slice(2));
    const s = m >= 4 ? y : y - 1;
    const r = await syncTracker(`${s}-${String((s + 1) % 100).padStart(2, '0')}`, await userName(req));
    res.json({ mode: r.mode, saved: r.saved, filed: r.filings.find((f) => f.returnType === 'GSTR3B' && f.period === p) ?? null });
  }),
);
router.post('/3b/prepare', handle(async (req, res) => { res.json(await prepare3b(validPeriod(req.body?.period), await userName(req))); }));
router.post(
  '/3b/:id/decide',
  handle(async (req, res) => {
    const decision = String(req.body?.decision || '');
    if (!['APPROVED', 'REJECTED', 'FILED'].includes(decision)) throw new GstPortalError('decision must be APPROVED, REJECTED or FILED');
    res.json(
      await decide3b(String(req.params.id), decision as 'APPROVED' | 'REJECTED' | 'FILED', { name: await userName(req), role: req.user?.role ?? null }, {
        note: req.body?.note,
        arn: req.body?.arn,
      }),
    );
  }),
);

// ── Phase D: compliance ─────────────────────────────────────────────────────

const returnTypeOf = (raw: unknown): ReturnType_ => {
  const rt = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (rt !== 'GSTR1' && rt !== 'GSTR3B' && rt !== 'GSTR9') throw new GstPortalError('Return must be GSTR1, GSTR3B or GSTR9.');
  return rt;
};
const optionalDate = (raw: unknown): Date | null => {
  if (raw === undefined || raw === null || raw === '') return null;
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) throw new GstPortalError('Filing date is not a valid date.');
  return d;
};

router.get('/compliance', handle(async (req, res) => { const fy = validFy(req.query.fy); res.json(await cached(`gst:compliance:${fy}`, () => complianceOverview(fy))); }));
/** The portal's return tracker for RVP's own GSTIN, 1 credit. */
router.post('/compliance/track', handle(async (req, res) => { res.json(await syncTracker(validFy(req.body?.fy), await userName(req))); }));
router.post(
  '/filing',
  handle(async (req, res) => {
    const rt = returnTypeOf(req.body?.returnType);
    res.json(await markFiled(rt, validPeriod(req.body?.period), { filedOn: optionalDate(req.body?.filedOn), arn: req.body?.arn }, await userName(req)));
  }),
);
/** Several months at once, each marked as filed on its due date ("filed on time"). */
router.post(
  '/filing/bulk',
  handle(async (req, res) => {
    const items: any[] = Array.isArray(req.body?.items) ? req.body.items.slice(0, 60) : [];
    if (!items.length) throw new GstPortalError('Nothing to mark.');
    const who = await userName(req);
    const now = new Date();
    let marked = 0;
    for (const it of items) {
      const rt = returnTypeOf(it?.returnType);
      const period = validPeriod(it?.period);
      const due = dueFor(rt, period);
      if (due > now) continue;
      await markFiled(rt, period, { filedOn: due }, who);
      marked += 1;
    }
    res.json({ marked });
  }),
);
router.delete('/filing/:returnType/:period', handle(async (req, res) => { res.json(await unmarkFiled(returnTypeOf(req.params.returnType), validPeriod(req.params.period))); }));

router.post('/notices', handle(async (req, res) => { res.json(await createNotice(req.body, await userName(req))); }));
router.patch('/notices/:id', handle(async (req, res) => { res.json(await updateNotice(String(req.params.id), req.body)); }));
router.delete('/notices/:id', handle(async (req, res) => { res.json(await deleteNotice(String(req.params.id))); }));

router.get('/ledgers', handle(async (req, res) => { const fy = validFy(req.query.fy); res.json(await cached(`gst:ledgers:${fy}`, () => ledgerCheck(fy))); }));
/** Cash, credit and liability ledgers for the FY, 3 credits. */
router.post('/ledgers/sync', handle(async (req, res) => { res.json(await syncPortalLedgers(validFy(req.body?.fy), await userName(req))); }));

// ── Phase E: year end ───────────────────────────────────────────────────────

router.get('/year-end/gstr9', handle(async (req, res) => { const fy = validFy(req.query.fy); res.json(await cached(`gst:gstr9:${fy}`, () => gstr9Draft(fy))); }));
/** The portal's auto-calculated GSTR-9, 1 credit; only once the year's returns are all filed. */
router.post('/year-end/gstr9/sync', handle(async (req, res) => { res.json(await syncGstr9(validFy(req.body?.fy), await userName(req))); }));
router.get('/year-end/credit-lost', handle(async (req, res) => { const fy = validFy(req.query.fy); res.json(await cached(`gst:lost:${fy}`, () => creditLost(fy))); }));
router.get('/year-end/claim', handle(async (_req, res) => { res.json(await cached('gst:claim', () => lastDateToClaim())); }));

router.get(
  '/calls',
  handle(async (_req, res) => {
    res.json({ calls: await prisma.gstApiCall.findMany({ orderBy: { createdAt: 'desc' }, take: 200 }) });
  }),
);

export default router;
