import { useId, useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  KeyRound, LogOut, RefreshCw, FileCheck2, UserX, Coins, ReceiptText, HeartPulse, Wallet, ShieldCheck,
  FileSpreadsheet, Scale, CalendarCheck, type LucideIcon,
} from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { rupees as rupeesRaw, shortDate } from '@/lib/format';

/** GST Hub shows whole rupees: paise add noise to tax figures read at a glance. */
const rupees = (v: number | string) => rupeesRaw(Math.round(Number(v) || 0));
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FieldCaption, Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useBills, BillsTab, ChaserTab, EarlyWarningTab, Explainer, HoldbackTab, ItcAgeTab, MismatchTab, SuppliersTab } from './GstHubTabs';
import { BuyersTab, SalesCheckTab } from './SalesTabs';
import { ThreeBTab } from './ThreeBTab';
import GstReport from '@/pages/Reports/GstReport';
import { Gstr1UploadTab } from './Gstr1UploadTab';
import { CalendarTab, LedgersTab } from './ComplianceTabs';
import { ClaimTab, CreditLostTab, Gstr9Tab } from './YearEndTabs';
import { periodLabel, recentPeriods, type HubConfig, type HubStatus } from './types';
import { confirmDialog } from '@/lib/confirm';
import { NativeSelect } from '@/components/ui/native-select';

type Section = {
  key: string;
  title: string;
  icon: LucideIcon;
  blurb: string;
  views?: ReadonlyArray<{ key: string; label: string }>;
};

/** Sidebar sections, in filing order: GSTR-1 → 2A/2B → health → 3B → ITC → GSTR-9. */
const SECTIONS: Section[] = [
  {
    key: 'sales', title: 'GSTR-1', icon: ReceiptText, blurb: 'Your sales return (due the 11th): upload it to the portal with HSN table 12, then check it against your books.',
    views: [{ key: 'upload', label: 'Prepare & Upload' }, { key: 'check', label: 'GSTR-1 Check' }],
  },
  {
    key: 'gstr2', title: 'GSTR-2A / 2B', icon: FileCheck2, blurb: 'Supplier bills as the portal sees them: 2A live as suppliers file, 2B fixed on the 14th.',
    views: [{ key: 'early', label: '2A Early Warning' }, { key: 'bills', label: '2B Check' }],
  },
  {
    key: 'health', title: 'GST Health', icon: HeartPulse, blurb: 'Mismatches, suppliers who have not filed, and how reliable each supplier and buyer is.',
    views: [
      { key: 'mismatch', label: 'Mismatches' },
      { key: 'chaser', label: 'Supplier Chaser' },
      { key: 'suppliers', label: 'Supplier Health' },
      { key: 'buyers', label: 'Buyer Health' },
    ],
  },
  {
    key: '3b', title: '3B & Payment', icon: Wallet, blurb: 'Monthly summary return, the exact cash needed by the 20th, and the full output-vs-input tax working with registers.',
    views: [{ key: 'pay', label: '3B & Payment' }, { key: 'summary', label: 'GST Summary & Registers' }],
  },
  {
    key: 'itc', title: 'ITC Protection', icon: ShieldCheck, blurb: 'Keep your input credit safe: hold back GST, watch the 180-day rule, and claim before the deadline.',
    views: [
      { key: 'holdback', label: 'GST Hold-back' },
      { key: 'age', label: '180-Day Rule' },
      { key: 'lost', label: 'Credit Lost' },
      { key: 'claim', label: 'Last Date to Claim' },
    ],
  },
  { key: 'gstr9', title: 'GSTR-9 Draft', icon: FileSpreadsheet, blurb: 'Annual return draft built from your 12 months of GSTR-1 and 3B.' },
  { key: 'ledgers', title: 'Portal vs Books', icon: Scale, blurb: 'Cash, credit and liability ledgers on the portal compared with your books.' },
  { key: 'calendar', title: 'Calendar & Notices', icon: CalendarCheck, blurb: 'Filing due dates and GST notices.' },
  { key: 'settings', title: 'GST Login & Settings', icon: KeyRound, blurb: 'GST portal login, TaxPro credits and hub settings.' },
];

/** Old one-page-per-tab URLs (e.g. /gst-hub/holdback) → their new section + view. */
function resolve(raw: string | undefined): { section: Section; legacyView?: string } {
  const direct = SECTIONS.find((x) => x.key === raw);
  if (direct) return { section: direct };
  const owner = SECTIONS.find((x) => x.views?.some((v) => v.key === raw));
  if (owner) return { section: owner, legacyView: raw };
  return { section: SECTIONS[0] };
}

export default function GstHubPage() {
  const { tab: rawTab } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { section, legacyView } = resolve(rawTab);
  const views = section.views ?? [];
  const view = views.find((v) => v.key === (legacyView ?? params.get('view')))?.key ?? views[0]?.key;

  // Rewrite an old deep link (or bare /gst-hub) to the section URL so the sidebar highlights it.
  useEffect(() => {
    if (rawTab !== section.key) {
      navigate(`/gst-hub/${section.key}${legacyView ? `?view=${legacyView}` : ''}`, { replace: true });
    }
  }, [rawTab, section.key, legacyView, navigate]);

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
  const goSettings = () => navigate('/gst-hub/settings');
  const sessionActive = !!s?.session.active;

  const body = (() => {
    switch (view ?? section.key) {
      case 'check': return <SalesCheckTab sessionActive={sessionActive} goSettings={goSettings} />;
      case 'upload': return <Gstr1UploadTab goSettings={goSettings} />;
      case 'early': return <EarlyWarningTab period={period || s?.suggestedPeriod || ''} busy={pull.isPending} onDownload2a={() => pull.mutate('2a')} />;
      case 'bills': return <BillsTab />;
      case 'mismatch': return <MismatchTab />;
      case 'chaser': return <ChaserTab />;
      case 'suppliers': return <SuppliersTab />;
      case 'buyers': return <BuyersTab />;
      case 'pay': return <ThreeBTab goSettings={goSettings} />;
      case 'summary': return <GstReport embedded />;
      case 'holdback': return <HoldbackTab />;
      case 'age': return <ItcAgeTab warnDays={s?.config.itcAgeWarnDays ?? 150} />;
      case 'lost': return <CreditLostTab />;
      case 'claim': return <ClaimTab />;
      case 'gstr9': return <Gstr9Tab sessionActive={sessionActive} goSettings={goSettings} />;
      case 'ledgers': return <LedgersTab sessionActive={sessionActive} goSettings={goSettings} />;
      case 'calendar': return <CalendarTab />;
      case 'settings':
        return s ? (
          <div className="space-y-6"><CreditsCard s={s} /><SettingsTab s={s} /></div>
        ) : (
          <div className="p-8 text-center text-sm text-muted-foreground">{status.isError ? getErrorMessage(status.error) : 'Loading…'}</div>
        );
      default: return null;
    }
  })();

  return (
    <div className="space-y-6">
      <PageHeader
        icon={section.icon}
        title={section.title}
        description={section.blurb}
        actions={s && <SessionBadge s={s} onClick={goSettings} />}
      />

      {section.key === 'gstr2' && s && (
        <PortalDownloadBar s={s} period={period} setPeriod={setPeriod} pull={(k) => pull.mutate(k)} busy={pull.isPending} goSettings={goSettings} />
      )}
      {section.key === 'health' && <NoGstinWarning onFix={() => setParams({ view: 'suppliers' })} />}

      {views.length > 0 ? (
        <Tabs value={view} onValueChange={(v) => setParams({ view: v })} className="space-y-6">
          <div className="overflow-x-auto">
            <TabsList className="bg-card border shadow-sm">
              {views.map((v) => (
                <TabsTrigger key={v.key} value={v.key} className="text-sm font-semibold whitespace-nowrap">{v.label}</TabsTrigger>
              ))}
            </TabsList>
          </div>
          <TabsContent value={view!}>{body}</TabsContent>
        </Tabs>
      ) : (
        body
      )}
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

function NoGstinWarning({ onFix }: { onFix: () => void }) {
  const sum = useBills().data?.summary;
  if (!sum || sum.noGstin.count === 0) return null;
  return (
    <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm dark:bg-amber-950/30">
      <div className="flex items-start gap-2">
        <UserX className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
        <div>
          <b>{sum.noGstin.count} of {sum.totalBills} GST bills</b> are from {sum.noGstin.parties.length} supplier(s) with no GSTIN saved in Parties. The
          ERP can't match them against GSTR-2B, so their GST ({rupees(sum.noGstin.gst)}) can't be protected.{' '}
          <Button variant="link" size="inline" className="font-semibold" onClick={onFix}>
            Add GSTINs in Supplier Health →
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Pull GSTR-2B / 2A from the portal for a month (moved here from the old Overview). */
function PortalDownloadBar({
  s, period, setPeriod, pull, busy, goSettings,
}: {
  s: HubStatus; period: string; setPeriod: (p: string) => void; pull: (k: '2b' | '2a') => void; busy: boolean; goSettings: () => void;
}) {
  const sum = useBills().data?.summary ?? { periods2b: [] as string[], periods2a: [] as string[] };
  return (
    <div className="glass rounded-2xl p-4 space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="gst-period">Month</Label>
          <NativeSelect
            id="gst-period"
            value={period}
            onChange={(e) => setPeriod(e.target.value)}
            className="h-9"
          >
            {recentPeriods(12).map((p) => (
              <option key={p} value={p}>{periodLabel(p)}</option>
            ))}
          </NativeSelect>
        </div>
        <Button onClick={() => pull('2b')} disabled={busy || !s.session.active}>
          <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} /> Download GSTR-2B
        </Button>
        <Button variant="outline" onClick={() => pull('2a')} disabled={busy || !s.session.active}>
          Download GSTR-2A
        </Button>
        <div className="ml-auto text-xs text-muted-foreground">
          2B: {sum.periods2b.length ? sum.periods2b.map(periodLabel).join(', ') : 'none yet'}
          <br />
          2A: {sum.periods2a.length ? sum.periods2a.map(periodLabel).join(', ') : 'none yet'}
        </div>
      </div>
      {!s.session.active && (
        <p className="text-sm text-muted-foreground">
          Log in to the GST portal first (one OTP to the registered mobile) in{' '}
          <Button variant="link" size="inline" onClick={goSettings}>GST Login & Settings</Button>.
        </p>
      )}
    </div>
  );
}

function CreditsCard({ s }: { s: HubStatus }) {
  const renewals = s.credits.renewalsThisMonth ?? 0;
  return (
    <div className="glass rounded-2xl p-5 space-y-2 max-w-xl">
      <h3 className="flex items-center gap-2 font-semibold"><Coins className="h-4 w-4" /> TaxPro usage</h3>
      <div className="text-3xl font-bold">
        {s.credits.liveThisMonth + renewals}
        <span className="text-base font-normal text-muted-foreground"> live calls this month</span>
      </div>
      <p className="text-xs text-muted-foreground">
        {s.credits.liveThisMonth} downloads and checks, {renewals} automatic login renewals. Sandbox calls are free and not counted. There is no
        monthly limit, so keep an eye on the balance in your TaxPro account.
      </p>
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
      <div className="glass rounded-2xl space-y-4 p-5">
        <h3 className="flex items-center gap-2 font-semibold"><KeyRound className="h-4 w-4" /> GST portal login</h3>
        {!s.company.aspSet && (
          <div className="rounded-lg border border-rose-300 bg-rose-50 p-3 text-sm dark:bg-rose-950/30">
            TaxPro ASP ID and password are not set. Fill them in Settings → TaxPro (the same ones used for e-invoice).
          </div>
        )}
        <div className="space-y-1.5">
          <FieldCaption id="gst-hub-mode">Mode</FieldCaption>
          <div role="group" aria-labelledby="gst-hub-mode" className="flex gap-2">
            {(['SANDBOX', 'LIVE'] as const).map((m) => (
              <Button
                key={m}
                size="sm"
                variant={form.mode === m ? 'default' : 'outline'}
                onClick={async () => {
                  if (m === 'LIVE' && !await confirmDialog('LIVE mode uses real TaxPro credits and RVP\'s real GST account. Switch to LIVE?')) return;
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
                <span className="block text-xs text-muted-foreground">
                  {s.session.autoRenew
                    ? 'Renews itself every ~6 hours, with no new OTP, until the API access period you set on gst.gov.in (up to 30 days) runs out.'
                    : 'Auto-renew runs only on the live server, so this copy ends after 6 hours.'}
                </span>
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
              <p className="text-xs text-muted-foreground">Each login is a 6-hour session that the ERP renews by itself, so one OTP lasts for the API access period set on gst.gov.in (up to 30 days). Each OTP and login costs about 1 credit in LIVE.</p>
            </div>
          )}
        </div>
      </div>

      <div className="glass rounded-2xl space-y-4 p-5">
        <h3 className="font-semibold">Automations</h3>
        <Explainer>All are off by default because each one uses credits or sends WhatsApp messages. The automatic downloads need the portal to be logged in at that time. If it isn't, the owners get a WhatsApp asking them to log in.</Explainer>
        {toggle('auto2bEnabled', 'Download GSTR-2B on the 14th', 'Last month\'s 2B, then a WhatsApp summary to the owners.')}
        {toggle('auto2aEnabled', 'Download GSTR-2A on the 5th and 10th', 'Shows who hasn\'t filed before their deadline.')}
        {toggle('chaserEnabled', 'Weekly supplier reminders (Mondays)', 'WhatsApp to suppliers with missing bills. Needs the gst_itc_reminder template approved.')}
        {toggle('holdbackEnabled', 'Show GST hold-back on Payments', 'Warns when a payment includes GST the supplier hasn\'t reported.')}
        <div className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Sales side</div>
        {toggle('gstr1AlertEnabled', 'GSTR-1 pre-check on the 9th', 'Free. WhatsApp to the owners listing what to fix before RVP\'s GSTR-1 is due on the 11th.')}
        {toggle('autoGstr1Enabled', 'Automate GSTR-1', "On the 9th at 10:30 uploads last month's GSTR-1 (with HSN table 12) as a draft and WhatsApps the owners to file it with the EVC; on the 10th downloads it back and compares with the books. About 3-4 credits a month.")}
        {toggle('buyerGuardEnabled', 'Buyer GSTIN guard on Raise Invoice', 'Free. Warns about a missing, mistyped or cancelled buyer GSTIN before the invoice number is taken.')}
        <div className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">GSTR-3B & payment</div>
        {toggle('cashAlertEnabled', 'Cash-needed WhatsApp on the 15th', 'How much to deposit by the 20th, per IGST/CGST/SGST. Free from the books; reads the portal balance (1 credit) when logged in.')}
        <div className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Compliance</div>
        {toggle('noticeAlertEnabled', 'Compliance alarms on WhatsApp (daily, 9:30)', 'Returns past due and not marked filed, DRC-01B/01C mismatch triggers and notice reply dates. Each alarm is sent once. Free: no portal calls.')}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="gst-hub-hold-back-gst">Hold back GST</Label>
            <NativeSelect id="gst-hub-hold-back-gst"
              value={form.holdbackMode}
              onChange={(e) => save.mutate({ holdbackMode: e.target.value as HubConfig['holdbackMode'] })}
              className="h-9 w-full"
            >
              <option value="OVERDUE">Only after the supplier's deadline (11th)</option>
              <option value="ALL">On every bill until it's in 2B</option>
            </NativeSelect>
          </div>
          <NumberSetting label="Remind a supplier at most every (days)" value={form.chaserIntervalDays} onSave={(v) => save.mutate({ chaserIntervalDays: v })} />
          <NumberSetting label="Warn about unpaid bills after (days)" value={form.itcAgeWarnDays} onSave={(v) => save.mutate({ itcAgeWarnDays: v })} />
          <NumberSetting label="Re-check a buyer's GSTIN after (days)" value={form.buyerRecheckDays} onSave={(v) => save.mutate({ buyerRecheckDays: v })} />
        </div>
      </div>

      <div className="glass rounded-2xl space-y-3 p-5 lg:col-span-2">
        <h3 className="font-semibold">Recent GST portal calls ({s.credits.totalCalls} total)</h3>
        {s.recentCalls.length === 0 ? (
          <p className="text-sm text-muted-foreground">No calls yet.</p>
        ) : (
          <div className="glass rounded-2xl overflow-x-auto">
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
  const fieldId = useId();
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  return (
    <div className="space-y-1.5">
      <Label htmlFor={`${fieldId}-field`}>{label}</Label>
      <div className="flex gap-2">
        <Input id={`${fieldId}-field`} type="number" value={v} onChange={(e) => setV(e.target.value)} className="w-28" />
        <Button size="sm" variant="outline" disabled={String(value) === v} onClick={() => onSave(Number(v))}>Save</Button>
      </div>
    </div>
  );
}
