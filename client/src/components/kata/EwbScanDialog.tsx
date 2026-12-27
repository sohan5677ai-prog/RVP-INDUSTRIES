import { useEffect, useRef, useState } from 'react';
import { Camera, CameraOff, Loader2, QrCode } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';

/**
 * Scan the QR on the driver's e-way bill print (or the supplier's e-invoice).
 *
 * Two ways in:
 *  - a handheld USB / Bluetooth scanner "types" the code into the box and
 *    presses Enter - the box is focused the moment the dialog opens;
 *  - the PC webcam or a phone camera, decoded in the page with jsQR
 *    (BarcodeDetector is not available in Chrome on Windows).
 * Typing the 12-digit EWB number by hand works too.
 */
export function EwbScanDialog({
  open,
  onOpenChange,
  onCode,
  busy,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCode: (code: string) => void;
  busy: boolean;
}) {
  const [text, setText] = useState('');
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const sentRef = useRef(false);
  // Cameras on this PC - a phone plugged in by USB in webcam mode shows up here
  // next to the built-in one. The last choice is remembered on this PC.
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [cameraId, setCameraId] = useState<string>(() => {
    try {
      return localStorage.getItem('rvp_kata_scan_camera') || '';
    } catch {
      return '';
    }
  });
  const pickCamera = (id: string) => {
    setCameraId(id);
    try {
      localStorage.setItem('rvp_kata_scan_camera', id);
    } catch {}
  };

  // List cameras while the dialog is open, and again when one is plugged in.
  useEffect(() => {
    if (!open || !navigator.mediaDevices?.enumerateDevices) return;
    const load = () =>
      navigator.mediaDevices
        .enumerateDevices()
        .then((list) => setCameras(list.filter((d) => d.kind === 'videoinput')))
        .catch(() => {});
    load();
    navigator.mediaDevices.addEventListener?.('devicechange', load);
    return () => navigator.mediaDevices.removeEventListener?.('devicechange', load);
  }, [open, cameraOn]);

  useEffect(() => {
    if (!open) {
      setText('');
      setCameraOn(false);
      setCameraError(null);
      return;
    }
    sentRef.current = false;
    const t = setTimeout(() => inputRef.current?.focus(), 50);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    if (!busy) sentRef.current = false;
  }, [busy]);

  const submit = (code: string) => {
    const c = code.trim();
    if (!c || sentRef.current) return;
    sentRef.current = true;
    onCode(c);
  };

  // Camera loop: grab frames onto a canvas and look for a QR.
  useEffect(() => {
    if (!open || !cameraOn) return;
    let stream: MediaStream | null = null;
    let raf = 0;
    let stopped = false;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    (async () => {
      try {
        const { default: jsQR } = await import('jsqr');
        const size = { width: { ideal: 1280 }, height: { ideal: 720 } };
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: cameraId ? { deviceId: { exact: cameraId }, ...size } : { facingMode: 'environment', ...size },
            audio: false,
          });
        } catch (err: any) {
          // Remembered camera unplugged: fall back to any camera.
          if (!cameraId || (err?.name !== 'OverconstrainedError' && err?.name !== 'NotFoundError')) throw err;
          stream = await navigator.mediaDevices.getUserMedia({ video: size, audio: false });
        }
        if (stopped) return;
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();
        let last = 0;
        const tick = (now: number) => {
          if (stopped) return;
          raf = requestAnimationFrame(tick);
          if (now - last < 200 || !ctx || video.readyState < 2) return; // ~5 scans/sec is plenty
          last = now;
          const w = video.videoWidth;
          const h = video.videoHeight;
          if (!w || !h) return;
          canvas.width = w;
          canvas.height = h;
          ctx.drawImage(video, 0, 0, w, h);
          const found = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
          if (found?.data) {
            setText(found.data);
            submit(found.data);
          }
        };
        raf = requestAnimationFrame(tick);
      } catch (err: any) {
        setCameraError(
          err?.name === 'NotAllowedError'
            ? 'Camera permission was refused. Allow the camera for this site, or use the handheld scanner.'
            : err?.name === 'NotFoundError'
              ? 'No camera found on this PC. Use the handheld scanner or type the EWB number.'
              : `Camera failed: ${err?.message || err}`,
        );
        setCameraOn(false);
      }
    })();

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, cameraOn, cameraId]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <QrCode className="h-5 w-5 text-primary" />
            Scan e-way bill
          </DialogTitle>
          <DialogDescription>
            Point the scanner at the QR on the driver&apos;s e-way bill. Party, lorry number and invoice number fill in by themselves.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit(text);
          }}
        >
          <Input
            ref={inputRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Scan QR or type 12-digit EWB no."
            className="font-mono"
            autoComplete="off"
            disabled={busy}
            aria-label="Scanned code or EWB number"
          />
          <Button type="submit" disabled={busy || !text.trim()}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Fetch'}
          </Button>
        </form>

        {cameras.length > 1 && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            Camera
            <NativeSelect
              className="h-8 flex-1 text-xs"
              value={cameraId}
              onChange={(e) => pickCamera(e.target.value)}
              aria-label="Camera"
            >
              <option value="">Default</option>
              {cameras.map((c, i) => (
                <option key={c.deviceId || i} value={c.deviceId}>
                  {c.label || `Camera ${i + 1}`}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        {cameraOn ? (
          <div className="space-y-2">
            <div className="relative overflow-hidden rounded-lg border bg-black">
              <video ref={videoRef} className="aspect-video w-full object-cover" muted playsInline />
              <div className="pointer-events-none absolute inset-[18%] rounded-lg border-2 border-emerald-400/80" />
            </div>
            <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => setCameraOn(false)}>
              <CameraOff className="mr-1.5 h-4 w-4" /> Stop camera
            </Button>
          </div>
        ) : (
          <Button type="button" variant="outline" className="w-full" onClick={() => { setCameraError(null); setCameraOn(true); }} disabled={busy}>
            <Camera className="mr-1.5 h-4 w-4" /> Use camera instead
          </Button>
        )}
        {cameraError && <p className="text-xs text-destructive">{cameraError}</p>}
        <p className="text-xs text-muted-foreground">
          A new e-way bill costs one TaxPro credit to fetch; one already pulled overnight is free. Works for bills made today too.
        </p>
      </DialogContent>
    </Dialog>
  );
}
