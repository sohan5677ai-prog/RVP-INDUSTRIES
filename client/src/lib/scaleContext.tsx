import { createFaultTracker, describeScaleFault, detectScaleFault, type ScaleFault } from './scaleFault';
import { createContext, useContext, useEffect, useState, useRef, useCallback, type ReactNode } from 'react';
import { toast } from 'sonner';
import { getScaleApiUrl } from '@/lib/api';
import { authHeaders } from '@/lib/apiBase';
import { useMediaToken } from '@/lib/useMediaToken';

interface SerialPortInfo {
  usbVendorId?: number;
  usbProductId?: number;
}

// Minimal Web Serial API TypeScript declarations
interface WebSerialPort {
  open(options: {
    baudRate: number;
    dataBits?: number;
    stopBits?: number;
    parity?: 'none' | 'even' | 'odd';
    bufferSize?: number;
    flowControl?: 'none' | 'hardware';
  }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<any> | null;
  writable: WritableStream<any> | null;
  getInfo(): SerialPortInfo;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export type ScaleConnectionMode = 'LOCAL_USB' | 'NETWORK_STREAM' | 'OFFLINE';

export interface ScaleContextType {
  isSupported: boolean;
  isConnected: boolean; // local or remote connection is active
  isLocalConnected: boolean; // true if USB cable is directly plugged into this PC
  isScaleOnline: boolean; // true if ANY live scale feed is online
  connectionMode: ScaleConnectionMode;
  isConnecting: boolean;
  liveWeight: number | null; // in kg (e.g. 80)
  rawText: string;
  isStable: boolean;
  lastUpdated: Date | null;
  error: string | null;
  baudRate: number;
  setBaudRate: (rate: number) => void;
  autoConnect: boolean;
  setAutoConnect: (enable: boolean) => void;
  connect: () => Promise<boolean>;
  disconnect: () => Promise<void>;
  isServerStreaming: boolean;
  hardwareConnected: boolean;
  serverPort: string;
  availablePorts: Array<{ path: string; manufacturer?: string; friendlyName?: string }>;
  switchServerPort: (port: string, baudRate?: number) => Promise<boolean>;
  /**
   * The indicator's own fault ('NO DLC', 'NO DLS', 'OVERLOAD', 'SCALE ERROR')
   * while it is showing one, else null. This is the ONLY "load-cell fault"
   * signal: `error` also carries connection problems, which mean OFFLINE.
   */
  fault: ScaleFault | null;
  /** True when a DLC/hardware fault was recently detected but the scale has recovered */
  recentFault: boolean;
  /** Timestamp (ms) of the last DLC/hardware fault */
  lastFaultTime: number | null;
  /** What the indicator is sending while none of it can be read as a weight or a known fault */
  unreadableText: string | null;
}

const ScaleContext = createContext<ScaleContextType | undefined>(undefined);

const STORAGE_AUTO_CONNECT = 'rvp_scale_auto_connect';
const STORAGE_BAUD_RATE = 'rvp_scale_baud_rate';
const DEFAULT_BAUD_RATE = 2400;
/** Matches the server's DLC_COOLDOWN_MS: how long "RECOVERING" shows after a fault clears. */
const RECOVERY_WINDOW_MS = 30_000;
/** The indicator streams continuously, so this long without a readable frame means the weight on screen is dead. */
const SIGNAL_LOST_MS = 5_000;
/**
 * How often an UNCHANGED weight is repeated to the server, only to say the scale
 * is alive. Changes still go at once. At 0.8 s this was the largest single item
 * on the Render bandwidth bill. Must stay well under the server's 10 s timeout.
 */
const UNCHANGED_REPEAT_MS = 4_000;

export function ScaleProvider({ children }: { children: ReactNode }) {
  // The scale SSE stream and live-reading poll are no longer anonymous; this
  // mints the capability token they carry and re-renders when it arrives.
  const mediaToken = useMediaToken();

  const [isSupported, setIsSupported] = useState<boolean>(false);
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const [isLocalConnected, setIsLocalConnected] = useState<boolean>(false);
  const [isConnecting, setIsConnecting] = useState<boolean>(false);
  const [liveWeight, setLiveWeight] = useState<number | null>(null);
  const [rawText, setRawText] = useState<string>('');
  const [isStable, setIsStable] = useState<boolean>(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Universal Server Network Broadcast states
  const [isServerStreaming, setIsServerStreaming] = useState<boolean>(false);
  const [hardwareConnected, setHardwareConnected] = useState<boolean>(false);
  const [serverPort, setServerPort] = useState<string>('COM4');
  const [availablePorts, setAvailablePorts] = useState<Array<{ path: string; manufacturer?: string; friendlyName?: string }>>([]);
  const [fault, setFault] = useState<ScaleFault | null>(null);
  const [recentFault, setRecentFault] = useState<boolean>(false);
  const [lastFaultTime, setLastFaultTime] = useState<number | null>(null);

  const [baudRate, setBaudRateState] = useState<number>(() => {
    const saved = localStorage.getItem(STORAGE_BAUD_RATE);
    return saved ? parseInt(saved, 10) || DEFAULT_BAUD_RATE : DEFAULT_BAUD_RATE;
  });

  const [autoConnect, setAutoConnectState] = useState<boolean>(() => {
    const saved = localStorage.getItem(STORAGE_AUTO_CONNECT);
    return saved !== 'false'; // Default to true
  });

  const portRef = useRef<WebSerialPort | null>(null);
  const readerRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);
  const keepReadingRef = useRef<boolean>(false);
  const recentReadingsRef = useRef<number[]>([]);
  // Debounces per-frame fault results from the local USB indicator.
  const faultTrackerRef = useRef(createFaultTracker());
  const lastLocalFaultRef = useRef<number>(0);
  // Signal watchdog: last readable frame, last byte of any kind, and what it said.
  const lastFrameAtRef = useRef<number>(0);
  const lastByteAtRef = useRef<number>(0);
  const lastPreviewRef = useRef<string>('');
  const lastFrameFaultRef = useRef<ScaleFault | null>(null);
  const [unreadableText, setUnreadableText] = useState<string | null>(null);

  // Throttle broadcast to universal server hub
  const lastBroadcastRef = useRef<{
    time: number;
    weight: number | null;
    isStable: boolean;
    fault: ScaleFault | null;
  }>({ time: 0, weight: null, isStable: false, fault: null });
  const broadcastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setBaudRate = (rate: number) => {
    setBaudRateState(rate);
    localStorage.setItem(STORAGE_BAUD_RATE, String(rate));
  };

  const setAutoConnect = (enable: boolean) => {
    setAutoConnectState(enable);
    localStorage.setItem(STORAGE_AUTO_CONNECT, enable ? 'true' : 'false');
  };

  useEffect(() => {
    const supported = typeof navigator !== 'undefined' && 'serial' in navigator;
    setIsSupported(supported);
  }, []);

  /**
   * Broadcast live scale reading from this PC to the universal server stream.
   * This transmits live weight to all other computers on the factory/mill network!
   */
  const broadcastReading = useCallback((weight: number, stable: boolean, raw: string, frameFault: ScaleFault | null = null) => {
    const now = Date.now();
    const last = lastBroadcastRef.current;
    const weightChanged = last.weight !== weight || last.isStable !== stable || last.fault !== frameFault;
    const timeElapsed = now - last.time;

    const doSend = async () => {
      lastBroadcastRef.current = { time: Date.now(), weight, isStable: stable, fault: frameFault };
      try {
        const url = getScaleApiUrl('/weighbridge/scale/broadcast');
        await fetch(url, {
          method: 'POST',
          // /scale/broadcast and /scale/config are writes: the server refuses a
        // query capability token for these, so the Bearer header is required.
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            liveWeight: weight,
            isStable: stable,
            rawText: raw,
            port: serverPort || 'COM4',
            isConnected: true,
            fault: frameFault,
            error: frameFault ? `${frameFault} (${describeScaleFault(frameFault)})` : null,
          }),
        });
      } catch {
        /* ignore network hiccups during high frequency streaming */
      }
    };

    if (weightChanged && timeElapsed >= 150) {
      if (broadcastTimerRef.current) {
        clearTimeout(broadcastTimerRef.current);
        broadcastTimerRef.current = null;
      }
      doSend();
    } else if (weightChanged) {
      if (!broadcastTimerRef.current) {
        broadcastTimerRef.current = setTimeout(() => {
          broadcastTimerRef.current = null;
          doSend();
        }, Math.max(20, 150 - timeElapsed));
      }
    } else if (timeElapsed >= UNCHANGED_REPEAT_MS) {
      doSend();
    }
  }, [serverPort]);

  const reportDisconnect = useCallback(async () => {
    try {
      const url = getScaleApiUrl('/weighbridge/scale/broadcast');
      await fetch(url, {
        method: 'POST',
        // /scale/broadcast and /scale/config are writes: the server refuses a
        // query capability token for these, so the Bearer header is required.
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          isConnected: false,
          error: 'USB scale disconnected from Kata Cabin terminal',
        }),
      });
    } catch {}
  }, []);

  /**
   * Process and parse raw serial stream from scale indicator.
   * Weighbridge format: packets ending in ETX (♥ / 0x03), CR, or LF containing digits (e.g. "000080♥" or "0000000♥")
   */
  const processChunk = useCallback((textChunk: string, bufferRef: { current: string }) => {
    bufferRef.current += textChunk;

    // Show friendly preview in UI (render \x03 as ♥ and newlines as ↵). Display only:
    // fault and weight are decided from complete frames below, never from this.
    const preview = bufferRef.current.slice(-25).replace(/\x03/g, '♥').replace(/[\r\n]+/g, '↵');
    setRawText(preview);
    lastByteAtRef.current = Date.now();
    lastPreviewRef.current = preview;

    // The newest complete frame decides. Each entry is either a weight or a fault.
    let frameText: string | null = null;
    let frameWeight: number | null = null;
    let frameFault: ScaleFault | null = null;

    // Split accumulated buffer into frames by ETX (\x03), STX (\x02), CR, LF or EOT
    const frames = bufferRef.current.split(/[\x02\x03\r\n\x04]+/);
    if (frames.length > 1) {
      for (let i = frames.length - 2; i >= 0; i--) {
        const frame = frames[i].trim();
        if (!frame) continue;
        const f = detectScaleFault(frame);
        if (f) {
          frameFault = f;
          frameText = frame;
          break;
        }
        const numMatch = frame.match(/-?\d{2,8}/);
        if (numMatch) {
          const val = parseInt(numMatch[0], 10);
          if (!isNaN(val)) {
            frameWeight = val;
            frameText = frame;
            break;
          }
        }
      }
      // Retain only the incomplete tail
      bufferRef.current = frames[frames.length - 1];
    } else {
      // Indicator without delimiters: the latest 4-8 digit run is the weight,
      // unless fault text arrived after it.
      const directMatches = [...bufferRef.current.matchAll(/-?\d{4,8}/g)];
      const latest = directMatches[directMatches.length - 1];
      const afterLatest = latest ? bufferRef.current.slice(latest.index! + latest[0].length) : bufferRef.current;
      const tailFault = detectScaleFault(afterLatest);
      if (tailFault) {
        frameFault = tailFault;
        frameText = afterLatest.trim();
        bufferRef.current = '';
      } else if (latest) {
        const val = parseInt(latest[0], 10);
        if (!isNaN(val)) {
          frameWeight = val;
          frameText = latest[0];
          bufferRef.current = afterLatest;
        }
      }
    }

    // Prevent buffer memory leak
    if (bufferRef.current.length > 150) {
      bufferRef.current = bufferRef.current.slice(-30);
    }

    if (frameFault === null && frameWeight === null) return;
    lastFrameAtRef.current = Date.now();
    lastFrameFaultRef.current = frameFault;
    setUnreadableText(null);

    const tracker = faultTrackerRef.current;
    const steadyFault = tracker.push(frameFault);

    if (steadyFault) {
      const now = Date.now();
      lastLocalFaultRef.current = now;
      setFault(steadyFault);
      setError(`${steadyFault} (${describeScaleFault(steadyFault)})`);
      setLiveWeight(null);
      setIsStable(false);
      setRecentFault(true);
      setLastFaultTime(now);
      setLastUpdated(new Date());
      recentReadingsRef.current = [];
      broadcastReading(0, false, frameText ?? steadyFault, steadyFault);
      return;
    }

    // One unconfirmed fault frame: no weight in it, and not enough to raise the fault.
    if (frameWeight === null) return;

    setFault(null); // also clears a fault raised by the signal watchdog
    setError(null);
    setLiveWeight(frameWeight);
    setLastUpdated(new Date());
    setRecentFault(lastLocalFaultRef.current > 0 && Date.now() - lastLocalFaultRef.current < RECOVERY_WINDOW_MS);

    // Track stability (last readings within +/- 2 kg)
    const recent = recentReadingsRef.current;
    recent.push(frameWeight);
    if (recent.length > 5) recent.shift();

    let stable = false;
    if (recent.length >= 3) {
      const min = Math.min(...recent);
      const max = Math.max(...recent);
      stable = max - min <= 2;
      setIsStable(stable);
    }

    // Broadcast the decided frame (not the rolling buffer) to the other PCs.
    broadcastReading(frameWeight, stable, frameText ?? String(frameWeight), null);
  }, [broadcastReading]);

  /**
   * Continuous read loop directly on Uint8Array to avoid TransformStream buffering/stalls.
   */
  const startReading = useCallback(async (port: WebSerialPort) => {
    keepReadingRef.current = true;

    // A line error (the indicator power-cycling, a break, a garbled byte) kills
    // the current stream, but the browser then hands out a fresh port.readable.
    // Carry on with that one; it is null only when the USB device is really gone.
    while (keepReadingRef.current && port.readable) {
      const reader: ReadableStreamDefaultReader<Uint8Array> = port.readable.getReader();
      readerRef.current = reader;
      const decoder = new TextDecoder('utf-8', { fatal: false });
      const bufferRef = { current: '' };
      let ended = false;

      try {
        // Assert DTR and RTS signals so the RS232-USB bridge continuously streams
        try {
          await (port as any).setSignals?.({ dataTerminalReady: true, requestToSend: true });
        } catch {
          /* ignore if device doesn't support signal manipulation */
        }

        while (keepReadingRef.current) {
          const { value, done } = await reader.read();
          if (done) {
            ended = true;
            break;
          }
          if (value && value.length > 0) {
            const textChunk = decoder.decode(value, { stream: true });
            processChunk(textChunk, bufferRef);
          }
        }
      } catch (err: any) {
        if (keepReadingRef.current) {
          console.error('Scale reading error:', err);
          setError(err?.message || 'Error reading scale data');
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {}
      }
      if (ended) break;
    }
  }, [processChunk]);

  /**
   * Signal watchdog. Many indicators simply stop transmitting (or send text we
   * do not know) while they show NO DLC. Without this the last good weight
   * stayed on screen marked STABLE and could be saved on a ticket. Nothing is
   * broadcast meanwhile, so other PCs go OFFLINE through the server's timeout.
   */
  useEffect(() => {
    if (!isLocalConnected) return;
    const id = setInterval(() => {
      const now = Date.now();
      if (now - lastFrameAtRef.current < SIGNAL_LOST_MS) return;
      const lost = faultTrackerRef.current.fault ?? lastFrameFaultRef.current ?? 'NO SIGNAL';
      recentReadingsRef.current = [];
      setLiveWeight(null);
      setIsStable(false);
      setRecentFault(false);
      setFault(lost);
      setError(`${lost} (${describeScaleFault(lost)})`);
      setUnreadableText(now - lastByteAtRef.current < SIGNAL_LOST_MS ? lastPreviewRef.current : null);
    }, 1000);
    return () => clearInterval(id);
  }, [isLocalConnected]);

  /**
   * Internal helper to open an existing or selected port.
   */
  const openPort = useCallback(async (port: WebSerialPort): Promise<boolean> => {
    try {
      setIsConnecting(true);
      setError(null);

      await port.open({
        baudRate,
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
      });

      portRef.current = port;
      faultTrackerRef.current.reset();
      lastFrameAtRef.current = Date.now();
      lastFrameFaultRef.current = null;
      setFault(null);
      setIsConnected(true);
      setIsLocalConnected(true);
      setIsConnecting(false);

      // Handle device disconnect event (unplugged USB)
      const onDisconnect = () => {
        disconnect();
        reportDisconnect();
        toast.info('Scale disconnected');
      };
      port.addEventListener('disconnect', onDisconnect);

      startReading(port);

      // Immediately notify server that terminal is online
      broadcastReading(0, true, '000000');

      return true;
    } catch (err: any) {
      console.error('Failed to open scale port:', err);
      setIsConnected(false);
      setIsLocalConnected(false);
      setIsConnecting(false);
      const msg = err?.message || String(err);
      if (msg.includes('already open')) {
        setIsConnected(true);
        setIsLocalConnected(true);
        return true;
      }
      setError(msg);
      return false;
    }
  }, [baudRate, startReading, reportDisconnect, broadcastReading]);

  /**
   * Connect to scale. Prompts user if not previously granted, or uses existing port.
   */
  const connect = useCallback(async (): Promise<boolean> => {
    if (!isSupported) {
      toast.error('Web Serial is not supported in this browser. Please use Chrome or Edge.');
      return false;
    }

    try {
      setIsConnecting(true);
      setError(null);

      // Check if we already have a granted port
      const serial = (navigator as any).serial;
      const existingPorts: WebSerialPort[] = await serial.getPorts();

      let targetPort: WebSerialPort;
      if (existingPorts.length > 0) {
        targetPort = existingPorts[0];
      } else {
        // Request port permission from user (shows browser COM port picker)
        targetPort = await serial.requestPort();
      }

      if (!targetPort) {
        setIsConnecting(false);
        return false;
      }

      const success = await openPort(targetPort);
      if (success) {
        toast.success(`Scale connected at ${baudRate} baud`);
      }
      return success;
    } catch (err: any) {
      setIsConnecting(false);
      if (err?.name === 'NotFoundError') {
        // User cancelled port selection dialog
        return false;
      }
      console.error('Scale connection failed:', err);
      setError(err?.message || 'Failed to connect to scale');
      toast.error(err?.message || 'Failed to connect to scale');
      return false;
    }
  }, [isSupported, baudRate, openPort]);

  /**
   * Disconnect and release the serial port.
   */
  const disconnect = useCallback(async () => {
    keepReadingRef.current = false;

    try {
      if (readerRef.current) {
        await readerRef.current.cancel().catch(() => {});
        readerRef.current = null;
      }
      if (portRef.current) {
        await portRef.current.close().catch(() => {});
        portRef.current = null;
      }
    } catch (err) {
      console.error('Error closing scale port:', err);
    } finally {
      setIsConnected(false);
      setIsLocalConnected(false);
      setIsConnecting(false);
      setLiveWeight(null);
      setIsStable(false);
      // Unplugged is OFFLINE, not a load-cell fault.
      faultTrackerRef.current.reset();
      setFault(null);
      setUnreadableText(null);
      reportDisconnect();
    }
  }, [reportDisconnect]);

  /**
   * Auto-connect on startup if previously granted permission.
   */
  useEffect(() => {
    if (!isSupported || !autoConnect) return;

    let mounted = true;
    const tryAutoConnect = async () => {
      try {
        const serial = (navigator as any).serial;
        const ports: WebSerialPort[] = await serial.getPorts();
        if (ports.length > 0 && mounted && !portRef.current) {
          // Previously authorized port detected, automatically open it
          await openPort(ports[0]);
        }
      } catch (err) {
        console.warn('Scale auto-connect skipped:', err);
      }
    };

    tryAutoConnect();

    return () => {
      mounted = false;
    };
  }, [isSupported, autoConnect, openPort]);

  // Clean up port on window unload
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (portRef.current) {
        keepReadingRef.current = false;
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  /**
   * Background Network Stream: Automatically receive live scale weight from server broadcast.
   * Prefer SSE; poll only when the stream has stopped delivering updates.
   */
  useEffect(() => {
    let es: EventSource | null = null;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let isCancelled = false;
    let lastStreamMessage = 0;
    let pollController: AbortController | null = null;

    // /scale/stream is an EventSource, which cannot send an Authorization
    // header, so it carries the capability token in the query string instead.
    // Until that token exists there is nothing to connect with, and re-running
    // on it means the stream reconnects by itself once it lands.
    if (!mediaToken) return;

    const streamUrl = getScaleApiUrl('/weighbridge/scale/stream');
    const liveUrl = getScaleApiUrl('/weighbridge/scale/live');

    /**
     * Apply one reading from the server (SSE or poll). The fault comes from the
     * server's explicit `fault` field. Older servers did not send it, so fall
     * back to classifying the indicator frame text. `error` alone is never a
     * fault: a connection error means OFFLINE, not NO DLC.
     */
    const applyServerReading = (data: any) => {
      setIsServerStreaming(true);
      if (data.port) setServerPort(data.port);
      if (Array.isArray(data.availablePorts)) setAvailablePorts(data.availablePorts);
      setHardwareConnected(!!data.isConnected);
      if (portRef.current) return;

      if (!data.isConnected) {
        setFault(null);
        // Never leave the last weight standing on an offline screen.
        setLiveWeight(null);
        setIsStable(false);
        if (data.error) setError(data.error);
        setIsConnected(false);
        return;
      }

      const serverFault: ScaleFault | null =
        'fault' in data ? (data.fault ?? null) : detectScaleFault(data.rawText);
      setFault(serverFault);
      if (serverFault) {
        setError(data.error || `${serverFault} (${describeScaleFault(serverFault)})`);
        setLiveWeight(null);
        setIsStable(false);
        setRecentFault(true);
        setLastFaultTime(data.lastFaultTime || Date.now());
      } else {
        setLiveWeight(data.liveWeight != null ? Number(data.liveWeight) : 0);
        setIsStable(!!data.isStable);
        setError(data.error || null);
        setRecentFault(!!data.recentFault);
        setLastFaultTime(data.lastFaultTime || null);
      }
      setRawText(data.rawText || `${data.liveWeight ?? 0} kg`);
      setLastUpdated(new Date(data.lastUpdated || Date.now()));
      setIsConnected(true);
    };

    const fetchLiveScale = async () => {
      if (portRef.current || isCancelled || pollController || Date.now() - lastStreamMessage < 3000) return;
      const controller = new AbortController();
      pollController = controller;
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(liveUrl, { cache: 'no-store', signal: controller.signal });
        if (res.ok) {
          const data = await res.json();
          if (isCancelled || portRef.current || Date.now() - lastStreamMessage < 3000) return;
          applyServerReading(data);
        }
      } catch {} finally {
        clearTimeout(timeout);
        if (pollController === controller) pollController = null;
      }
    };

    // Immediate initial sync
    fetchLiveScale();

    // Keep the fallback responsive, without concurrent polls or duplicate SSE traffic.
    pollInterval = setInterval(fetchLiveScale, 600);

    // Parallel Server-Sent Events (SSE) for low latency
    try {
      es = new EventSource(streamUrl);
      es.addEventListener('heartbeat', () => { lastStreamMessage = Date.now(); });

      es.onmessage = (event) => {
        if (isCancelled || portRef.current) return;
        try {
          const data = JSON.parse(event.data);
          lastStreamMessage = Date.now();
          applyServerReading(data);
        } catch {}
      };

      es.onerror = () => {
        lastStreamMessage = 0;
        void fetchLiveScale();
      };
    } catch {}

    return () => {
      isCancelled = true;
      pollController?.abort();
      if (es) es.close();
      if (pollInterval) clearInterval(pollInterval);
    };
  }, [mediaToken]);

  const switchServerPort = useCallback(async (port: string, rate?: number): Promise<boolean> => {
    try {
      const url = getScaleApiUrl('/weighbridge/scale/config');
      const res = await fetch(url, {
        method: 'POST',
        // /scale/broadcast and /scale/config are writes: the server refuses a
        // query capability token for these, so the Bearer header is required.
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ port, baudRate: rate || baudRate }),
      });
      if (res.ok) {
        toast.success(`Server scale port switched to ${port}`);
        return true;
      }
    } catch {}
    return false;
  }, [baudRate]);

  // Unified status: Online if either local USB is connected OR universal network stream is receiving live weight
  const isScaleOnline = isLocalConnected || hardwareConnected;
  const connectionMode: ScaleConnectionMode = isLocalConnected
    ? 'LOCAL_USB'
    : hardwareConnected
    ? 'NETWORK_STREAM'
    : 'OFFLINE';

  return (
    <ScaleContext.Provider
      value={{
        isSupported,
        isConnected: isConnected || isLocalConnected,
        isLocalConnected,
        isScaleOnline,
        connectionMode,
        isConnecting,
        liveWeight,
        rawText,
        isStable,
        lastUpdated,
        error,
        baudRate,
        setBaudRate,
        autoConnect,
        setAutoConnect,
        connect,
        disconnect,
        isServerStreaming,
        hardwareConnected,
        serverPort,
        availablePorts,
        switchServerPort,
        fault,
        recentFault,
        lastFaultTime,
        unreadableText,
      }}
    >
      {children}
    </ScaleContext.Provider>
  );
}

export function useScale(): ScaleContextType {
  const context = useContext(ScaleContext);
  if (!context) {
    throw new Error('useScale must be used within a ScaleProvider');
  }
  return context;
}
