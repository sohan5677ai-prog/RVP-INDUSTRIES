import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { getCompanyProfileRow } from '../controllers/settings.controller.js';
import { istCalendar, istMidnight } from '../lib/istDate.js';

/**
 * TaxPro GST **Taxpayer API** client (GST returns, not e-invoice).
 *
 * URL-based "dec" API, everything in the query string, plain JSON back:
 *   OTP       GET {base}/taxpayerapi/dec/v1.0/authenticate?action=OTPREQUEST&aspid&password&gstin&username
 *   AuthToken GET {base}/taxpayerapi/dec/v1.0/authenticate?action=AUTHTOKEN&...&OTP=
 *   GSTR-2B   GET {base}/taxpayerapi/dec/v4.2/returns/gstr2b?action=GET2B&...&authtoken&ret_period&rtnprd
 *   GSTR-2A   GET {base}/taxpayerapi/dec/v2.0/returns/gstr2a?action=B2B&...&authtoken&ret_period
 *   Search    GET {base}/commonapi/v0.3/search?action=TP&aspid&password&gstin=<any>
 *   Track own GET {base}/taxpayerapi/dec/v0.3/returns?action=RETTRACK&...&authtoken&fy=  (OTP session)
 *   Track any GET {base}/commonapi/v1.0/returns?action=RETTRACK&aspid&password&gstin=<any>&fy=  (unverified)
 * (from TaxPro's onboarding mail and Released_API_List_20211108.xlsx).
 *
 * Every call is logged to GstApiCall so the credits spent are visible. There is
 * no monthly cap (removed on the owner's request); only a per-minute guard
 * against a runaway loop. GstHubConfig.liveCallCap is no longer read.
 */

export type GstMode = 'SANDBOX' | 'LIVE';

const BASE: Record<GstMode, string> = {
  LIVE: 'https://gstapi.charteredinfo.com',
  SANDBOX: 'https://gstsandbox.charteredinfo.com',
};

const GSTR2B_VERSION = 'v4.2';
const TIMEOUT_MS = 45_000;
/** The portal issues 6-hour tokens; treat them as expired a little early. */
const DEFAULT_TOKEN_MINUTES = 360;
const TOKEN_SAFETY_MS = 5 * 60_000;
const MAX_LIVE_PER_MINUTE = 8;

export class GstPortalError extends Error {
  constructor(message: string, public readonly code?: string, public readonly status = 400) {
    super(message);
  }
}

export async function getGstHubConfig() {
  return (
    (await prisma.gstHubConfig.findUnique({ where: { id: 'default' } })) ??
    prisma.gstHubConfig.create({ data: { id: 'default' } })
  );
}

type HubConfig = Awaited<ReturnType<typeof getGstHubConfig>>;

/** Start of the current IST calendar month. */
function istMonthStart(now = new Date()): Date {
  const { year, month } = istCalendar(now);
  return istMidnight(year, month, 1);
}

/** Session renewals the ERP sends on its own (see autoRenewSession); counted separately on the credits card. */
export const RENEW_ACTION = 'REFRESHTOKEN';

export async function liveCallsThisMonth(): Promise<number> {
  return prisma.gstApiCall.count({ where: { mode: 'LIVE', createdAt: { gte: istMonthStart() }, action: { not: RENEW_ACTION } } });
}

export async function liveRenewalsThisMonth(): Promise<number> {
  return prisma.gstApiCall.count({ where: { mode: 'LIVE', createdAt: { gte: istMonthStart() }, action: RENEW_ACTION } });
}

const liveCallTimes: number[] = [];

async function assertLiveBudget(cfg: HubConfig, action: string) {
  if (cfg.mode !== 'LIVE' || process.env.NODE_ENV === 'test') return;
  const now = Date.now();
  while (liveCallTimes.length && now - liveCallTimes[0] > 60_000) liveCallTimes.shift();
  if (liveCallTimes.length >= MAX_LIVE_PER_MINUTE) {
    throw new GstPortalError(`Credit guard: too many live GST calls in one minute. "${action}" was not sent; try again shortly.`, 'RATE', 429);
  }
  liveCallTimes.push(now);
}

interface Creds {
  mode: GstMode;
  base: string;
  aspid: string;
  password: string;
  gstin: string;
  username: string;
}

async function resolveCreds(cfg: HubConfig): Promise<Creds> {
  const company = await getCompanyProfileRow();
  const mode = (cfg.mode === 'LIVE' ? 'LIVE' : 'SANDBOX') as GstMode;
  const aspid = (company.taxproGspId || '').trim();
  const password = (company.taxproGspSecret || '').trim();
  if (!aspid || !password) {
    throw new GstPortalError('TaxPro ASP ID / password are not set. Fill them in Settings → TaxPro first.', 'NO_ASP');
  }
  const gstin = mode === 'LIVE' ? (company.gstin || '').trim().toUpperCase() : cfg.sandboxGstin;
  const username = mode === 'LIVE' ? (cfg.portalUsername || '').trim() : cfg.sandboxUsername;
  if (!gstin) throw new GstPortalError('Company GSTIN is missing in Settings.', 'NO_GSTIN');
  if (!username) {
    throw new GstPortalError('GST portal username is not set. Add it in GST Hub → Settings.', 'NO_USER');
  }
  return { mode, base: BASE[mode], aspid, password, gstin, username };
}

/** Pull the API's own error text out of whatever shape it answered with. */
function extractError(json: any): { message: string; code?: string } | null {
  if (!json || typeof json !== 'object') return null;
  const err = json.error ?? json.Error ?? json.errorDetails;
  const failed = String(json.status_cd ?? json.status ?? '') === '0' || (err && !json.data);
  if (!failed) return null;
  const message =
    (typeof err === 'string' ? err : err?.message || err?.Message || err?.error_msg) ||
    json.message ||
    'GST portal returned an error';
  const code = err?.error_cd || err?.errorCode || err?.ErrorCode;
  return { message: String(message), code: code ? String(code) : undefined };
}

async function call(
  cfg: HubConfig,
  action: string,
  url: string,
  meta: { period?: string; target?: string; userName?: string | null } = {},
  req: { method?: 'GET' | 'PUT' | 'POST'; body?: unknown } = {},
): Promise<any> {
  await assertLiveBudget(cfg, action);
  const mode = cfg.mode === 'LIVE' ? 'LIVE' : 'SANDBOX';
  let ok = false;
  let error: string | undefined;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let text: string;
    let status: number;
    try {
      const res = await fetch(url, {
        method: req.method ?? 'GET',
        headers: req.body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: ctrl.signal,
      });
      status = res.status;
      text = await res.text();
    } finally {
      clearTimeout(t);
    }
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new GstPortalError(`GST portal answered HTTP ${status} with non-JSON: ${text.slice(0, 200)}`, `HTTP_${status}`, 502);
    }
    const apiErr = extractError(json);
    if (apiErr) throw new GstPortalError(apiErr.message, apiErr.code);
    if (status >= 400) throw new GstPortalError(`GST portal HTTP ${status}`, `HTTP_${status}`, 502);
    ok = true;
    return json;
  } catch (e: any) {
    error = e?.name === 'AbortError' ? 'GST portal did not answer in time' : e?.message || String(e);
    if (e instanceof GstPortalError) throw e;
    throw new GstPortalError(error!, 'NETWORK', 502);
  } finally {
    await prisma.gstApiCall
      .create({
        data: { action, mode, period: meta.period ?? null, target: meta.target ?? null, ok, error: error?.slice(0, 500) ?? null, userName: meta.userName ?? null },
      })
      .catch((err) => logger.error('[gst-hub] failed to log API call', err));
  }
}

function qs(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

function authParams(c: Creds): Record<string, string> {
  return { aspid: c.aspid, password: c.password, gstin: c.gstin, username: c.username };
}

/** Is there a usable token for the current mode? */
export function sessionState(cfg: HubConfig) {
  const active =
    !!cfg.authToken &&
    cfg.tokenMode === cfg.mode &&
    !!cfg.tokenExpiresAt &&
    cfg.tokenExpiresAt.getTime() - TOKEN_SAFETY_MS > Date.now();
  return {
    active,
    mode: cfg.mode as GstMode,
    expiresAt: active ? cfg.tokenExpiresAt!.toISOString() : null,
    otpRequestedAt: cfg.otpRequestedAt?.toISOString() ?? null,
  };
}

export const GstPortal = {
  async requestOtp(userName?: string | null) {
    const cfg = await getGstHubConfig();
    const c = await resolveCreds(cfg);
    await call(cfg, 'OTPREQUEST', `${c.base}/taxpayerapi/dec/v1.0/authenticate?${qs({ action: 'OTPREQUEST', ...authParams(c) })}`, { userName });
    await prisma.gstHubConfig.update({ where: { id: 'default' }, data: { otpRequestedAt: new Date() } });
    return {
      ok: true,
      message:
        c.mode === 'SANDBOX'
          ? 'Sandbox OTP requested. The sandbox OTP is always 575757.'
          : 'OTP sent to the mobile registered on the GST portal.',
    };
  },

  async login(otp: string, userName?: string | null) {
    const clean = String(otp || '').replace(/\D/g, '');
    if (clean.length !== 6) throw new GstPortalError('Enter the 6-digit OTP.');
    const cfg = await getGstHubConfig();
    const c = await resolveCreds(cfg);
    const json = await call(
      cfg,
      'AUTHTOKEN',
      `${c.base}/taxpayerapi/dec/v1.0/authenticate?${qs({ action: 'AUTHTOKEN', ...authParams(c), OTP: clean })}`,
      { userName },
    );
    const data = json?.data && typeof json.data === 'object' ? json.data : json;
    const token = data?.auth_token || data?.authtoken || data?.AuthToken;
    if (!token) throw new GstPortalError('GST portal accepted the OTP but sent no auth token.', 'NO_TOKEN', 502);
    const minutes = Number(data?.expiry) > 0 ? Number(data.expiry) : DEFAULT_TOKEN_MINUTES;
    const now = new Date();
    const updated = await prisma.gstHubConfig.update({
      where: { id: 'default' },
      data: {
        authToken: String(token),
        tokenMode: cfg.mode,
        tokenIssuedAt: now,
        tokenExpiresAt: new Date(now.getTime() + minutes * 60_000),
      },
    });
    return sessionState(updated);
  },

  /** Extends the session without a new OTP. Unverified against TaxPro live; may cost a credit. */
  async refresh(userName?: string | null) {
    const cfg = await getGstHubConfig();
    const s = sessionState(cfg);
    if (!s.active) throw new GstPortalError('No active GST portal session to refresh. Log in with an OTP.', 'NO_SESSION', 401);
    const c = await resolveCreds(cfg);
    const json = await call(
      cfg,
      RENEW_ACTION,
      `${c.base}/taxpayerapi/dec/v1.0/authenticate?${qs({ action: RENEW_ACTION, ...authParams(c), authtoken: cfg.authToken! })}`,
      { userName },
    );
    const data = json?.data && typeof json.data === 'object' ? json.data : json;
    const token = data?.auth_token || data?.authtoken || cfg.authToken;
    const minutes = Number(data?.expiry) > 0 ? Number(data.expiry) : DEFAULT_TOKEN_MINUTES;
    const updated = await prisma.gstHubConfig.update({
      where: { id: 'default' },
      data: { authToken: String(token), tokenIssuedAt: new Date(), tokenExpiresAt: new Date(Date.now() + minutes * 60_000) },
    });
    return sessionState(updated);
  },

  async logout() {
    await prisma.gstHubConfig.update({
      where: { id: 'default' },
      data: { authToken: null, tokenMode: null, tokenIssuedAt: null, tokenExpiresAt: null },
    });
    return { ok: true };
  },

  async requireSession() {
    const cfg = await getGstHubConfig();
    if (!sessionState(cfg).active) {
      throw new GstPortalError('GST portal login needed. Open GST Hub and log in with the OTP.', 'NO_SESSION', 401);
    }
    const c = await resolveCreds(cfg);
    return { cfg, c, token: cfg.authToken! };
  },

  /**
   * Full GSTR-2B for a period. Large 2Bs come back as a file count ("fc") and
   * have to be fetched page by page with file_num; each page is one call.
   */
  async getGstr2b(period: string, userName?: string | null) {
    const { cfg, c, token } = await this.requireSession();
    const base = { action: 'GET2B', ...authParams(c), authtoken: token, ret_period: period, rtnprd: period };
    const url = (extra: Record<string, string> = {}) =>
      `${c.base}/taxpayerapi/dec/${GSTR2B_VERSION}/returns/gstr2b?${qs({ ...base, ...extra })}`;
    const first = await call(cfg, 'GET2B', url(), { period, userName });
    const data = first?.data ?? first;
    const fc = Number(data?.fc ?? data?.data?.fc ?? 0);
    if (!fc || data?.docdata || data?.data?.docdata) return { mode: c.mode, pages: [data] };
    const pages: any[] = [];
    for (let i = 1; i <= Math.min(fc, 10); i++) {
      const page = await call(cfg, 'GET2B', url({ file_num: String(i) }), { period, userName });
      pages.push(page?.data ?? page);
    }
    return { mode: c.mode, pages };
  },

  async getGstr2aB2b(period: string, userName?: string | null) {
    const { cfg, c, token } = await this.requireSession();
    const json = await call(
      cfg,
      'GSTR2A_B2B',
      `${c.base}/taxpayerapi/dec/v2.0/returns/gstr2a?${qs({ action: 'B2B', ...authParams(c), authtoken: token, ret_period: period })}`,
      { period, userName },
    );
    return { mode: c.mode, data: json?.data ?? json };
  },

  /**
   * RVP's own GSTR-1 for a period, one section: B2B invoices or CDNR notes.
   * E-invoices are auto-populated here by the portal. "No invoices found" is
   * an answer, not a failure: it means the section is empty on the portal.
   */
  async getGstr1(section: 'B2B' | 'CDNR', period: string, userName?: string | null) {
    const { cfg, c, token } = await this.requireSession();
    try {
      const json = await call(
        cfg,
        `GSTR1_${section}`,
        `${c.base}/taxpayerapi/dec/v2.0/returns/gstr1?${qs({ action: section, ...authParams(c), authtoken: token, ret_period: period })}`,
        { period, userName },
      );
      return { mode: c.mode, data: json?.data ?? json, empty: false };
    } catch (e) {
      if (e instanceof GstPortalError && /no (invoice|document|record|data)s? (found|available)|no data|not found/i.test(e.message)) {
        return { mode: c.mode, data: null, empty: true };
      }
      throw e;
    }
  },

  /**
   * Save (not file) RVP's GSTR-1 for a month on the portal: RETSAVE.
   * Endpoint from TaxPro's Released_API_List: PUT {base}/taxpayerapi/dec/v2.0/returns/gstr1?action=RETSAVE.
   * The list gives no HTTP method; GSTN saves are PUT, so PUT first and POST
   * only if the server refuses the method. Returns the portal's reference id;
   * the result is only known after RETSTATUS (gstr1Status).
   */
  async saveGstr1(period: string, payload: unknown, userName?: string | null) {
    const { cfg, c, token } = await this.requireSession();
    const url = `${c.base}/taxpayerapi/dec/v2.0/returns/gstr1?${qs({ action: 'RETSAVE', ...authParams(c), authtoken: token, ret_period: period })}`;
    // Sandbox runs against TaxPro's test GSTIN; the return must name that GSTIN, not RVP's.
    if (c.mode === 'SANDBOX' && payload && typeof payload === 'object') payload = { ...(payload as object), gstin: c.gstin };
    let json: any;
    try {
      json = await call(cfg, 'GSTR1_SAVE', url, { period, userName }, { method: 'PUT', body: payload });
    } catch (e) {
      if (!(e instanceof GstPortalError) || !/HTTP_405|method not allowed/i.test(`${e.code} ${e.message}`)) throw e;
      json = await call(cfg, 'GSTR1_SAVE', url, { period, userName }, { method: 'POST', body: payload });
    }
    const data = json?.data && typeof json.data === 'object' ? json.data : json;
    const refId = data?.reference_id || data?.ref_id || json?.reference_id || null;
    if (!refId) throw new GstPortalError('The GST portal accepted the GSTR-1 upload but sent no reference id to track it.', 'NO_REF', 502);
    await prisma.gstApiCall
      .updateMany({ where: { action: 'GSTR1_SAVE', period, target: null, ok: true, createdAt: { gte: new Date(Date.now() - 120_000) } }, data: { target: String(refId) } })
      .catch(() => undefined);
    return { mode: c.mode, refId: String(refId) };
  },

  /**
   * RETSTATUS for a save: status_cd P = processed, PE = processed with errors
   * (error_report lists the rejected rows), ER = rejected, IP = still processing.
   */
  async gstr1Status(period: string, refId: string, userName?: string | null) {
    const { cfg, c, token } = await this.requireSession();
    const json = await call(
      cfg,
      'RETSTATUS',
      `${c.base}/taxpayerapi/dec/v1.1/returns?${qs({ action: 'RETSTATUS', ...authParams(c), authtoken: token, ret_period: period, ref_id: refId })}`,
      { period, target: refId, userName },
    );
    const data = json?.data && typeof json.data === 'object' ? json.data : json;
    return {
      mode: c.mode,
      status: String(data?.status_cd ?? data?.status ?? 'IP').toUpperCase(),
      errorReport: data?.error_report ?? data?.errorReport ?? null,
    };
  },

  /**
   * GSTR-3B for a period. RETSUM = what is saved/filed on the portal (with
   * the portal's own auto-drafted values once GSTR-1 and 2B exist);
   * AUTOLIAB = the auto-calculated liability the portal derives from GSTR-1.
   */
  async getGstr3b(action: 'RETSUM' | 'AUTOLIAB', period: string, userName?: string | null) {
    const { cfg, c, token } = await this.requireSession();
    try {
      const json = await call(
        cfg,
        `GSTR3B_${action}`,
        `${c.base}/taxpayerapi/dec/v0.3/returns/gstr3b?${qs({ action, ...authParams(c), authtoken: token, ret_period: period })}`,
        { period, userName },
      );
      return { mode: c.mode, data: json?.data ?? json, empty: false };
    } catch (e) {
      if (e instanceof GstPortalError && /no (invoice|document|record|data)s? (found|available)|no data|not found/i.test(e.message)) {
        return { mode: c.mode, data: null, empty: true };
      }
      throw e;
    }
  },

  /** Cash and ITC balance in the electronic ledgers (per IGST/CGST/SGST/cess). */
  async getLedgerBalance(period: string, userName?: string | null) {
    const { cfg, c, token } = await this.requireSession();
    const json = await call(
      cfg,
      'LEDGER_BAL',
      `${c.base}/taxpayerapi/dec/v0.3/ledgers?${qs({ action: 'BAL', ...authParams(c), authtoken: token, ret_period: period })}`,
      { period, userName },
    );
    return { mode: c.mode, data: json?.data ?? json };
  },

  /**
   * Electronic ledgers over a date range. CASH and ITC take dd-mm-yyyy dates;
   * TAX (the liability ledger) takes MMYYYY return periods. One call each.
   * "No data found for the selected period" is an empty ledger, not a failure.
   */
  async getLedger(kind: 'CASH' | 'ITC' | 'TAX', from: string, to: string, userName?: string | null) {
    const { cfg, c, token } = await this.requireSession();
    const version = kind === 'TAX' ? 'v1.0' : 'v0.3';
    try {
      const json = await call(
        cfg,
        `LEDGER_${kind}`,
        `${c.base}/taxpayerapi/dec/${version}/ledgers?${qs({ action: kind, ...authParams(c), authtoken: token, fr_dt: from, to_dt: to })}`,
        { period: to, userName },
      );
      return { mode: c.mode, data: json?.data ?? json, empty: false };
    } catch (e) {
      if (e instanceof GstPortalError && /no (invoice|document|record|data)s? (found|available)|no data/i.test(e.message)) {
        return { mode: c.mode, data: null, empty: true };
      }
      throw e;
    }
  },

  /**
   * The portal's auto-calculated GSTR-9 for a FY (ret_period = March, e.g.
   * 032027). The portal refuses it until every GSTR-1 and 3B of the year is filed.
   */
  async getGstr9(period: string, userName?: string | null) {
    const { cfg, c, token } = await this.requireSession();
    const json = await call(
      cfg,
      'GSTR9_CALRCDS',
      `${c.base}/taxpayerapi/dec/v1.1/returns/gstr9?${qs({ action: 'CALRCDS', ...authParams(c), authtoken: token, ret_period: period })}`,
      { period, userName },
    );
    return { mode: c.mode, data: json?.data ?? json };
  },

  /** RVP's own return filings for one FY ("2026-27"), from the portal's return tracker. */
  async trackOwnReturns(fy: string, userName?: string | null) {
    // The taxpayer-API return tracker refuses calls without the OTP session
    // ("Missing GST mandatory parms Gstin and/or auth-token"), so it needs the
    // same login as 2B/GSTR-1: own gstin + username + authtoken.
    const { cfg, c, token } = await this.requireSession();
    const json = await call(
      cfg,
      'RETTRACK',
      `${c.base}/taxpayerapi/dec/v0.3/returns?${qs({ action: 'RETTRACK', ...authParams(c), authtoken: token, fy })}`,
      { target: c.gstin, userName },
    );
    return { mode: c.mode, data: json?.data ?? json };
  },

  /** Registration details of any GSTIN. No OTP session needed. */
  async searchTaxpayer(gstin: string, userName?: string | null) {
    const cfg = await getGstHubConfig();
    const c = await resolveCreds(cfg);
    const json = await call(
      cfg,
      'SEARCH_TP',
      `${c.base}/commonapi/v0.3/search?${qs({ action: 'TP', aspid: c.aspid, password: c.password, gstin })}`,
      { target: gstin, userName },
    );
    return json?.data ?? json;
  },

  /**
   * Return filing history of any GSTIN for one FY ("2026-27"). Goes through the
   * public common API (same family as Search Taxpayer), which needs no OTP
   * session. The taxpayer-API tracker refuses without one ("Missing GST
   * mandatory parms Gstin and/or auth-token"), so RVP's own GSTIN is routed to
   * trackOwnReturns instead.
   */
  async trackReturns(gstin: string, fy: string, userName?: string | null) {
    const cfg = await getGstHubConfig();
    const c = await resolveCreds(cfg);
    if (gstin === c.gstin) return (await this.trackOwnReturns(fy, userName)).data;
    const json = await call(
      cfg,
      'RETTRACK',
      `${c.base}/commonapi/v1.0/returns?${qs({ action: 'RETTRACK', aspid: c.aspid, password: c.password, gstin, fy })}`,
      { target: gstin, userName },
    );
    return json?.data ?? json;
  },
};
