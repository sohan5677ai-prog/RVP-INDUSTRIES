import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Landmark, KeyRound, LogOut, RefreshCw, FileCheck2, AlertTriangle, ShieldAlert, Clock, UserX, Coins, CheckCircle2, Circle, Receipt,
} from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { rupees as rupeesRaw, shortDate } from '@/lib/format';

/** GST Hub shows whole rupees: paise add noise to tax figures read at a glance. */
const rupees = (v: number | string) => rupeesRaw(Math.round(Number(v) || 0));
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { BillsTab, ChaserTab, EarlyWarningTab, Explainer, HoldbackTab, ItcAgeTab, MismatchTab, SuppliersTab } from './GstHubTabs';
import { BuyersTab, SalesCheckTab } from './SalesTabs';
import { ThreeBTab } from './ThreeBTab';
import { CalendarTab, LedgersTab } from './ComplianceTabs';
import { ClaimTab, CreditLostTab, Gstr9Tab } from './YearEndTabs';
import { periodLabel, recentPeriods, type HubConfig, type HubStatus } from './types';

const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'bills', label: '2B Check' },
  { key: 'chaser', label: 'Supplier Chaser' },
  { key: 'holdback', label: 'GST Hold-back' },
  { key: 'suppliers', label: 'Supplier Health' },
  { key: 'early', label: 'Early Warning (2A)' },
  { key: 'mismatch', label: 'Mismatches' },
  { key: 'age', label: '180-Day Rule' },
  { key: 'sales', label: 'GSTR-1 Check' },
  { key: 'buyers', label: 'Buyer Health' },
  { key: '3b', label: '3B & Payment' },
  { key: 'calendar', label: 'Calendar & Notices' },
  { key: 'ledgers', label: 'Portal vs Books' },
  { key: 'gstr9', label: 'GSTR-9 Draft' },
  { key: 'lost', label: 'Credit Lost' },
  { key: 'claim', label: 'Last Date to Claim' },
  { key: 'settings', label: 'Login & Settings' },
] as const;
type TabKey = (typeof TABS)[number]['key'];

export default function GstHubPage() {
  const { tab: rawTab } = useParams();
  const navigate = useNavigate();
  const tab: TabKey = (TABS.find((t) => t.key === rawTab)?.key ?? 'overview') as TabKey;
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['gst-hub', 'status'], queryFn: () => api<HubStatus>('/gst-hub/status'), refetchInterval: 60_000 });
  const [period, setPeriod] = useState<string>('');
  useEffect(() => {
    if (!period && status.data?.suggestedPeriod) setPeriod(status.data.suggestedPeriod);
  }, [status.data, period]);

  const invalidate = () => void qc.invalidateQueries({ queryKey: ['gst-hub'] });
  const pull = useMutation({
    mutationFn: (kind: '2b' | '2a') =>
      api<{ mode: string; saved: boolean; invoices: number; itc: number; notFiled?: number }>(`/gst-hub/sync-${kind}`, {
        method: 'POST',
        body: { period },
        timeoutMs: 120_000,
      }).then((r) => ({ ...r, kind })),
    onSuccess: (r) => {
      const what = `GSTR-${r.kind.toUpperCase()} ${periodLabel(period)}`;
      if (r.saved) toast.success(`${what}: ${r.invoices} supplier invoices, GST ${rupees(r.itc)}`);
      else toast.success(`Sandbox test worked: ${what} returned ${r.invoices} test invoices (not saved, they belong to TaxPro's test GSTIN).`);
      invalidate();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const s = status.data;
  return (
    <div className="space-y-6">
      <PageHeader
        icon={Landmark}
        title="GST Hub"
        description="Purchases: protect the GST credit you pay, chase suppliers who haven't filed, hold back their GST. Sales: check your GSTR-1 and your buyers' GSTINs. Monthly: know the exact cash for GSTR-3B by the 20th. Compliance: filing calendar, notice alarms, portal ledgers vs books. Year end: GSTR-9 draft, credit lost, last date to claim."
        actions={s && <SessionBadge s={s} onClick={() => navigate('/gst-hub/settings')} />}
      />

      <Tabs value={tab} onValueChange={(v) => navigate(v === 'overview' ? '/gst-hub' : `/gst-hub/${v}`)} className="space-y-6">
        <div className="overflow-x-auto">
          <TabsList className="bg-card border shadow-sm">
            {TABS.map((t) => (
              <TabsTrigger key={t.key} value={t.key} className="text-sm font-semibold whitespace-nowrap">
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <TabsContent value="overview">
          {s ? (
            <Overview s={s} period={period} setPeriod={setPeriod} pull={(k) => pull.mutate(k)} busy={pull.isPending} go={(t) => navigate(`/gst-hub/${t}`)} />
          ) : (
            <div className="p-8 text-center text-sm text-muted-foreground">{status.isError ? getErrorMessage(status.error) : 'Loading…'}</div>
          )}
        </TabsContent>
        <TabsContent value="bills"><BillsTab /></TabsContent>
        <TabsContent value="chaser"><ChaserTab /></TabsContent>
        <TabsContent value="holdback"><HoldbackTab /></TabsContent>
        <TabsContent value="suppliers"><SuppliersTab /></TabsContent>
        <TabsContent value="early">
          <EarlyWarningTab period={period || s?.suggestedPeriod || ''} busy={pull.isPending} onDownload2a={() => pull.mutate('2a')} />
        </TabsContent>
        <TabsContent value="mismatch"><MismatchTab /></TabsContent>
        <TabsContent value="age"><ItcAgeTab warnDays={s?.config.itcAgeWarnDays ?? 150} /></TabsContent>
        <TabsContent value="sales"><SalesCheckTab sessionActive={!!s?.session.active} goSettings={() => navigate('/gst-hub/settings')} /></TabsContent>
        <TabsContent value="buyers"><BuyersTab /></TabsContent>
        <TabsContent value="3b"><ThreeBTab goSettings={() => navigate('/gst-hub/settings')} /></TabsContent>
        <TabsContent value="calendar"><CalendarTab /></TabsContent>
        <TabsContent value="gstr9"><Gstr9Tab sessionActive={!!s?.session.active} goSettings={() => navigate('/gst-hub/settings')} /></TabsContent>
        <TabsContent value="lost"><CreditLostTab /></TabsContent>
        <TabsContent value="claim"><ClaimTab /></TabsContent>
        <TabsContent value="ledgers"><LedgersTab sessionActive={!!s?.session.active} goSettings={() => navigate('/gst-hub/settings')} /></TabsContent>
        <TabsContent value="settings">{s && <SettingsTab s={s} />}</TabsContent>
      </Tabs>
    </div>
  );
}

function SessionBadge({ s, onClick }: { s: HubStatus; onClick: () => void }) {
  return (
    <button onClick={onClick} className="flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm hover:bg-accent">
      <span className={`h-2.5 w-2.5 rounded-full ${s.session.active ? 'bg-emerald-500' : 'bg-stone-400'}`} />
      {s.session.active ? 'GST portal connected' : 'GST portal not logged in'}
      <span className={`rounded px-1.5 text-xs font-bold ${s.config.mode === 'LIVE' ? 'bg-rose-600 text-white' : 'bg-sky-600 text-white'}`}>{s.config.mode}</span>
    </button>
  );
}

function Overview({
  s, period, setPeriod, pull, busy, go,
}: {
  s: HubStatus; period: string; setPeriod: (p: string) => void; pull: (k: '2b' | '2a') => void; busy: boolean; go: (t: string) => void;
}) {
  const sum = s.summary;
  const pct = s.credits.cap > 0 ? Math.min(100, (s.credits.liveThisMonth / s.credits.cap) * 100) : 100;
  return (
    <div className="space-y-6">
      {sum.noGstin.count > 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm dark:bg-amber-950/30">
          <div className="flex items-start gap-2">
            <UserX className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div>
              <b>{sum.noGstin.count} of {sum.totalBills} GST bills</b> are from {sum.noGstin.parties.length} supplier(s) with no GSTIN saved in Parties. The
              ERP can't match them against GSTR-2B, so their GST ({rupees(sum.noGstin.gst)}) can't be protected.{' '}
              <button className="font-semibold text-primary underline-offset-2 hover:underline" onClick={() => go('suppliers')}>
                Add GSTINs in Supplier Health →
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        <button className="text-left" onClick={() => go('bills')}>
          <StatCard label="In your 2B" value={rupees(sum.filed.gst)} hint={`${sum.filed.count} bills, credit safe`} icon={FileCheck2} tone="forest" />
        </button>
        <button className="text-left" onClick={() => go('chaser')}>
          <StatCard label="Missing in 2B" value={rupees(sum.missing.gst)} hint={`${sum.missing.count} bills, chase the supplier`} icon={AlertTriangle} tone="rose" />
        </button>
        <button className="text-left" onClick={() => go('holdback')}>
          <StatCard label="GST on hold" value={rupees(sum.holdback.amount)} hint={`${sum.holdback.parties} supplier(s)`} icon={ShieldAlert} tone="clay" />
        </button>
        <button className="text-left" onClick={() => go('age')}>
          <StatCard label="180-day rule" value={`${sum.itcAge.over180 + sum.itcAge.warn} bills`} hint={`${rupees(sum.itcAge.atRisk)} credit at risk`} icon={Clock} tone="gold" />
        </button>
        <button className="text-left" onClick={() => go('bills')}>
          <StatCard label="Not checked" value={rupees(sum.notChecked.gst + sum.notDue.gst)} hint={`${sum.notChecked.count} need a 2B, ${sum.notDue.count} not due`} icon={Circle} tone="taupe" />
        </button>
      </div>

      <SalesStrip s={s} go={go} />

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-xl border p-5 space-y-4 lg:col-span-2">
          <h3 className="font-semibold">Download from the GST portal</h3>
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="gst-period">Month</Label>
              <select
                id="gst-period"
                value={period}
                onChange={(e) => setPeriod(e.target.value)}
                className="h-9 rounded-md border bg-background px-3 text-sm"
              >
                {recentPeriods(12).map((p) => (
                  <option key={p} value={p}>{periodLabel(p)}</option>
                ))}
              </select>
            </div>
            <Button onClick={() => pull('2b')} disabled={busy || !s.session.active}>
              <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} /> Download GSTR-2B
            </Button>
            <Button variant="outline" onClick={() => pull('2a')} disabled={busy || !s.session.active}>
              Download GSTR-2A
            </Button>
          </div>
          {!s.session.active && (
            <p className="text-sm text-muted-foreground">
              Log in to the GST portal first (one OTP to the registered mobile) in{' '}
              <button className="text-primary hover:underline" onClick={() => go('settings')}>Login & Settings</button>.
            </p>
          )}
          <div className="text-sm text-muted-foreground">
            2B downloaded for: {sum.periods2b.length ? sum.periods2b.map(periodLabel).join(', ') : 'none yet'}
            <br />
            2A downloaded for: {sum.periods2a.length ? sum.periods2a.map(periodLabel).join(', ') : 'none yet'}
          </div>
          <p className="text-xs text-muted-foreground">
            GSTR-2B for a month appears on the 14th of the next month. Each download costs about 1 TaxPro credit. A free alternative is to upload the JSON in 2B Check.
          </p>
        </div>

        <div className="rounded-xl border p-5 space-y-3">
          <h3 className="flex items-center gap-2 font-semibold"><Coins className="h-4 w-4" /> TaxPro credits</h3>
          <div className="text-3xl font-bold">
            {s.credits.liveThisMonth}
            <span className="text-base font-normal text-muted-foreground"> / {s.credits.cap} live calls this month</span>
          </div>
          <div className="h-2 rounded-full bg-muted">
            <div className={`h-2 rounded-full ${pct >= 80 ? 'bg-rose-500' : 'bg-emerald-500'}`} style={{ width: `${pct}%` }} />
          </div>
          <p className="text-xs text-muted-foreground">
            The ERP stops itself at the cap so the trial credits can't run out by accident. Sandbox calls are free and not counted. Change the cap in Settings.
          </p>
        </div>
      </div>

      <Roadmap />
    </div>
  );
}

/** Phase B headline: RVP's own GSTR-1 for last month, due on the 11th. */
function SalesStrip({ s, go }: { s: HubStatus; go: (t: string) => void }) {
  const x = s.sales;
  if (!x?.period || !x.row) return null;
  const bits = [
    x.manual ? `${x.manual} to type in by hand` : null,
    x.noIrn ? `${x.noIrn} missing an e-invoice` : null,
    x.irnCancelled ? `${x.irnCancelled} with a cancelled e-invoice` : null,
    x.badGstin ? `${x.badGstin} with a wrong buyer GSTIN` : null,
    x.notOnPortal ? `${x.notOnPortal} missing on the portal` : null,
    x.mismatched ? `${x.mismatched} different on the portal` : null,
    x.extra ? `${x.extra} on the portal only` : null,
    x.gaps ? `${x.gaps} numbering gap(s) this year` : null,
  ].filter(Boolean);
  const bad = x.issues > 0;
  return (
    <button
      onClick={() => go('sales')}
      className={`flex w-full flex-wrap items-center gap-3 rounded-xl border p-4 text-left text-sm hover:bg-accent/40 ${bad ? 'border-rose-300 bg-rose-50/60 dark:bg-rose-950/20' : 'border-emerald-300 bg-emerald-50/60 dark:bg-emerald-950/20'}`}
    >
      <Receipt className={`h-5 w-5 shrink-0 ${bad ? 'text-rose-600' : 'text-emerald-600'}`} />
      <span className="font-semibold">
        Your GSTR-1 for {periodLabel(x.period)}: due {new Date(x.row.due).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}
      </span>
      <span className="text-muted-foreground">
        {x.row.docs} documents{x.row.pulled.B2B ? `, ${x.row.onPortal} of ${x.row.b2b} found on the portal` : ', portal not checked yet'}
        {bits.length ? `. ${bits.join(', ')}.` : '. No problems found.'}
      </span>
      <span className="ml-auto font-semibold text-primary">Open GSTR-1 Check →</span>
    </button>
  );
}

function Roadmap() {
  const phases = [
    { name: 'Phase A: Protect your purchase credit', live: true, items: ['Auto 2B download & check', 'Supplier WhatsApp chaser', 'GST hold-back on Payments', 'Supplier health score', 'Early warning (2A)', 'Mismatch detective', '180-day payment rule'] },
    { name: 'Phase A+: Accept/reject purchase bills (IMS)', live: false, items: ['Waiting for TaxPro to confirm they support the IMS API'] },
    { name: 'Phase B: Sales side', live: true, items: ['GSTR-1 cross-check with e-invoices', 'Buyer GSTIN guard on Raise Invoice', 'Buyer filing check', 'Invoice numbering gaps (table 13)'] },
    { name: 'Phase C: Monthly 3B & payment', live: true, items: ['3B pre-check vs portal', 'Exact cash needed by the 20th', 'Smart set-off', 'Owner approval before filing'] },
    { name: 'Phase D: Compliance alerts', live: true, items: ['Filing calendar strip', 'GST notice alerts', 'Portal vs books ledgers'] },
    { name: 'Phase E: Year-end', live: true, items: ['GSTR-9 auto-draft', 'Credit-lost report', 'Last-date-to-claim list'] },
  ];
  return (
    <div className="space-y-3">
      <h3 className="font-semibold">What the GST Hub will do, phase by phase</h3>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {phases.map((p) => (
          <div key={p.name} className={`rounded-xl border p-4 ${p.live ? 'border-emerald-400 bg-emerald-50/50 dark:bg-emerald-950/20' : ''}`}>
            <div className="mb-2 flex items-center gap-2 font-semibold">
              {p.live ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <Circle className="h-4 w-4 text-muted-foreground" />}
              {p.name}
            </div>
            <ul className="space-y-1 text-sm text-muted-foreground">
              {p.items.map((i) => <li key={i}>• {i}</li>)}
            </ul>
            <div className="mt-2 text-xs font-semibold">{p.live ? 'Live now' : 'Coming next'}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function SettingsTab({ s }: { s: HubStatus }) {
  const qc = useQueryClient();
  const [form, setForm] = useState<HubConfig>(s.config);
  const [otp, setOtp] = useState('');
  useEffect(() => setForm(s.config), [s.config]);
  const invalidate = () => void qc.invalidateQueries({ queryKey: ['gst-hub'] });
  const save = useMutation({
    mutationFn: (body: Partial<HubConfig>) => api('/gst-hub/config', { method: 'PUT', body }),
    onSuccess: () => { toast.success('Saved'); invalidate(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const otpReq = useMutation({
    mutationFn: () => api<{ message: string }>('/gst-hub/otp', { method: 'POST' }),
    onSuccess: (r) => { toast.success(r.message); invalidate(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const login = useMutation({
    mutationFn: () => api('/gst-hub/login', { method: 'POST', body: { otp } }),
    onSuccess: () => { toast.success('Logged in to the GST portal'); setOtp(''); invalidate(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const logout = useMutation({
    mutationFn: () => api('/gst-hub/logout', { method: 'POST' }),
    onSuccess: () => { toast.success('Logged out'); invalidate(); },
  });
  const set = <K extends keyof HubConfig>(k: K, v: HubConfig[K]) => setForm((f) => ({ ...f, [k]: v }));
  const toggle = (
    k: 'auto2bEnabled' | 'auto2aEnabled' | 'chaserEnabled' | 'holdbackEnabled' | 'gstr1AlertEnabled' | 'autoGstr1Enabled' | 'buyerGuardEnabled' | 'cashAlertEnabled' | 'noticeAlertEnabled',
    label: string,
    hint: string,
  ) => (
    <label className="flex items-start gap-3 rounded-lg border p-3">
      <input type="checkbox" className="mt-1 h-4 w-4" checked={form[k]} onChange={(e) => save.mutate({ [k]: e.target.checked })} />
      <span>
        <span className="font-medium">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
    </label>
  );

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="space-y-4 rounded-xl border p-5">
        <h3 className="flex items-center gap-2 font-semibold"><KeyRound className="h-4 w-4" /> GST portal login</h3>
        {!s.company.aspSet && (
          <div className="rounded-lg border border-rose-300 bg-rose-50 p-3 text-sm dark:bg-rose-950/30">
            TaxPro ASP ID and password are not set. Fill them in Settings → TaxPro (the same ones used for e-invoice).
          </div>
        )}
        <div className="space-y-1.5">
          <Label>Mode</Label>
          <div className="flex gap-2">
            {(['SANDBOX', 'LIVE'] as const).map((m) => (
              <Button
                key={m}
                size="sm"
                variant={form.mode === m ? 'default' : 'outline'}
                onClick={() => {
                  if (m === 'LIVE' && !window.confirm('LIVE mode uses real TaxPro credits and RVP\'s real GST account. Switch to LIVE?')) return;
                  save.mutate({ mode: m });
                }}
              >
                {m === 'SANDBOX' ? 'Sandbox (free test)' : 'LIVE (uses credits)'}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {form.mode === 'SANDBOX'
              ? `Sandbox logs in to TaxPro's test account (${s.config.sandboxUsername}, GSTIN ${s.config.sandboxGstin}) with OTP 575757. Nothing is saved into RVP's books.`
              : `LIVE logs in to RVP's own GST account (GSTIN ${s.company.gstin ?? '?'}). The OTP goes to the mobile registered on gst.gov.in.`}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="gst-user">GST portal username (RVP)</Label>
          <div className="flex gap-2">
            <Input id="gst-user" value={form.portalUsername ?? ''} onChange={(e) => set('portalUsername', e.target.value)} placeholder="the username you log in to gst.gov.in with" />
            <Button variant="outline" onClick={() => save.mutate({ portalUsername: form.portalUsername })} disabled={save.isPending}>Save</Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Username only, never the password. On gst.gov.in go to My Profile → Manage API Access → Yes, and pick a duration (up to 30 days).
          </p>
        </div>
        <div className="rounded-lg bg-muted/50 p-3 text-sm">
          {s.session.active ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <span className="font-semibold text-emerald-700">Connected</span> ({s.session.mode}) until{' '}
                {new Date(s.session.expiresAt!).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}
              </span>
              <Button size="sm" variant="outline" onClick={() => logout.mutate()}><LogOut className="h-4 w-4" /> Log out</Button>
            </div>
          ) : (
            <div className="space-y-3">
              <Button onClick={() => otpReq.mutate()} disabled={otpReq.isPending || !s.company.aspSet}>
                1. Send OTP
              </Button>
              {s.session.otpRequestedAt && (
                <p className="text-xs text-muted-foreground">OTP requested {new Date(s.session.otpRequestedAt).toLocaleTimeString('en-IN')}</p>
              )}
              <div className="flex gap-2">
                <Input value={otp} onChange={(e) => setOtp(e.target.value)} placeholder="6-digit OTP" inputMode="numeric" maxLength={6} className="w-40" />
                <Button onClick={() => login.mutate()} disabled={login.isPending || otp.replace(/\D/g, '').length !== 6}>2. Log in</Button>
              </div>
              <p className="text-xs text-muted-foreground">A login lasts about 6 hours. Log in, then download. Each OTP and login costs about 1 credit in LIVE.</p>
            </div>
          )}
        </div>
      </div>

      <div className="space-y-4 rounded-xl border p-5">
        <h3 className="font-semibold">Automations</h3>
        <Explainer>All are off by default because each one uses credits or sends WhatsApp messages. The automatic downloads need the portal to be logged in at that time. If it isn't, the owners get a WhatsApp asking them to log in.</Explainer>
        {toggle('auto2bEnabled', 'Download GSTR-2B on the 14th', 'Last month\'s 2B, then a WhatsApp summary to the owners.')}
        {toggle('auto2aEnabled', 'Download GSTR-2A on the 5th and 10th', 'Shows who hasn\'t filed before their deadline.')}
        {toggle('chaserEnabled', 'Weekly supplier reminders (Mondays)', 'WhatsApp to suppliers with missing bills. Needs the gst_itc_reminder template approved.')}
        {toggle('holdbackEnabled', 'Show GST hold-back on Payments', 'Warns when a payment includes GST the supplier hasn\'t reported.')}
        <div className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Sales side</div>
        {toggle('gstr1AlertEnabled', 'GSTR-1 pre-check on the 9th', 'Free. WhatsApp to the owners listing what to fix before RVP\'s GSTR-1 is due on the 11th.')}
        {toggle('autoGstr1Enabled', 'Download GSTR-1 on the 10th', 'About 2 credits. Compares the portal with the sales register, then WhatsApps the owners.')}
        {toggle('buyerGuardEnabled', 'Buyer GSTIN guard on Raise Invoice', 'Free. Warns about a missing, mistyped or cancelled buyer GSTIN before the invoice number is taken.')}
        <div className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">GSTR-3B & payment</div>
        {toggle('cashAlertEnabled', 'Cash-needed WhatsApp on the 15th', 'How much to deposit by the 20th, per IGST/CGST/SGST. Free from the books; reads the portal balance (1 credit) when logged in.')}
        <div className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Compliance</div>
        {toggle('noticeAlertEnabled', 'Compliance alarms on WhatsApp (daily, 9:30)', 'Returns past due and not marked filed, DRC-01B/01C mismatch triggers and notice reply dates. Each alarm is sent once. Free: no portal calls.')}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Hold back GST</Label>
            <select
              value={form.holdbackMode}
              onChange={(e) => save.mutate({ holdbackMode: e.target.value as HubConfig['holdbackMode'] })}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="OVERDUE">Only after the supplier's deadline (11th)</option>
              <option value="ALL">On every bill until it's in 2B</option>
            </select>
          </div>
          <NumberSetting label="Remind a supplier at most every (days)" value={form.chaserIntervalDays} onSave={(v) => save.mutate({ chaserIntervalDays: v })} />
          <NumberSetting label="Warn about unpaid bills after (days)" value={form.itcAgeWarnDays} onSave={(v) => save.mutate({ itcAgeWarnDays: v })} />
          <NumberSetting label="Max LIVE calls per month (credit guard)" value={form.liveCallCap} onSave={(v) => save.mutate({ liveCallCap: v })} />
          <NumberSetting label="Re-check a buyer's GSTIN after (days)" value={form.buyerRecheckDays} onSave={(v) => save.mutate({ buyerRecheckDays: v })} />
        </div>
      </div>

      <div className="space-y-3 rounded-xl border p-5 lg:col-span-2">
        <h3 className="font-semibold">Recent GST portal calls ({s.credits.totalCalls} total)</h3>
        {s.recentCalls.length === 0 ? (
          <p className="text-sm text-muted-foreground">No calls yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Call</TableHead>
                  <TableHead>Mode</TableHead>
                  <TableHead>For</TableHead>
                  <TableHead>Result</TableHead>
                  <TableHead>By</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {s.recentCalls.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="whitespace-nowrap">{shortDate(c.createdAt)} {new Date(c.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</TableCell>
                    <TableCell>{c.action}</TableCell>
                    <TableCell>{c.mode}</TableCell>
                    <TableCell className="font-mono text-xs">{c.period ? periodLabel(c.period) : c.target ?? ''}</TableCell>
                    <TableCell className={c.ok ? 'text-emerald-700' : 'text-rose-600'} title={c.error ?? ''}>{c.ok ? 'OK' : (c.error ?? 'Failed').slice(0, 80)}</TableCell>
                    <TableCell>{c.userName ?? ''}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
}

function NumberSetting({ label, value, onSave }: { label: string; value: number; onSave: (v: number) => void }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <div className="flex gap-2">
        <Input type="number" value={v} onChange={(e) => setV(e.target.value)} className="w-28" />
        <Button size="sm" variant="outline" disabled={String(value) === v} onClick={() => onSave(Number(v))}>Save</Button>
      </div>
    </div>
  );
}
