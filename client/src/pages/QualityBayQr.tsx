import { useQuery } from '@tanstack/react-query';
import { Copy, ExternalLink, Loader2, Printer } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

/**
 * The unloading-bay QR (owners): one QR to print and stick at the unloading
 * bay. Scanning it opens the list of lorries waiting for a quality check, so
 * the hamali team never needs a WhatsApp link. The key inside it is secret;
 * set QUALITY_BAY_KEY on the server to change it (old prints stop working).
 */

interface BayQr { key: string; url: string; svg: string; rotatable: boolean }

const svgSrc = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

function printPoster(qr: BayQr) {
  const w = window.open('', '_blank', 'width=720,height=960');
  if (!w) { toast.error('Allow pop-ups to print the QR'); return; }
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Unloading bay QR</title>
<style>
  @page { size: A5 portrait; margin: 12mm; }
  body { font-family: Arial, sans-serif; text-align: center; color: #0f172a; margin: 0; }
  h1 { font-size: 28px; margin: 8px 0 2px; }
  h2 { font-size: 22px; margin: 2px 0; font-weight: 600; }
  img { width: 78%; max-width: 420px; margin: 18px auto; display: block; }
  p { font-size: 15px; color: #475569; margin: 4px 0; }
  .small { font-size: 11px; color: #94a3b8; word-break: break-all; margin-top: 14px; }
</style></head><body>
  <h1>गुणवत्ता जांच - स्कैन करें</h1>
  <h2>गुणवत्ता जाँच खातिर स्कैन करीं</h2>
  <h2>Quality check - scan here</h2>
  <img src="${svgSrc(qr.svg)}" alt="QR" />
  <p>Unloading bay · RVP Industries</p>
  <p>Scan → tap the lorry → photos, video, rating → submit</p>
  <p class="small">${qr.url.replace(/[<>&"]/g, '')}</p>
</body></html>`);
  w.document.close();
  // Printed from here rather than an inline <script>: the popup inherits the
  // site's Content-Security-Policy, which blocks inline scripts.
  w.focus();
  window.setTimeout(() => { try { w.print(); } catch { /* user can print from the window */ } }, 400);
}

export function BayQrDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const q = useQuery({ queryKey: ['quality-bay-qr'], queryFn: () => api<BayQr>('/quality-inspections/bay-qr'), enabled: open, staleTime: Infinity });
  const qr = q.data;
  // The QR always points at the live site; this opens the same page on whatever site you are on now.
  const here = qr ? `${window.location.origin}/qc/bay/${qr.key}` : '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Unloading-bay QR</DialogTitle>
          <DialogDescription>
            Print this once and stick it at the unloading bay. Scanning it shows the lorries waiting for a quality check;
            the team taps a lorry and starts. Keep it on site - anyone with this code can upload for waiting lorries.
          </DialogDescription>
        </DialogHeader>
        {!qr ? (
          <div className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin" /></div>
        ) : (
          <div className="space-y-3">
            <img src={svgSrc(qr.svg)} alt="Unloading bay QR" className="mx-auto w-60 rounded-lg border bg-white p-2" />
            <p className="break-all rounded-md bg-muted/40 p-2 text-center font-mono text-xs">{qr.url}</p>
            <p className="text-xs text-muted-foreground">
              {qr.rotatable
                ? 'To change the code (e.g. if a photo of it leaks), set QUALITY_BAY_KEY on the server; printed copies then stop working.'
                : 'This code comes from QUALITY_BAY_KEY on the server; change that to replace it.'}
            </p>
          </div>
        )}
        <DialogFooter className="gap-2 sm:justify-between">
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={!qr} onClick={() => { void navigator.clipboard.writeText(qr!.url).then(() => toast.success('Link copied')); }}>
              <Copy className="mr-1.5 h-4 w-4" />Copy link
            </Button>
            <Button variant="outline" size="sm" disabled={!qr} asChild>
              <a href={here || '#'} target="_blank" rel="noreferrer"><ExternalLink className="mr-1.5 h-4 w-4" />Open</a>
            </Button>
          </div>
          <Button disabled={!qr} onClick={() => qr && printPoster(qr)}><Printer className="mr-1.5 h-4 w-4" />Print</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
