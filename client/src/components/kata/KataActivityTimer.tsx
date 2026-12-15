import { memo, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Timer, Truck } from 'lucide-react';

/** Same limits the camera relay uses to decide a lorry is on the plate. */
const LORRY_ON_SCALE_KG = 300;
const MOVEMENT_KG = 20;

const STORE_ACTIVE = 'rvp_kata_last_active';
const STORE_DOWN = 'rvp_kata_down_since';

function readTime(key: string): number | null {
  try {
    const n = Number(localStorage.getItem(key));
    return n > 0 && n <= Date.now() ? n : null;
  } catch {
    return null;
  }
}
function writeTime(key: string, value: number | null) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable: the timer still runs, it just restarts on refresh */
  }
}

function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, '0')).join(':');
}
const CLOCK = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });

/**
 * How long the kata has been idle (no lorry, no movement, no ticket), in use
 * (a lorry is on the plate), or down (fault / no signal / offline).
 *
 * Owns its one-second tick, so the big weighbridge page does not re-render with
 * it. Idle and down times are kept in localStorage to survive a page refresh.
 */
export const KataActivityTimer = memo(function KataActivityTimer({
  weightKg,
  downLabel,
  lastTicketAt,
}: {
  /** Reading straight off the scale (never the typed one); null when there is none. */
  weightKg: number | null;
  /** Why the scale gives no weight ('NO DLC', 'NO SIGNAL', 'Offline'), or null. */
  downLabel: string | null;
  /** Time (ms) of the newest weighment, which covers manual-weight tickets. */
  lastTicketAt: number | null;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [lastActive, setLastActive] = useState<number | null>(() => readTime(STORE_ACTIVE));
  const [downSince, setDownSince] = useState<number | null>(() => readTime(STORE_DOWN));
  const [busySince, setBusySince] = useState<number | null>(null);
  const [openedAt] = useState(() => Date.now());
  const refWeight = useRef<number | null>(null);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const isDown = downLabel !== null;
  const hasWeight = weightKg !== null;
  useEffect(() => {
    if (isDown) {
      setDownSince((prev) => {
        const since = prev ?? Date.now();
        writeTime(STORE_DOWN, since);
        return since;
      });
    } else if (hasWeight) {
      // Only a real reading ends the outage, not merely an opened port.
      setDownSince(null);
      writeTime(STORE_DOWN, null);
    }
  }, [isDown, hasWeight]);

  useEffect(() => {
    if (isDown || weightKg === null) {
      refWeight.current = null;
      setBusySince(null);
      return;
    }
    const t = Date.now();
    const occupied = weightKg >= LORRY_ON_SCALE_KG;
    const moved = refWeight.current !== null && Math.abs(weightKg - refWeight.current) >= MOVEMENT_KG;
    if (refWeight.current === null || moved) refWeight.current = weightKg;
    setBusySince((prev) => (occupied ? prev ?? t : null));
    if (occupied || moved) {
      setLastActive(t);
      writeTime(STORE_ACTIVE, t);
    }
  }, [weightKg, isDown]);

  const idleSince = Math.max(lastActive ?? 0, lastTicketAt ?? 0) || openedAt;

  if (isDown) {
    const since = downSince ?? now;
    return (
      <div className="kata-ops-cell" title={`No scale weight since ${CLOCK.format(since)}`}>
        <AlertTriangle className="h-4 w-4" />
        <span>Kata down · {downLabel}</span>
        <b className="!text-rose-700 tabular-nums dark:!text-rose-400">{elapsed(now - since)}</b>
      </div>
    );
  }
  if (busySince !== null) {
    return (
      <div className="kata-ops-cell" title="A lorry is on the weighbridge">
        <Truck className="h-4 w-4" />
        <span>Lorry on kata</span>
        <b className="!text-emerald-700 tabular-nums dark:!text-emerald-400">{elapsed(now - busySince)}</b>
      </div>
    );
  }
  return (
    <div className="kata-ops-cell" title={`Last activity ${CLOCK.format(idleSince)}`}>
      <Timer className="h-4 w-4" />
      <span>Kata idle for</span>
      <b className="tabular-nums">{elapsed(now - idleSince)}</b>
    </div>
  );
});
