import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Loader2, Square } from 'lucide-react';
import { api, getErrorMessage, getToken } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

// Shared by the APMC Permit page and the permit step on a Cut Bill.

export type Status = 'QUEUED' | 'RUNNING' | 'CAPTCHA' | 'DONE' | 'FAILED' | 'CANCELLED';

export interface Permit {
  id: string;
  kind: 'PERMIT' | 'LOGIN';
  status: Status;
  step: string | null;
  error: string | null;
  logs?: { t: string; msg: string }[] | null;
  captchaImage?: string | null;
  erpPoNumber: string | null;
  supplierName: string | null;
  sourceTown: string | null;
  sourceState: string | null;
  vehicleNumber: string | null;
  weightKg: number | null;
  ratePerKg: string | null;
  transporterName: string | null;
  transporterMobile: string | null;
  portalPoId: string | null;
  portalPermitId: string | null;
  distanceKm: string | null;
  validUntil: string | null;
  hasPdf: boolean;
  whatsappBill?: boolean;
  createdAt: string;
}

export interface HelperStatus {
  keySet: boolean;
  helperOnline: boolean;
  signedIn: boolean;
  active: Permit[];
  /** The latest sign-in on its own, if it was in the last few minutes. */
  lastLogin: { status: Status; error: string | null } | null;
}

export interface Order {
  id: string;
  poNumber: string | null;
  poDate: string;
  supplierName: string;
  town: string;
  state: string;
  weightKg: number;
  ratePerKg: number;
  vehicleNumber: string;
  driverName: string;
  driverPhone: string;
}

export interface Sources {
  states: string[];
  vehicleTypes: { code: string; label: string; maxKg: number }[];
  last: { transporterName: string | null; transporterMobile: string | null; destinationVillage: string } | null;
  orders: Order[];
}

export const VILLAGES = [
  { value: 'MPL', label: 'Punganur MPL (town)' },
  { value: 'RURAL', label: 'Punganur (R) (rural)' },
];

export const isActive = (p: { status: Status }) => p.status === 'QUEUED' || p.status === 'RUNNING' || p.status === 'CAPTCHA';
export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });

/** Fetch a PDF with the auth header and open it in a new tab. */
export async function openPdf(path: string) {
  const base = import.meta.env.VITE_API_URL ?? '/api';
  const token = getToken();
  const res = await fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    let msg = 'Could not open the PDF';
    try { msg = (await res.json())?.error ?? msg; } catch { /* not JSON */ }
    toast.error(msg);
    return;
  }
  window.open(URL.createObjectURL(await res.blob()), '_blank');
}

export const openPermitPdf = (p: { id: string }) => openPdf(`/apmc-permits/${p.id}/pdf`);

/** Why permits cannot be made right now, or null. */
export function helperProblemOf(status: HelperStatus | undefined): string | null {
  if (!status) return null;
  if (!status.keySet) return 'The APMC helper is not set up yet. Permits can be made once APMC_HELPER_KEY is added on the server and the helper is running in India.';
  if (!status.helperOnline) return 'The APMC helper on the India server is not answering. It restarts by itself; if this stays for more than a few minutes, check the helper.';
  return null;
}

/** The job being worked on now: its steps, and the CAPTCHA when the portal wants one. */
export function ActiveJob({ job, onChange }: { job: Permit; onChange: () => void }) {
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  // A new picture means the old letters are useless.
  useEffect(() => {
    setText('');
    if (job.captchaImage) inputRef.current?.focus();
  }, [job.captchaImage]);

  const answer = useMutation({
    mutationFn: () => api(`/apmc-permits/${job.id}/captcha`, { method: 'POST', body: { text } }),
    onSuccess: onChange,
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const stop = useMutation({
    mutationFn: () => api(`/apmc-permits/${job.id}/cancel`, { method: 'POST' }),
    onSuccess: onChange,
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const logs = (job.logs ?? []).slice(-4);
  return (
    <div className="rounded-2xl border bg-card p-4 shadow-sm" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Loader2 className="h-5 w-5 shrink-0 animate-spin text-primary" />
          <div>
            <div className="font-semibold">
              {job.kind === 'LOGIN' ? 'Signing in to the APMC portal' : `Making the permit for ${job.vehicleNumber}`}
            </div>
            <div className="text-sm text-muted-foreground">{job.step}</div>
          </div>
        </div>
        <Button size="sm" variant="outline" disabled={stop.isPending} onClick={() => stop.mutate()}>
          <Square className="h-3.5 w-3.5" /> Stop
        </Button>
      </div>

      {job.status === 'CAPTCHA' && job.captchaImage && (
        <form
          className="mt-4 flex flex-wrap items-end gap-3 rounded-xl border bg-muted/40 p-3"
          onSubmit={(e) => { e.preventDefault(); if (text.trim()) answer.mutate(); }}
        >
          <img src={job.captchaImage} alt="CAPTCHA from the APMC portal" className="h-16 w-48 max-w-full rounded-md border bg-white object-contain px-2" />
          <div className="min-w-0 max-w-full space-y-1.5">
            <Label htmlFor="apmc-captcha">Type the letters in the picture</Label>
            <Input id="apmc-captcha" ref={inputRef} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={12} className="w-48 max-w-full font-mono" />
          </div>
          <Button type="submit" disabled={!text.trim() || answer.isPending}>Sign in</Button>
          {job.error && <p className="w-full text-sm text-destructive">{job.error}</p>}
        </form>
      )}

      {logs.length > 0 && (
        <ul className="mt-3 space-y-0.5 text-xs text-muted-foreground">
          {logs.map((l) => (
            <li key={l.t + l.msg}>
              <span className="mr-2 font-mono">{new Date(l.t).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}</span>
              {l.msg}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
