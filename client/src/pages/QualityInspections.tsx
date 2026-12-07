import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  CheckCircle2, ClipboardCheck, Copy, FileText, HardDrive, Link2, Loader2, Lock, MessageCircle, Plus, QrCode, RotateCcw, Send, Settings2, ShieldCheck, Trash2, Video, XCircle,
} from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Segmented } from '@/components/ui/segmented';
import { Combobox } from '@/components/ui/combobox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { usePagedRows } from '@/lib/usePagedRows';
import QualitySuppliers from './QualitySuppliers';
import { BayQrDialog } from './QualityBayQr';
import { QualityAiPanel, type AiAssessment } from './QualityAiPanel';

/**
 * Quality Inspections: black-seed lorries checked at unloading by the hamali
 * team through a one-time phone link. Owners open the inspection here, send
 * the link, then review the photos/videos and ratings and approve, reject or
 * ask for a re-shoot. Phase 2 sends the approved report to the party.
 */

type Status = 'AWAITING_UPLOAD' | 'RESHOOT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'SENT_TO_PARTY';

interface Row {
  id: string; lorryNumber: string; poNumber: string | null; purchaseOrderId: string; partyName: string;
  stockInId: string | null; status: Status; score: number | null; grade: string | null;
  totalBags: number | null; damagedBags: number | null; wetBags: number | null;
  photos: number; videos: number; coverUrl: string | null; tokenExpiresAt: string | null;
  aiFlags: number; aiChecked: boolean;
  origin: 'MANUAL' | 'FIRST_WEIGHT'; linkRenewals: number;
  submittedAt: string | null; approvedAt: string | null; createdAt: string;
}

interface Summary {
  counts: Record<Status, number>;
  storage: { photoBytes: number; videoBytes: number; photos: number; videos: number; limitBytes: number };
  retention: { enabled: boolean; videoDays: number; photoDays: number; lastRunAt: string | null };
  avgScore30d: number | null;
  scored30d: number;
}

interface Param { id?: string; key: string; label: string; labelHi: string | null; labelBho: string | null; hint: string | null; weight: number; active: boolean; higherIsBetter: boolean }
interface Slot { key: string; kind: 'PHOTO' | 'VIDEO'; label: string; required: boolean; max: number }
interface Media {
  id: string; kind: 'PHOTO' | 'VIDEO'; slot: string; mime: string; bytes: number; durationSec: number | null;
  includeInReport: boolean; thumbUrl: string | null; url: string | null; purged?: boolean;
}
interface Detail {
  id: string; lorryNumber: string; status: Status; ratings: Record<string, number>; inspectorRatings: Record<string, number> | null;
  totalBags: number | null; damagedBags: number | null; wetBags: number | null;
  inspectorName: string | null; inspectorRemarks: string | null; score: number | null; grade: string | null;
  ownerRemarks: string | null; reshootReason: string | null; rejectReason: string | null;
  deductionKg: number | null; deductionAmount: number | null; submittedAt: string | null; approvedAt: string | null;
  reviewedBy: string | null; createdBy: string | null; createdAt: string; tokenExpiresAt: string | null;
  purchaseOrderId: string;
  purchaseOrder: { poNumber: string | null; poDate: string; pricePerKg: number };
  party: { name: string; phone: string | null };
  stockIn: { id: string; arrivalDate: string; rvpKataKg: number } | null;
  media: Media[]; parameters: Param[]; slots: Slot[];
  keepMedia: boolean;
  origin: 'MANUAL' | 'FIRST_WEIGHT'; linkRenewals: number;
  aiAssessment: AiAssessment | null; aiAssessedAt: string | null; aiError: string | null;
  reportCardUrl: string | null; reportLinkActive: boolean; sentToPartyAt: string | null; sentBy: string | null; sends: SendLog[];
}
interface Options {
  purchaseOrders: Array<{
    id: string; poNumber: string | null; poDate: string; tonnageKg: number; party: { id: string; name: string };
    /** Likely lorries for this PO, best first (on the scale now, booked, stocked in); already-inspected ones left out. */
    lorries: Array<{ lorryNumber: string; source: LorrySource; at: string | null }>;
  }>;
  hamaliTeams: Array<{ id: string; name: string; phone: string | null }>;
}
type LorrySource = 'ON_SCALE' | 'BOOKED' | 'STOCKED_IN';
const LORRY_SOURCE_LABEL: Record<LorrySource, string> = { ON_SCALE: 'on scale now', BOOKED: 'booked', STOCKED_IN: 'stocked in' };

interface SendOutcome { ok: boolean; skipped?: boolean; error?: string }
interface LinkResult { token: string; link: string; tokenExpiresAt: string; notified?: SendOutcome | null }
interface SendLog { id: string; template: string; phone: string | null; status: string; errorMessage: string | null; createdAt: string }
interface PartySendResult { report: SendOutcome; videos: SendOutcome[]; videoNote?: string; link: string }
interface OwnerVideoResult { videos: SendOutcome[]; note?: string }

const TEMPLATE_LABEL: Record<string, string> = {
  QC_UPLOAD_LINK: 'Link to hamali team',
  QC_OWNER_REVIEW: 'Owner review alert',
  QC_REPORT_PHOTO: 'PDF report to party',
  QC_REPORT_VIDEO: 'Video to party',
};

function outcomeText(o: SendOutcome | null | undefined): { text: string; tone: 'ok' | 'warn' | 'bad' } | null {
  if (!o) return null;
  if (o.ok) return { text: 'Sent on WhatsApp', tone: 'ok' };
  if (o.skipped) return { text: `Not sent automatically (${o.error ?? 'WhatsApp template not set up'})`, tone: 'warn' };
  return { text: `WhatsApp failed: ${o.error ?? 'unknown error'}`, tone: 'bad' };
}

const TONE_CLS = { ok: 'text-emerald-700', warn: 'text-amber-700', bad: 'text-red-700' } as const;

const STATUS_META: Record<Status, { label: string; variant: 'warning' | 'soft' | 'success' | 'destructive' | 'secondary' | 'outline' }> = {
  AWAITING_UPLOAD: { label: 'Awaiting upload', variant: 'secondary' },
  RESHOOT: { label: 'Re-shoot', variant: 'warning' },
  SUBMITTED: { label: 'To review', variant: 'warning' },
  APPROVED: { label: 'Approved', variant: 'success' },
  REJECTED: { label: 'Rejected', variant: 'destructive' },
  SENT_TO_PARTY: { label: 'Sent to party', variant: 'success' },
};

const GRADE_CLS: Record<string, string> = {
  A: 'bg-emerald-600 text-white', B: 'bg-lime-500 text-white', C: 'bg-amber-500 text-white', D: 'bg-red-600 text-white',
};

/** Colour for a 0-100 % rating (higher is better), banded like the grade. */
function ratingColor(v: number | undefined): string {
  if (v === undefined) return '#94a3b8';
  if (v >= 85) return '#059669';
  if (v >= 70) return '#65a30d';
  if (v >= 50) return '#d97706';
  if (v >= 30) return '#ea580c';
  return '#dc2626';
}

const fmtMB =(b: number) => `${(b / 1048576).toFixed(b < 10 * 1048576 ? 1 : 0)} MB`;
const fmtDate = (s: string | null) => (s ? new Date(s).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '-');

/** Link for the hamali team, built on this site's own origin (works locally and in production). */
function linkFor(r: LinkResult) {
  return `${window.location.origin}/qc/${r.token}`;
}

function waShareUrl(phone: string | null | undefined, text: string) {
  const digits = (phone ?? '').replace(/\D/g, '');
  const to = digits.length === 10 ? `91${digits}` : digits;
  return `https://wa.me/${to}?text=${encodeURIComponent(text)}`;
}

function linkMessage(lorry: string, link: string) {
  return `RVP quality check - lorry ${lorry}.\nUnloading ke time photo, video aur rating yahan bhejiye:\n${link}`;
}

export default function QualityInspections() {
  const qc = useQueryClient();
  const [status, setStatus] = useState<'ALL' | Status>('ALL');
  const [view, setView] = useState<'INSPECTIONS' | 'SUPPLIERS'>('INSPECTIONS');
  const [createOpen, setCreateOpen] = useState(false);
  const [paramsOpen, setParamsOpen] = useState(false);
  const [bayOpen, setBayOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [shareLink, setShareLink] = useState<{ lorry: string; result: LinkResult } | null>(null);
  // ?open=<id> - the owners' WhatsApp review alert links straight to an inspection.
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    const id = params.get('open');
    if (id) {
      setOpenId(id);
      params.delete('open');
      setParams(params, { replace: true });
    }
  }, [params, setParams]);

  const list = useQuery({
    queryKey: ['quality-inspections', status],
    queryFn: () => api<Row[]>(`/quality-inspections${status === 'ALL' ? '' : `?status=${status}`}`),
  });
  const summary = useQuery({ queryKey: ['quality-summary'], queryFn: () => api<Summary>('/quality-inspections/summary') });
  const options = useQuery({ queryKey: ['quality-options'], queryFn: () => api<Options>('/quality-inspections/options'), staleTime: 60_000 });
  const paged = usePagedRows(list.data, 50);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['quality-inspections'] });
    void qc.invalidateQueries({ queryKey: ['quality-summary'] });
    void qc.invalidateQueries({ queryKey: ['quality-inspection'] });
  };

  const c = summary.data?.counts;
  const st = summary.data?.storage;
  const used = st ? st.photoBytes + st.videoBytes : 0;
  const usedPct = st ? Math.min(100, Math.round((used / st.limitBytes) * 100)) : 0;
  const hamaliPhone = options.data?.hamaliTeams.find((h) => h.phone)?.phone ?? null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Quality Inspections"
        icon={ClipboardCheck}
        description="Unloading checks by Bikash & team: photos, videos and ratings for owner approval."
        actions={
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setBayOpen(true)}><QrCode className="mr-1.5 h-4 w-4" />Bay QR</Button>
            <Button variant="outline" onClick={() => setParamsOpen(true)}><Settings2 className="mr-1.5 h-4 w-4" />Parameters</Button>
            <Button onClick={() => setCreateOpen(true)}><Plus className="mr-1.5 h-4 w-4" />New inspection</Button>
          </div>
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Waiting for upload" value={c ? c.AWAITING_UPLOAD + c.RESHOOT : '-'} icon={Link2} tone="taupe" />
        <StatCard label="To review" value={c?.SUBMITTED ?? '-'} icon={ClipboardCheck} tone="amber" hint={c?.SUBMITTED ? 'Needs owner approval' : undefined} />
        <StatCard label="Avg score (30 days)" value={summary.data?.avgScore30d ?? '-'} icon={ShieldCheck} tone="forest"
          hint={summary.data ? `${summary.data.scored30d} lorries scored` : undefined} />
        <StatCard
          label="Media storage"
          value={st ? fmtMB(used) : '-'}
          icon={HardDrive}
          tone={usedPct >= 80 ? 'rose' : 'gold'}
          hint={st ? (
            <span className="block">
              <span className="mt-1 block h-1.5 w-full overflow-hidden rounded bg-muted">
                <span className={`block h-full ${usedPct >= 80 ? 'bg-rose-500' : 'bg-emerald-600'}`} style={{ width: `${usedPct}%` }} />
              </span>
              <span className="mt-1 block">{usedPct}% of {fmtMB(st.limitBytes)} budget · {st.photos} photos, {st.videos} videos</span>
              {summary.data?.retention && (
                <span className="mt-0.5 block">
                  {summary.data.retention.enabled
                    ? `Auto-cleanup: videos ${summary.data.retention.videoDays}d, photos ${summary.data.retention.photoDays}d${summary.data.retention.lastRunAt ? ` · last ${fmtDate(summary.data.retention.lastRunAt)}` : ''}`
                    : 'Auto-cleanup is off'}
                </span>
              )}
            </span>
          ) : undefined}
        />
      </div>

      <Segmented<'INSPECTIONS' | 'SUPPLIERS'>
        value={view}
        onValueChange={setView}
        options={[{ value: 'INSPECTIONS', label: 'Inspections' }, { value: 'SUPPLIERS', label: 'Suppliers' }]}
      />

      {view === 'SUPPLIERS' ? <QualitySuppliers /> : (<>
      <Segmented<'ALL' | Status>
        value={status}
        onValueChange={setStatus}
        options={[
          { value: 'ALL', label: 'All' },
          { value: 'SUBMITTED', label: 'To review', count: c?.SUBMITTED },
          { value: 'AWAITING_UPLOAD', label: 'Awaiting', count: c?.AWAITING_UPLOAD },
          { value: 'RESHOOT', label: 'Re-shoot', count: c?.RESHOOT },
          { value: 'APPROVED', label: 'Approved', count: c?.APPROVED },
          { value: 'SENT_TO_PARTY', label: 'Sent', count: c?.SENT_TO_PARTY },
          { value: 'REJECTED', label: 'Rejected', count: c?.REJECTED },
        ]}
      />

      <div className="rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-16" />
              <TableHead>Lorry</TableHead>
              <TableHead>Party / PO</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Score</TableHead>
              <TableHead className="text-right">Damaged bags</TableHead>
              <TableHead>Media</TableHead>
              <TableHead>Opened</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.isLoading && (
              <TableRow><TableCell colSpan={8} className="py-10 text-center text-muted-foreground"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></TableCell></TableRow>
            )}
            {list.data?.length === 0 && (
              <TableRow><TableCell colSpan={8} className="py-10 text-center text-muted-foreground">No inspections yet. Click "New inspection" when a lorry arrives.</TableCell></TableRow>
            )}
            {paged.pageRows.map((r) => (
              <TableRow key={r.id} className="cursor-pointer" onClick={() => setOpenId(r.id)}>
                <TableCell>
                  {r.coverUrl
                    ? <img src={r.coverUrl} alt="" loading="lazy" className="h-10 w-10 rounded object-cover" />
                    : <div className="h-10 w-10 rounded bg-muted" />}
                </TableCell>
                <TableCell className="font-medium">
                  {r.lorryNumber}
                  {r.origin === 'FIRST_WEIGHT' && (
                    <span className="ml-1.5 rounded bg-sky-100 px-1 py-0.5 text-[10px] font-semibold text-sky-800 dark:bg-sky-950/40 dark:text-sky-300" title="Started automatically when the loaded lorry was weighed in">AUTO</span>
                  )}
                  {r.linkRenewals > 0 && (r.status === 'AWAITING_UPLOAD' || r.status === 'RESHOOT') && (
                    <span className="ml-1 text-[10px] text-muted-foreground" title="Link re-sent automatically because nobody submitted in 24 h">↻{r.linkRenewals}</span>
                  )}
                </TableCell>
                <TableCell>
                  <div>{r.partyName}</div>
                  <div className="text-xs text-muted-foreground">{r.poNumber ?? '-'}{r.stockInId ? ' · stocked in' : ''}</div>
                </TableCell>
                <TableCell>
                  <span className="inline-flex flex-wrap items-center gap-1">
                    <Badge variant={STATUS_META[r.status].variant}>{STATUS_META[r.status].label}</Badge>
                    {r.aiFlags > 0 && (
                      <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-300" title="The AI check disagrees with the inspector or found a problem">
                        AI ⚠ {r.aiFlags}
                      </span>
                    )}
                  </span>
                </TableCell>
                <TableCell className="text-right">
                  {r.grade ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="tabular-nums">{r.score}</span>
                      <span className={`rounded px-1.5 text-xs font-bold ${GRADE_CLS[r.grade] ?? ''}`}>{r.grade}</span>
                    </span>
                  ) : '-'}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {r.damagedBags ?? '-'}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">{r.photos} photos{r.videos ? `, ${r.videos} video${r.videos > 1 ? 's' : ''}` : ''}</TableCell>
                <TableCell className="text-sm text-muted-foreground">{fmtDate(r.createdAt)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <PaginationBar {...paged} />
      </div>
      </>)}

      <CreateDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        options={options.data}
        onCreated={(lorry, result) => { invalidate(); setCreateOpen(false); setShareLink({ lorry, result }); }}
      />
      <ShareLinkDialog value={shareLink} phone={hamaliPhone} onClose={() => setShareLink(null)} />
      <ParametersDialog open={paramsOpen} onOpenChange={setParamsOpen} />
      <BayQrDialog open={bayOpen} onOpenChange={setBayOpen} />
      {openId && (
        <DetailDialog
          id={openId}
          onClose={() => setOpenId(null)}
          onChanged={invalidate}
          onLink={(lorry, result) => setShareLink({ lorry, result })}
        />
      )}
    </div>
  );
}

function CreateDialog({ open, onOpenChange, options, onCreated }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  options: Options | undefined;
  onCreated: (lorry: string, r: LinkResult) => void;
}) {
  const [poId, setPoId] = useState('');
  const [lorry, setLorry] = useState('');
  // True while the lorry box holds our suggestion rather than something typed,
  // so picking another PO replaces a suggestion but never what the user typed.
  const [lorryAuto, setLorryAuto] = useState(true);
  const [notify, setNotify] = useState(true);
  useEffect(() => { if (open) { setPoId(''); setLorry(''); setLorryAuto(true); setNotify(true); } }, [open]);

  const selectedPo = options?.purchaseOrders.find((p) => p.id === poId);
  const candidates = selectedPo?.lorries ?? [];

  const pickPo = (id: string) => {
    setPoId(id);
    const first = options?.purchaseOrders.find((p) => p.id === id)?.lorries[0];
    if (lorryAuto || lorry.trim() === '') {
      setLorry(first?.lorryNumber ?? '');
      setLorryAuto(true);
    }
  };

  const poOptions = useMemo(() => (options?.purchaseOrders ?? []).map((p) => {
    const onScale = p.lorries.find((l) => l.source === 'ON_SCALE');
    return {
      value: p.id,
      label: `${p.poNumber ?? 'PO'} · ${p.party.name}`,
      hint: `${new Date(p.poDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })} · ${(p.tonnageKg / 1000).toFixed(1)} t${onScale ? ` · on scale: ${onScale.lorryNumber}` : ''}`,
    };
  }), [options]);

  const create = useMutation({
    mutationFn: () => api<LinkResult>('/quality-inspections', { method: 'POST', body: { purchaseOrderId: poId, lorryNumber: lorry, notify } }),
    onSuccess: (r) => onCreated(lorry.toUpperCase(), r),
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New quality inspection</DialogTitle>
          <DialogDescription>Creates a one-time link (valid 24 hours) for the hamali team to upload photos, videos and ratings for this lorry.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>Purchase order</Label>
            <Combobox options={poOptions} value={poId} onChange={pickPo} placeholder="Pick the PO" searchPlaceholder="Search PO or party" />
          </div>
          <div className="space-y-1.5">
            <Label>Lorry number</Label>
            <Input value={lorry} onChange={(e) => { setLorry(e.target.value.toUpperCase()); setLorryAuto(false); }} placeholder="AP03 TX 1234" />
            {poId && candidates.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {candidates.map((c) => {
                  const on = c.lorryNumber.replace(/\s+/g, '') === lorry.replace(/\s+/g, '');
                  return (
                    <button key={c.lorryNumber} type="button"
                      onClick={() => { setLorry(c.lorryNumber); setLorryAuto(true); }}
                      className={`rounded-full border px-2.5 py-0.5 text-xs ${on ? 'border-primary bg-primary/10 font-semibold text-primary' : 'border-border text-muted-foreground hover:bg-muted'}`}>
                      {c.lorryNumber} <span className="opacity-70">· {LORRY_SOURCE_LABEL[c.source]}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {poId && candidates.length === 0 && (
              <p className="text-xs text-muted-foreground">No lorry found for this PO yet (not on the scale, booked or stocked in) - type it in.</p>
            )}
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
            Send the link to the hamali team on WhatsApp
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!poId || lorry.trim().length < 4 || create.isPending} onClick={() => create.mutate()}>
            {create.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}Create link
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ShareLinkDialog({ value, phone, onClose }: { value: { lorry: string; result: LinkResult } | null; phone: string | null; onClose: () => void }) {
  if (!value) return null;
  const link = linkFor(value.result);
  const msg = linkMessage(value.lorry, link);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Send the link to the hamali team</DialogTitle>
          <DialogDescription>Lorry {value.lorry} · valid until {fmtDate(value.result.tokenExpiresAt)}. Anyone with this link can upload for this lorry, so send it only to the team.</DialogDescription>
        </DialogHeader>
        {(() => {
          const o = outcomeText(value.result.notified);
          return o ? <p className={`text-sm font-medium ${TONE_CLS[o.tone]}`}>{o.tone === 'ok' ? '✓ ' : ''}{o.text}{o.tone === 'ok' ? ' to the hamali team.' : ' - send it with the buttons below.'}</p> : null;
        })()}
        <div className="break-all rounded-lg border bg-muted/40 p-3 font-mono text-xs">{link}</div>
        <DialogFooter className="gap-2 sm:justify-between">
          <Button variant="outline" onClick={() => { void navigator.clipboard.writeText(link).then(() => toast.success('Link copied')); }}>
            <Copy className="mr-1.5 h-4 w-4" />Copy link
          </Button>
          <Button asChild>
            <a href={waShareUrl(phone, msg)} target="_blank" rel="noreferrer">
              <MessageCircle className="mr-1.5 h-4 w-4" />Open in WhatsApp{phone ? '' : ' (pick contact)'}
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DetailDialog({ id, onClose, onChanged, onLink }: {
  id: string;
  onClose: () => void;
  onChanged: () => void;
  onLink: (lorry: string, r: LinkResult) => void;
}) {
  const detail = useQuery({ queryKey: ['quality-inspection', id], queryFn: () => api<Detail>(`/quality-inspections/${id}`) });
  const poOptions = useQuery({ queryKey: ['quality-options'], queryFn: () => api<Options>('/quality-inspections/options'), staleTime: 60_000 });
  const poChoices = useMemo(() => {
    const list = (poOptions.data?.purchaseOrders ?? []).map((p) => ({ value: p.id, label: `${p.poNumber ?? 'PO'} · ${p.party.name}` }));
    // Keep the current PO selectable even if it has dropped off the open list.
    const cur = detail.data;
    if (cur && !list.some((o) => o.value === cur.purchaseOrderId)) list.unshift({ value: cur.purchaseOrderId, label: `${cur.purchaseOrder.poNumber ?? 'PO'} · ${cur.party.name}` });
    return list;
  }, [poOptions.data, detail.data]);
  const changePo = useMutation({
    mutationFn: (purchaseOrderId: string) => api(`/quality-inspections/${id}`, { method: 'PATCH', body: { purchaseOrderId } }),
    onSuccess: () => { toast.success('PO changed'); void detail.refetch(); onChanged(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const d = detail.data;
  const [ratings, setRatings] = useState<Record<string, number>>({});
  const [counts, setCounts] = useState({ totalBags: '', damagedBags: '', wetBags: '' });
  const [remarks, setRemarks] = useState('');
  const [deductionKg, setDeductionKg] = useState('');
  const [deductionAmount, setDeductionAmount] = useState('');
  const [included, setIncluded] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState<{ kind: 'reshoot' | 'reject'; text: string } | null>(null);
  const [viewer, setViewer] = useState<Media | null>(null);
  // The inspector's ratings are read-only until the owner explicitly clicks
  // "Override", so a review never silently rewrites what the team recorded.
  const [overriding, setOverriding] = useState(false);

  useEffect(() => {
    if (!d) return;
    setRatings(d.ratings ?? {});
    setCounts({ totalBags: d.totalBags?.toString() ?? '', damagedBags: d.damagedBags?.toString() ?? '', wetBags: d.wetBags?.toString() ?? '' });
    setRemarks(d.ownerRemarks ?? '');
    setDeductionKg(d.deductionKg?.toString() ?? '');
    setDeductionAmount(d.deductionAmount?.toString() ?? '');
    setIncluded(new Set(d.media.filter((m) => m.includeInReport).map((m) => m.id)));
    setOverriding(false);
    setPdfUrl(null);
  }, [d]);

  const n = (v: string) => (v.trim() === '' ? null : Number(v));
  const saveBody = () => ({
    ratings,
    totalBags: n(counts.totalBags), damagedBags: n(counts.damagedBags), wetBags: n(counts.wetBags),
    ownerRemarks: remarks.trim() || null,
    deductionKg: n(deductionKg), deductionAmount: n(deductionAmount),
    includeMediaIds: [...included],
  });

  const done = (msg: string) => { toast.success(msg); onChanged(); void detail.refetch(); };
  const save = useMutation({
    mutationFn: () => api(`/quality-inspections/${id}`, { method: 'PATCH', body: saveBody() }),
    onSuccess: () => done('Saved'), onError: (e) => toast.error(getErrorMessage(e)),
  });
  const approve = useMutation({
    mutationFn: async () => {
      await api(`/quality-inspections/${id}`, { method: 'PATCH', body: saveBody() });
      return api(`/quality-inspections/${id}/approve`, { method: 'POST' });
    },
    onSuccess: () => done('Approved'), onError: (e) => toast.error(getErrorMessage(e)),
  });
  const act = useMutation({
    mutationFn: async (r: { kind: 'reshoot' | 'reject'; text: string }) =>
      api<LinkResult | { ok: true }>(`/quality-inspections/${id}/${r.kind}`, { method: 'POST', body: { reason: r.text } }),
    onSuccess: (res, r) => {
      setReason(null);
      done(r.kind === 'reshoot' ? 'Re-shoot requested' : 'Rejected');
      if (r.kind === 'reshoot' && d && 'token' in res) onLink(d.lorryNumber, res);
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const renew = useMutation({
    mutationFn: () => api<LinkResult>(`/quality-inspections/${id}/link`, { method: 'POST' }),
    onSuccess: (r) => { if (d) onLink(d.lorryNumber, r); onChanged(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const aiCheck = useMutation({
    mutationFn: () => api<AiAssessment>(`/quality-inspections/${id}/ai-check`, { method: 'POST', timeoutMs: 120_000 }),
    onSuccess: (r) => { toast.success(r.flags.length ? `AI check: ${r.flags.length} thing(s) to look at` : 'AI check: no disagreements'); void detail.refetch(); onChanged(); },
    onError: (e) => { toast.error(getErrorMessage(e)); void detail.refetch(); },
  });
  const keep = useMutation({
    mutationFn: (v: boolean) => api(`/quality-inspections/${id}/keep`, { method: 'POST', body: { keep: v } }),
    onSuccess: (_r, v) => { toast.success(v ? 'Photos and videos will be kept' : 'Auto-cleanup applies again'); void detail.refetch(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const del = useMutation({
    mutationFn: () => api(`/quality-inspections/${id}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('Deleted'); onChanged(); onClose(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  // The generated PDF's signed URL. Kept in state so there is always a visible
  // link to click: a plain window.open after the request is often pop-up blocked.
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const pdf = useMutation({
    mutationFn: async () => {
      // Save first so the PDF shows what is on screen (ratings, ticked photos).
      if (d && d.status !== 'SENT_TO_PARTY') await api(`/quality-inspections/${id}`, { method: 'PATCH', body: saveBody() });
      return api<{ url: string | null }>(`/quality-inspections/${id}/report-pdf`, { method: 'POST', timeoutMs: 60_000 });
    },
    onSuccess: (r) => {
      setPdfUrl(r.url ?? null);
      if (r.url) window.open(r.url, '_blank', 'noopener'); // may be blocked; the link below always works
      else toast.error('Could not open the PDF.');
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const [sendResult, setSendResult] = useState<PartySendResult | null>(null);
  const send = useMutation({
    mutationFn: () => api<PartySendResult>(`/quality-inspections/${id}/send-to-party`, { method: 'POST', timeoutMs: 120_000 }),
    onSuccess: (r) => {
      setSendResult(r);
      if (r.report.ok) toast.success('Report sent to the party');
      else toast.error(outcomeText(r.report)?.text ?? 'Not sent');
      onChanged();
      void detail.refetch();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const [ownerVideoResult, setOwnerVideoResult] = useState<OwnerVideoResult | null>(null);
  const sendOwnerVideos = useMutation({
    mutationFn: () => api<OwnerVideoResult>(`/quality-inspections/${id}/send-videos-to-owners`, { method: 'POST', timeoutMs: 120_000 }),
    onSuccess: (r) => {
      setOwnerVideoResult(r);
      if (r.videos.length === 0) toast.warning(r.note ?? 'No video to send');
      else if (r.videos.every((v) => v.ok)) toast.success(`Video${r.videos.length > 1 ? 's' : ''} sent to the owners`);
      else toast.error(outcomeText(r.videos.find((v) => !v.ok))?.text ?? 'Not sent');
      void detail.refetch();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  // Live score preview, same formula as the server.
  const preview = useMemo(() => {
    if (!d) return null;
    const active = d.parameters.filter((p) => p.active && p.weight > 0);
    let tot = 0; let w = 0;
    for (const p of active) {
      const r = ratings[p.key];
      if (r === undefined || r === null) return null; // 0 % is a real rating
      tot += (p.higherIsBetter === false ? 100 - r : r) * p.weight; w += p.weight; // lower-is-better counts as 100 - reading
    }
    if (!w) return null;
    const score = Math.round(tot / w);
    return { score, grade: score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 50 ? 'C' : 'D' };
  }, [d, ratings]);

  const locked = d?.status === 'SENT_TO_PARTY';
  const waiting = d?.status === 'AWAITING_UPLOAD' || d?.status === 'RESHOOT';
  const slotLabel = (k: string) => d?.slots.find((s) => s.key === k)?.label ?? k;

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[92vh] max-w-5xl overflow-y-auto">
        {!d ? (
          <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin" /></div>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="flex flex-wrap items-center gap-2">
                {d.lorryNumber}
                <Badge variant={STATUS_META[d.status].variant}>{STATUS_META[d.status].label}</Badge>
                {(preview ?? (d.grade ? { score: d.score, grade: d.grade } : null)) && (
                  <span className={`rounded px-2 py-0.5 text-sm font-bold ${GRADE_CLS[(preview?.grade ?? d.grade)!] ?? ''}`}>
                    {preview?.grade ?? d.grade} · {preview?.score ?? d.score}
                  </span>
                )}
              </DialogTitle>
              <DialogDescription>
                {d.party.name} · {d.purchaseOrder.poNumber ?? 'PO'} · ₹{d.purchaseOrder.pricePerKg}/kg
                {d.stockIn ? ` · stocked in ${(d.stockIn.rvpKataKg / 1000).toFixed(2)} t` : ' · not stocked in yet'}
                {d.inspectorName ? ` · inspected by ${d.inspectorName}` : ''}
                {d.submittedAt ? ` · submitted ${fmtDate(d.submittedAt)}` : ''}
              </DialogDescription>
            </DialogHeader>

            {!locked && (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-muted-foreground">PO:</span>
                <div className="min-w-64 flex-1">
                  <Combobox
                    options={poChoices}
                    value={d.purchaseOrderId}
                    onChange={(v) => { if (v && v !== d.purchaseOrderId) changePo.mutate(v); }}
                    placeholder={d.purchaseOrder.poNumber ?? 'Pick the PO'}
                    searchPlaceholder="Search PO or party"
                    disabled={changePo.isPending}
                  />
                </div>
                {d.origin === 'FIRST_WEIGHT' && <span className="text-xs text-muted-foreground">Picked automatically - change it if this lorry is for another PO.</span>}
              </div>
            )}

            {waiting && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
                <span>
                  Waiting for the hamali team{d.tokenExpiresAt ? ` · link valid until ${fmtDate(d.tokenExpiresAt)}` : ''}.
                  {d.reshootReason ? ` Re-shoot reason: ${d.reshootReason}` : ''}
                  {d.origin === 'FIRST_WEIGHT' ? ' Started automatically at the first weight.' : ''}
                  {d.linkRenewals > 0 ? ` Link re-sent automatically ${d.linkRenewals}× (no submission within 24 h).` : ''}
                </span>
                <Button size="sm" variant="outline" disabled={renew.isPending} onClick={() => renew.mutate()}>
                  <Link2 className="mr-1.5 h-4 w-4" />New link
                </Button>
              </div>
            )}
            {d.rejectReason && d.status === 'REJECTED' && (
              <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:bg-red-950/30 dark:text-red-200">Rejected: {d.rejectReason}</div>
            )}

            <section>
              <h3 className="mb-2 text-sm font-semibold">Photos &amp; videos <span className="font-normal text-muted-foreground">- ticked ones go in the party report</span></h3>
              {d.media.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nothing uploaded yet.</p>
              ) : (
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 lg:grid-cols-6">
                  {d.media.map((m) => {
                    const on = included.has(m.id);
                    return (
                      <div key={m.id} className={`group relative overflow-hidden rounded-lg border ${on ? 'ring-2 ring-emerald-500' : 'opacity-60'}`}>
                        <button type="button" className="block aspect-square w-full bg-muted" onClick={() => setViewer(m)}>
                          {m.thumbUrl ? <img src={m.thumbUrl} alt={slotLabel(m.slot)} loading="lazy" className="h-full w-full object-cover" /> : <Video className="m-auto h-6 w-6 text-muted-foreground" />}
                        </button>
                        {m.kind === 'VIDEO' && (
                          <span className="absolute left-1 top-1 rounded bg-black/60 px-1 text-[10px] text-white">▶ {m.durationSec ? `${Math.round(m.durationSec)}s` : ''}</span>
                        )}
                        {m.purged && (
                          <span className="absolute bottom-6 left-1 rounded bg-amber-500/90 px-1 text-[10px] font-semibold text-white" title="Full-size file removed by auto-cleanup; thumbnail kept">thumb only</span>
                        )}
                        <label className="absolute right-1 top-1 flex h-6 w-6 cursor-pointer items-center justify-center rounded bg-white/90 shadow">
                          <input type="checkbox" checked={on} disabled={locked}
                            onChange={() => setIncluded((s) => { const x = new Set(s); if (x.has(m.id)) x.delete(m.id); else x.add(m.id); return x; })} />
                        </label>
                        <div className="truncate bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground">{slotLabel(m.slot)}</div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {!waiting && (
              <QualityAiPanel
                assessment={d.aiAssessment}
                assessedAt={d.aiAssessedAt}
                error={d.aiError}
                parameters={d.parameters}
                ratings={ratings}
                locked={locked}
                rerunning={aiCheck.isPending}
                canRun={!waiting && d.media.some((m) => m.kind === 'PHOTO' && !m.purged)}
                onUse={(key, value) => setRatings((r) => ({ ...r, [key]: value }))}
                onRerun={() => aiCheck.mutate()}
              />
            )}

            <div className="grid gap-6 lg:grid-cols-2">
              <section>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">
                    Ratings <span className="font-normal text-muted-foreground">· {overriding ? 'overriding the inspector' : 'as recorded by the inspector'}</span>
                  </h3>
                  {!locked && !waiting && (overriding ? (
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs"
                      onClick={() => { if (d.inspectorRatings) setRatings((r) => ({ ...r, ...d.inspectorRatings })); }}>
                      <RotateCcw className="mr-1 h-3.5 w-3.5" />Reset to inspector
                    </Button>
                  ) : (
                    <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setOverriding(true)}>
                      <Settings2 className="mr-1 h-3.5 w-3.5" />Override
                    </Button>
                  ))}
                </div>
                <div className="space-y-2">
                  {d.parameters.filter((p) => p.active).map((p) => {
                    const orig = d.inspectorRatings?.[p.key];
                    const editable = !locked && overriding;
                    return (
                      <div key={p.key} className="space-y-1">
                        <div className="flex items-center justify-between gap-3 text-sm">
                          <span>
                            {p.label} <span className="text-xs text-muted-foreground">×{p.weight} · {p.higherIsBetter === false ? 'lower is better' : 'higher is better'}</span>
                            {orig !== undefined && (
                              <span className={`ml-1 text-xs ${orig !== ratings[p.key] ? 'font-medium text-amber-600' : 'text-muted-foreground'}`}>
                                inspector: {orig}%{orig !== ratings[p.key] ? ' (overridden)' : ''}
                              </span>
                            )}
                          </span>
                          <span className="flex items-center gap-1">
                            <Input inputMode="numeric" disabled={!editable} className="h-8 w-16 text-right tabular-nums"
                              value={ratings[p.key] ?? ''}
                              onChange={(e) => {
                                const raw = e.target.value.replace(/\D/g, '');
                                setRatings((r) => {
                                  const next = { ...r };
                                  if (raw === '') delete next[p.key]; else next[p.key] = Math.min(100, Number(raw));
                                  return next;
                                });
                              }} />
                            <span className="text-xs text-muted-foreground">%</span>
                          </span>
                        </div>
                        <input type="range" min={0} max={100} step={5} disabled={!editable}
                          value={ratings[p.key] ?? 50}
                          onChange={(e) => setRatings((r) => ({ ...r, [p.key]: Number(e.target.value) }))}
                          className={`w-full ${ratings[p.key] === undefined ? 'opacity-40' : ''} ${editable ? '' : 'cursor-not-allowed'}`}
                          style={{ accentColor: ratingColor(ratings[p.key] === undefined ? undefined : p.higherIsBetter === false ? 100 - ratings[p.key] : ratings[p.key]) }} aria-label={p.label} />
                      </div>
                    );
                  })}
                </div>
                {!locked && !waiting && !overriding && (
                  <p className="mt-2 flex items-center gap-1 text-xs text-muted-foreground">
                    <Lock className="h-3 w-3" /> Inspector's ratings are locked. Click Override to change them.
                  </p>
                )}
                {d.inspectorRemarks && (
                  <p className="mt-3 rounded-md bg-muted/50 p-2 text-sm"><b>Inspector:</b> {d.inspectorRemarks}</p>
                )}
              </section>

              <section className="space-y-3">
                <h3 className="text-sm font-semibold">Damaged bags &amp; deduction</h3>
                <div className="space-y-1">
                  <Label className="text-xs">Bags with damage / holes</Label>
                  <Input inputMode="numeric" disabled={locked} value={counts.damagedBags} className="w-32"
                    onChange={(e) => setCounts((c) => ({ ...c, damagedBags: e.target.value.replace(/\D/g, '') }))} />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label className="text-xs">Deduction (kg)</Label>
                    <Input inputMode="numeric" disabled={locked} value={deductionKg} onChange={(e) => setDeductionKg(e.target.value.replace(/\D/g, ''))} />
                    {Number(deductionKg) > 0 && d.purchaseOrder.pricePerKg > 0 && (
                      <button type="button" className="text-xs text-primary underline" disabled={locked}
                        onClick={() => setDeductionAmount(String(Math.round(Number(deductionKg) * d.purchaseOrder.pricePerKg)))}>
                        Fill ₹ at PO rate (₹{d.purchaseOrder.pricePerKg}/kg)
                      </button>
                    )}
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Deduction (₹)</Label>
                    <Input inputMode="decimal" disabled={locked} value={deductionAmount} onChange={(e) => setDeductionAmount(e.target.value.replace(/[^\d.]/g, ''))} />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Owner remarks (shown to the party in phase 2)</Label>
                  <textarea disabled={locked} value={remarks} onChange={(e) => setRemarks(e.target.value)} rows={3}
                    className="w-full rounded-md border bg-background px-3 py-2 text-sm" />
                </div>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-0.5" checked={d.keepMedia} disabled={keep.isPending} onChange={(e) => keep.mutate(e.target.checked)} />
                  <span>Keep photos &amp; videos (dispute hold)<span className="block text-xs text-muted-foreground">Skips auto-cleanup for this lorry until unticked.</span></span>
                </label>
                {d.reviewedBy && <p className="text-xs text-muted-foreground">Last reviewed by {d.reviewedBy}{d.approvedAt ? ` · approved ${fmtDate(d.approvedAt)}` : ''}</p>}
              </section>
            </div>

            {(d.status === 'SUBMITTED' || d.status === 'APPROVED' || d.status === 'SENT_TO_PARTY' || d.reportCardUrl || d.sends.length > 0) && (
              <section className="space-y-3 rounded-lg border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">Report &amp; WhatsApp</h3>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" disabled={pdf.isPending || d.score === null} onClick={() => pdf.mutate()}>
                      {pdf.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <FileText className="mr-1.5 h-4 w-4" />}
                      {d.status === 'SENT_TO_PARTY' ? 'View PDF report' : 'Preview PDF report'}
                    </Button>
                    {pdfUrl && (
                      <a href={pdfUrl} target="_blank" rel="noreferrer"
                        className="inline-flex h-9 items-center gap-1.5 rounded-md border border-primary/40 bg-primary/5 px-3 text-sm font-medium text-primary hover:bg-primary/10">
                        <FileText className="h-4 w-4" /> Open PDF ↗
                      </a>
                    )}
                    {d.media.some((m) => m.kind === 'VIDEO' && !m.purged) && (
                      <Button size="sm" variant="outline" disabled={sendOwnerVideos.isPending || d.status === 'AWAITING_UPLOAD'}
                        onClick={() => { if (window.confirm('Send the unloading video(s) to the owners on WhatsApp?')) sendOwnerVideos.mutate(); }}>
                        {sendOwnerVideos.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Video className="mr-1.5 h-4 w-4" />}
                        Send videos to owners
                      </Button>
                    )}
                    <Button size="sm" disabled={send.isPending || !(d.status === 'APPROVED' || d.status === 'SENT_TO_PARTY')}
                      onClick={() => {
                        const again = d.status === 'SENT_TO_PARTY';
                        if (window.confirm(`${again ? 'Send again' : 'Send'} the quality report to ${d.party.name}${d.party.phone ? ` (${d.party.phone})` : ''} on WhatsApp?${again ? ' The earlier gallery link will stop working.' : ''}`)) send.mutate();
                      }}>
                      {send.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Send className="mr-1.5 h-4 w-4" />}
                      {d.status === 'SENT_TO_PARTY' ? 'Send again' : 'Send to party'}
                    </Button>
                  </div>
                </div>
                {d.status === 'SUBMITTED' && <p className="text-xs text-muted-foreground">Approve first; then the report can go to the party.</p>}
                {ownerVideoResult && (
                  <div className="space-y-1 rounded-md bg-muted/40 p-2 text-sm">
                    {ownerVideoResult.videos.map((v, i) => { const o = outcomeText(v); return o ? <p key={i} className={TONE_CLS[o.tone]}>Owner video {i + 1}: {o.text}</p> : null; })}
                    {ownerVideoResult.note && <p className="text-amber-700">{ownerVideoResult.note}</p>}
                  </div>
                )}
                {d.sentToPartyAt && <p className="text-sm text-emerald-700">Sent to the party {fmtDate(d.sentToPartyAt)}{d.sentBy ? ` by ${d.sentBy}` : ''}{d.reportLinkActive ? ' · gallery link active' : ''}</p>}
                {sendResult && (
                  <div className="space-y-1 rounded-md bg-muted/40 p-2 text-sm">
                    {(() => { const o = outcomeText(sendResult.report); return o ? <p className={TONE_CLS[o.tone]}>PDF report: {o.text}</p> : null; })()}
                    {sendResult.videos.map((v, i) => { const o = outcomeText(v); return o ? <p key={i} className={TONE_CLS[o.tone]}>Video {i + 1}: {o.text}</p> : null; })}
                    {sendResult.videoNote && <p className="text-amber-700">Videos: {sendResult.videoNote}</p>}
                    <p className="text-xs text-muted-foreground">Gallery link: <a className="underline" href={sendResult.link.replace(/^https?:\/\/[^/]+/, window.location.origin)} target="_blank" rel="noreferrer">open</a></p>
                  </div>
                )}
                <div className="flex gap-3">
                  {d.sends.length > 0 && (
                    <ul className="min-w-0 flex-1 space-y-1 text-xs">
                      {d.sends.map((s) => (
                        <li key={s.id} className="flex flex-wrap gap-x-2">
                          <span className={s.status === 'SENT' ? 'text-emerald-700' : s.status === 'SKIPPED' ? 'text-amber-700' : 'text-red-700'}>{s.status}</span>
                          <span>{TEMPLATE_LABEL[s.template] ?? s.template}</span>
                          <span className="text-muted-foreground">{s.phone ?? ''} · {fmtDate(s.createdAt)}</span>
                          {s.errorMessage && s.status !== 'SENT' && <span className="w-full truncate text-muted-foreground" title={s.errorMessage}>{s.errorMessage}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            )}

            {reason && (
              <div className="space-y-2 rounded-lg border p-3">
                <Label>{reason.kind === 'reshoot' ? 'What should the team re-shoot?' : 'Why reject?'}</Label>
                <Input autoFocus value={reason.text} onChange={(e) => setReason({ ...reason, text: e.target.value })}
                  placeholder={reason.kind === 'reshoot' ? 'e.g. Number plate is blurry, take close-up of torn bags' : 'e.g. Wrong lorry'} />
                <div className="flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => setReason(null)}>Cancel</Button>
                  <Button size="sm" disabled={reason.text.trim().length < 2 || act.isPending} onClick={() => act.mutate(reason)}>
                    {reason.kind === 'reshoot' ? 'Request re-shoot & get new link' : 'Reject'}
                  </Button>
                </div>
              </div>
            )}

            <DialogFooter className="flex-wrap gap-2 sm:justify-between">
              <Button variant="ghost" className="text-destructive" disabled={locked || del.isPending}
                onClick={() => { if (window.confirm('Delete this inspection and all its photos/videos? This cannot be undone.')) del.mutate(); }}>
                <Trash2 className="mr-1.5 h-4 w-4" />Delete
              </Button>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={locked || waiting} onClick={() => setReason({ kind: 'reshoot', text: '' })}>
                  <RotateCcw className="mr-1.5 h-4 w-4" />Ask for re-shoot
                </Button>
                <Button variant="outline" disabled={locked || waiting || d.status === 'REJECTED'} onClick={() => setReason({ kind: 'reject', text: '' })}>
                  <XCircle className="mr-1.5 h-4 w-4" />Reject
                </Button>
                <Button variant="outline" disabled={locked || save.isPending} onClick={() => save.mutate()}>Save</Button>
                <Button disabled={locked || approve.isPending || !(d.status === 'SUBMITTED' || d.status === 'REJECTED')} onClick={() => approve.mutate()}>
                  {approve.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <CheckCircle2 className="mr-1.5 h-4 w-4" />}Approve
                </Button>
              </div>
            </DialogFooter>
          </>
        )}

        {viewer && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/85 p-4" onClick={() => setViewer(null)}>
            {viewer.purged && (
              <p className="absolute left-1/2 top-4 -translate-x-1/2 rounded bg-black/70 px-3 py-1 text-sm text-white">Full-size file removed by auto-cleanup; thumbnail kept.</p>
            )}
            {viewer.kind === 'VIDEO' && viewer.url ? (
              <video src={viewer.url ?? undefined} controls autoPlay playsInline className="max-h-full max-w-full" onClick={(e) => e.stopPropagation()} />
            ) : (
              <img src={viewer.url ?? viewer.thumbUrl ?? undefined} alt="" className="max-h-full max-w-full object-contain" />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ParametersDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['quality-parameters'], queryFn: () => api<Param[]>('/quality-parameters'), enabled: open });
  const [rows, setRows] = useState<Param[]>([]);
  useEffect(() => { if (q.data) setRows(q.data); }, [q.data]);

  const save = useMutation({
    mutationFn: () => api('/quality-parameters', { method: 'PUT', body: rows.map(({ id: _id, ...r }) => r) }),
    onSuccess: () => { toast.success('Parameters saved'); void qc.invalidateQueries({ queryKey: ['quality-parameters'] }); onOpenChange(false); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const set = (i: number, patch: Partial<Param>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Rating parameters</DialogTitle>
          <DialogDescription>
            What the hamali team rates on a 0-100% slider. "Lower is better" means the reading is how much of a problem there is
            (holes/damage, dust): 10% damage scores as 90% quality. Weight sets how much each one counts (0 = shown but not scored).
            Turning one off keeps old inspections intact.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[60vh] space-y-2 overflow-y-auto">
          <div className="grid grid-cols-12 gap-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            <span className="col-span-3">English</span><span className="col-span-2">हिंदी</span><span className="col-span-2">भोजपुरी</span>
            <span className="col-span-1">Weight</span><span className="col-span-2">Better when</span><span className="col-span-2">On</span>
          </div>
          {rows.map((p, i) => (
            <div key={p.key} className="grid grid-cols-12 items-center gap-2">
              <Input className="col-span-3" value={p.label} onChange={(e) => set(i, { label: e.target.value })} placeholder="English" />
              <Input className="col-span-2" value={p.labelHi ?? ''} onChange={(e) => set(i, { labelHi: e.target.value })} placeholder="हिंदी" />
              <Input className="col-span-2" value={p.labelBho ?? ''} onChange={(e) => set(i, { labelBho: e.target.value })} placeholder="भोजपुरी" />
              <Input className="col-span-1" inputMode="numeric" value={String(p.weight)} title="Weight"
                onChange={(e) => set(i, { weight: Math.min(10, Number(e.target.value.replace(/\D/g, '') || 0)) })} />
              <select className="col-span-2 h-9 rounded-md border bg-background px-2 text-sm" value={p.higherIsBetter ? 'higher' : 'lower'}
                onChange={(e) => set(i, { higherIsBetter: e.target.value === 'higher' })}>
                <option value="higher">Higher</option>
                <option value="lower">Lower</option>
              </select>
              <label className="col-span-2 flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={p.active} onChange={(e) => set(i, { active: e.target.checked })} />Active
              </label>
            </div>
          ))}
        </div>
        <DialogFooter className="sm:justify-between">
          <Button variant="outline" onClick={() => {
            const label = window.prompt('New parameter name (English)');
            if (!label) return;
            const key = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
            if (key.length < 2 || rows.some((r) => r.key === key)) { toast.error('Pick a different name'); return; }
            setRows((r) => [...r, { key, label, labelHi: null, labelBho: null, hint: null, weight: 1, active: true, higherIsBetter: true }]);
          }}><Plus className="mr-1.5 h-4 w-4" />Add parameter</Button>
          <Button disabled={save.isPending || rows.length === 0} onClick={() => save.mutate()}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
