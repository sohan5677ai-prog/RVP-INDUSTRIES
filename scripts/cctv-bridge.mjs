#!/usr/bin/env node
/**
 * RVP Industries - Kata Cabin CCTV Dual-Camera Bridge Daemon
 * 
 * Bridges local CP PLUS CCTV cameras (IP/RTSP on 192.168.1.101 & 192.168.1.102)
 * using high-performance persistent RTSP FFmpeg pipes for ultra-low latency (<100ms).
 * 
 * Features:
 * 1) Continuous zero-latency RTSP streaming via FFmpeg image2pipe
 * 2) Local HTTP snapshot endpoint: http://127.0.0.1:4000/api/weighbridge/cctv/snapshot?cam=1
 * 3) Local MJPEG live stream endpoint: http://127.0.0.1:4000/api/weighbridge/cctv/stream?cam=1
 * 4) Automatic cloud relay to Render ERP (https://rvp-server.onrender.com)
 */

import http from 'http';
import https from 'https';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import util from 'util';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.resolve(SCRIPT_DIR, '../logs');
const LOG_FILE = path.join(LOG_DIR, 'cctv-bridge.log');
const LOCAL_CONFIG_FILE = process.env.CCTV_BRIDGE_CONFIG || path.join(SCRIPT_DIR, 'cctv-bridge.config.json');

fs.mkdirSync(LOG_DIR, { recursive: true });
try {
  if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) {
    fs.renameSync(LOG_FILE, `${LOG_FILE}.previous`);
  }
} catch {}

for (const level of ['log', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    original(...args);
    try {
      fs.appendFileSync(
        LOG_FILE,
        `${new Date().toISOString()} [${level.toUpperCase()}] ${util.format(...args)}\n`,
        'utf8'
      );
    } catch {}
  };
}

// Global safety guards so network drops or closed sockets never terminate this process
process.on('uncaughtException', (err) => {
  console.error('[CCTV-BRIDGE] Uncaught exception (prevented crash):', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[CCTV-BRIDGE] Unhandled rejection (prevented crash):', reason?.message || reason);
});

function loadLocalConfig() {
  if (!fs.existsSync(LOCAL_CONFIG_FILE)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(LOCAL_CONFIG_FILE, 'utf8'));
    console.log(`[CCTV-BRIDGE] Loaded local configuration: ${LOCAL_CONFIG_FILE}`);
    return parsed;
  } catch (err) {
    console.error(`[CCTV-BRIDGE] Cannot read ${LOCAL_CONFIG_FILE}: ${err.message}`);
    return {};
  }
}

const LOCAL_CONFIG = loadLocalConfig();
const setting = (name, fallback = '') => process.env[name] || LOCAL_CONFIG[name] || fallback;

// The server's signing key, only needed to derive the two keys below when they
// are not set directly. Never written in this file: anyone who can read the repo
// could then sign in as any user. Looked for in the environment, in
// cctv-bridge.config.json, and in server/.env on a PC that also has the server.
function readServerSecret() {
  const configured = setting('JWT_SECRET');
  if (configured) return configured;
  try {
    const env = fs.readFileSync(path.join(SCRIPT_DIR, '..', 'server', '.env'), 'utf8');
    return env.match(/^\s*JWT_SECRET\s*=\s*["']?([^"'\r\n]+)/m)?.[1]?.trim() || '';
  } catch { return ''; }
}

function deriveKey(label, encoding, settingName) {
  const secret = readServerSecret();
  if (!secret) {
    console.error(`[CCTV-BRIDGE] ${settingName} is not set. Add it to scripts/cctv-bridge.config.json and restart.`);
    return '';
  }
  return crypto.createHmac('sha256', secret).update(label).digest(encoding);
}

function getDefaultBridgeKey() {
  return deriveKey('rvp-cctv-bridge-v1', 'hex', 'CCTV_BRIDGE_KEY');
}

const CONFIG = {
  cloudApiUrl: setting('CLOUD_API_URL', 'https://rvp-server.onrender.com/api').replace(/\/+$/, ''),
  localPort: Number(setting('BRIDGE_LOCAL_PORT', 4004)),
  // One fresh frame per second is enough for a remote operating console and
  // avoids piling up uploads while Render is waking or the internet is slow.
  cloudBroadcastIntervalMs: Number(setting('CCTV_CLOUD_FRAME_INTERVAL_MS', 1000)),
  // Gap between demand checks. The cloud holds each idle check open for
  // demandWaitSec and answers the moment a lorry rolls on, so this is not a delay.
  demandCheckIntervalMs: Number(setting('CCTV_DEMAND_CHECK_INTERVAL_MS', 3000)),
  demandWaitSec: Number(setting('CCTV_DEMAND_WAIT_SEC', 25)),
  bridgeKey: setting('CCTV_BRIDGE_KEY') || getDefaultBridgeKey(),
  cameras: {
    1: {
      label: 'CAM 1: ENTRY',
      ip: setting('CCTV_CAM1_IP', '192.168.1.101'),
      port: 80,
      user: setting('CCTV_CAM1_USER', 'admin'),
      pass: setting('CCTV_CAM1_PASS', 'admin@123'),
      channel: 1,
      rtspUrl: setting('CCTV_CAM1_RTSP', 'rtsp://admin:admin%40123@192.168.1.101:554/cam/realmonitor?channel=1&subtype=1'),
      rtspHdUrl: setting('CCTV_CAM1_RTSP_HD', 'rtsp://admin:admin%40123@192.168.1.101:554/cam/realmonitor?channel=1&subtype=0'),
    },
    2: {
      label: 'CAM 2: EXIT',
      ip: setting('CCTV_CAM2_IP', '192.168.1.102'),
      port: 80,
      user: setting('CCTV_CAM2_USER', 'admin'),
      pass: setting('CCTV_CAM2_PASS', 'admin@123'),
      channel: 1,
      rtspUrl: setting('CCTV_CAM2_RTSP', 'rtsp://admin:admin%40123@192.168.1.102:554/cam/realmonitor?channel=1&subtype=0'),
      rtspHdUrl: setting('CCTV_CAM2_RTSP_HD', 'rtsp://admin:admin%40123@192.168.1.102:554/cam/realmonitor?channel=1&subtype=0'),
    },
  },
};

// Locate FFmpeg
const FFMPEG_CANDIDATES = [
  'C:\\Program Files (x86)\\T.O.P\\FFmpeg\\ffmpeg.exe',
  'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
  'ffmpeg',
];
let foundFfmpeg = null;
for (const cand of FFMPEG_CANDIDATES) {
  if (cand === 'ffmpeg') {
    foundFfmpeg = cand;
    break;
  }
  if (fs.existsSync(cand)) {
    foundFfmpeg = cand;
    break;
  }
}

// In-memory latest frames and active MJPEG listeners
const latestFrames = {
  1: { buffer: null, timestamp: 0, method: null, count: 0 },
  2: { buffer: null, timestamp: 0, method: null, count: 0 },
};

const streamSubscribers = {
  1: new Set(),
  2: new Set(),
};

/**
 * `relayWanted` / `relayReason` / `relayIntervalMs` carry the server's
 * directive from GET /cctv/demand: send pictures while a lorry is on the
 * weighbridge or someone outside the cabin is watching, nothing otherwise.
 * Starts OFF; the first demand check (3 s after start) turns it on if needed.
 */
const cloudUpload = {
  1: { inFlight: false, lastAttemptAt: 0, lastSuccessAt: 0, lastErrorAt: 0, lastError: null, consecutiveErrors: 0, nextUploadAt: 0, relayWanted: false, relayReason: null, relayIntervalMs: null },
  2: { inFlight: false, lastAttemptAt: 0, lastSuccessAt: 0, lastErrorAt: 0, lastError: null, consecutiveErrors: 0, nextUploadAt: 0, relayWanted: false, relayReason: null, relayIntervalMs: null },
};

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

function parseDigestHeader(header) {
  const params = {};
  const regex = /(\w+)=(?:"([^"]+)"|([^\s,]+))/g;
  let match;
  while ((match = regex.exec(header)) !== null) {
    params[match[1]] = match[2] || match[3];
  }
  return params;
}

/**
 * Fallback: Capture frame using CP PLUS HTTP Digest snapshot
 */
async function captureViaHttpDigest(cfg) {
  const uri = `/cgi-bin/snapshot.cgi?channel=${cfg.channel}`;
  const challenge = await new Promise((resolve) => {
    const req = http.get({ host: cfg.ip, port: cfg.port, path: uri, timeout: 1500 }, (res) => {
      resolve(res.headers['www-authenticate'] || null);
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });

  if (!challenge) throw new Error(`Device at ${cfg.ip} unreachable`);

  const parsed = parseDigestHeader(challenge);
  const realm = parsed.realm;
  const nonce = parsed.nonce;
  const qop = parsed.qop;
  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');
  const ha1 = md5(`${cfg.user}:${realm}:${cfg.pass}`);
  const ha2 = md5(`GET:${uri}`);

  let response;
  if (qop && qop.includes('auth')) {
    response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
  } else {
    response = md5(`${ha1}:${nonce}:${ha2}`);
  }

  let authHeader = `Digest username="${cfg.user}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}"`;
  if (qop) authHeader += `, qop="auth", nc=${nc}, cnonce="${cnonce}"`;

  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: cfg.ip,
        port: cfg.port,
        path: uri,
        headers: { Authorization: authHeader },
        timeout: 2500,
      },
      (res) => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (buf.length > 500) resolve(buf);
          else reject(new Error('Invalid image payload'));
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

// Reusable Keep-Alive Agents for ultra-low latency & connection persistence
const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 6,
  keepAliveMsecs: 15000,
  timeout: 8000,
});
const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 6,
  keepAliveMsecs: 15000,
  timeout: 8000,
});

function dispatchToSubscribers(camNum, frame) {
  const subs = streamSubscribers[camNum];
  if (subs.size > 0) {
    const header = `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`;
    const footer = `\r\n`;
    for (const res of Array.from(subs)) {
      try {
        if (!res.writableEnded && !res.destroyed && res.writable) {
          res.write(header);
          res.write(frame);
          res.write(footer);
        } else {
          subs.delete(res);
        }
      } catch {
        subs.delete(res);
      }
    }
  }
}

/**
 * Restart policy for the RTSP workers.
 *
 * A camera that is simply not reachable used to be retried every 2 seconds
 * for as long as it stayed unreachable - 8,127 worker launches in ten days,
 * two log lines each, and no record anywhere of WHY ffmpeg gave up. The
 * reconnect is still fast when a working camera hiccups (the counter resets
 * the moment frames flow again), but a camera that is genuinely down now backs
 * off towards a minute between attempts instead of hammering it.
 */
const RTSP_RETRY_BASE_MS = 2000;
const RTSP_RETRY_MAX_MS = 60000;
/** Log the first few failures in full, then at most one line a minute. */
const RTSP_VERBOSE_FAILURES = 3;
const RTSP_LOG_QUIET_MS = 60000;

const rtspRetryState = {
  1: { consecutive: 0, lastLoggedAt: 0, sinceLastLog: 0 },
  2: { consecutive: 0, lastLoggedAt: 0, sinceLastLog: 0 },
};

/**
 * The one line worth keeping out of ffmpeg's stderr.
 *
 * Everything ffmpeg prints before it fails is banner: the version, the build
 * flags (one enormous line) and the library versions. That is what filled the
 * old 800-character buffer, so the actual error - "Connection refused", "401
 * Unauthorized", "Invalid data found" - was always the part that got dropped.
 */
function ffmpegFailureReason(stderr) {
  const noise =
    /^(ffmpeg version|\s*built with|\s*configuration:|\s*lib[a-z]+\s+\d|\s*Input #|\s*Stream #|\s*Metadata:|\s*encoder\s*:)/;
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !noise.test(l) && !l.includes('--enable-'));
  if (!lines.length) return `no diagnostic output from ffmpeg`;
  return lines.slice(-2).join(' | ').slice(0, 300);
}

/**
 * Queue the next attempt for a camera, with backoff and rate-limited logging.
 * `useHd` picks which stream the next attempt uses, preserving the existing
 * sub-stream -> main-stream alternation.
 */
function scheduleRtspRestart(camNum, useHd, reason) {
  const st = rtspRetryState[camNum];
  st.consecutive += 1;
  st.sinceLastLog += 1;

  const delay = Math.min(
    RTSP_RETRY_BASE_MS * 2 ** (st.consecutive - 1),
    RTSP_RETRY_MAX_MS
  );
  // Spread the two cameras out so they never retry in lockstep.
  const jitter = Math.floor(Math.random() * 500);

  const now = Date.now();
  const quiet = st.consecutive > RTSP_VERBOSE_FAILURES;
  if (!quiet || now - st.lastLoggedAt >= RTSP_LOG_QUIET_MS) {
    const suffix = quiet
      ? ` (${st.sinceLastLog} more attempts since the last line; ${st.consecutive} in a row)`
      : '';
    console.warn(
      `[CCTV-BRIDGE] Cam ${camNum} RTSP failed: ${reason}. Next try in ${Math.round(
        (delay + jitter) / 1000
      )}s${suffix}`
    );
    st.lastLoggedAt = now;
    st.sinceLastLog = 0;
  }

  setTimeout(() => startRtspWorker(camNum, useHd), delay + jitter);
}

/** A frame arrived: the camera is healthy again, so drop back to fast retries. */
function noteRtspRecovered(camNum) {
  const st = rtspRetryState[camNum];
  if (st.consecutive > 0) {
    console.log(
      `[CCTV-BRIDGE] Cam ${camNum} recovered after ${st.consecutive} failed attempt(s).`
    );
  }
  st.consecutive = 0;
  st.sinceLastLog = 0;
  st.lastLoggedAt = 0;
}

/**
 * High-Performance Persistent RTSP Worker using FFmpeg image2pipe
 * Streams JPEGs in real-time (~25 FPS, <50ms latency)
 */
function startRtspWorker(camNum, useHd = false) {
  const cfg = CONFIG.cameras[camNum];
  if (!foundFfmpeg) {
    console.log(`[CCTV-BRIDGE] FFmpeg not found, falling back to HTTP Digest for Cam ${camNum}`);
    startHttpPollingFallback(camNum);
    return;
  }

  const streamUrl = useHd ? cfg.rtspHdUrl : cfg.rtspUrl;
  const streamType = useHd ? 'Main-Stream (subtype=0)' : 'Sub-Stream (subtype=1)';
  console.log(`[CCTV-BRIDGE] Launching RTSP worker for Cam ${camNum} (${cfg.label}) using ${streamType}...`);

  const args = [
    '-rtsp_transport', 'tcp',
    '-probesize', '65536',          // Fast probe to prevent FFmpeg hanging 5-10s
    '-analyzeduration', '1000000',  // 1s max analysis
    '-stimeout', '5000000',         // 5s RTSP socket timeout
    '-fflags', 'nobuffer',
    '-flags', 'low_delay',
    '-i', streamUrl,
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-q:v', '5',
    '-r', '15',                    // Limit to 15 FPS to avoid CPU overload
    '-an',
    'pipe:1'
  ];

  const proc = spawn(foundFfmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let buffer = Buffer.alloc(0);
  let framesThisSec = 0;
  let lastFpsLog = Date.now();
  let lastFrameTime = Date.now();
  let hasReceivedAnyFrames = false;
  let stderrBuffer = '';

  proc.stderr.on('data', (d) => {
    stderrBuffer = (stderrBuffer + d.toString()).slice(-4000);
  });

  // Watchdog: 12 seconds grace for initial handshake/I-frame, 6 seconds once streaming
  const watchdog = setInterval(() => {
    const timeoutMs = hasReceivedAnyFrames ? 6000 : 12000;
    if (Date.now() - lastFrameTime > timeoutMs) {
      // Killing the worker makes 'close' fire, which schedules the restart -
      // so this only reports the stall, and reports it in one line rather
      // than dumping ffmpeg's version banner.
      console.warn(
        `[CCTV-BRIDGE] Cam ${camNum} RTSP watchdog: no frames for ${timeoutMs / 1000}s (${ffmpegFailureReason(stderrBuffer)}). Restarting worker...`
      );
      clearInterval(watchdog);
      try { proc.kill('SIGKILL'); } catch {}
    }
  }, 2000);

  proc.stdout.on('data', (chunk) => {
    lastFrameTime = Date.now();
    if (!hasReceivedAnyFrames) noteRtspRecovered(camNum);
    hasReceivedAnyFrames = true;
    buffer = Buffer.concat([buffer, chunk]);

    // Parse JPEG frames (Starts 0xFF 0xD8, Ends 0xFF 0xD9)
    while (true) {
      const startIndex = buffer.indexOf(Buffer.from([0xff, 0xd8]));
      if (startIndex === -1) {
        buffer = Buffer.alloc(0);
        break;
      }
      const endIndex = buffer.indexOf(Buffer.from([0xff, 0xd9]), startIndex + 2);
      if (endIndex === -1) {
        if (startIndex > 0) buffer = buffer.subarray(startIndex);
        break;
      }
      const frame = buffer.subarray(startIndex, endIndex + 2);
      buffer = buffer.subarray(endIndex + 2);

      latestFrames[camNum] = {
        buffer: frame,
        timestamp: Date.now(),
        method: 'RTSP-LIVE',
        count: latestFrames[camNum].count + 1,
      };

      framesThisSec++;
      dispatchToSubscribers(camNum, frame);
    }

    if (Date.now() - lastFpsLog >= 10000) {
      const fps = (framesThisSec / 10).toFixed(1);
      console.log(`[CCTV-BRIDGE] Cam ${camNum} (${cfg.label}): Live streaming at ${fps} FPS (ultra-low latency)`);
      framesThisSec = 0;
      lastFpsLog = Date.now();
    }
  });

  // 'error' and 'close' can both fire for one worker; restart exactly once.
  let settled = false;
  const settle = (reason, nextUsesHd) => {
    if (settled) return;
    settled = true;
    clearInterval(watchdog);
    scheduleRtspRestart(camNum, nextUsesHd, reason);
  };

  proc.on('close', (code) => {
    // A worker that never produced a frame failed to connect, and ffmpeg's own
    // stderr says why - that reason used to be discarded on this path, which is
    // why thousands of these left nothing to go on. One that WAS streaming and
    // then stopped is a drop, not a misconfiguration, and retries immediately
    // because the counter was reset by the first frame.
    const reason = hasReceivedAnyFrames
      ? `stream ended after streaming (exit code ${code})`
      : `could not start (exit code ${code}): ${ffmpegFailureReason(stderrBuffer)}`;
    // Alternate sub-stream -> main-stream while nothing has ever come through.
    settle(reason, !hasReceivedAnyFrames && !useHd);
  });

  proc.on('error', (err) => {
    // Spawn itself failed (ffmpeg missing or not executable). This path used to
    // clear the watchdog and return WITHOUT scheduling anything, so the camera
    // stayed dead until the bridge was restarted by hand.
    settle(`worker could not be started: ${err.message}`, useHd);
  });
}

// Safety net: if RTSP ever stalls or drops (>2s), HTTP Digest immediately fills the gap
setInterval(async () => {
  for (const num of [1, 2]) {
    const frame = latestFrames[num];
    if (!frame || !frame.buffer || Date.now() - frame.timestamp > 2000) {
      try {
        const buf = await captureViaHttpDigest(CONFIG.cameras[num]);
        if (buf && buf.length > 500) {
          latestFrames[num] = {
            buffer: buf,
            timestamp: Date.now(),
            method: 'HTTP-DIGEST-BACKUP',
            count: (latestFrames[num]?.count || 0) + 1,
          };
          dispatchToSubscribers(num, buf);
        }
      } catch {}
    }
  }
}, 1000);

/**
 * Fallback polling if FFmpeg is not available
 */
async function startHttpPollingFallback(camNum) {
  const cfg = CONFIG.cameras[camNum];
  while (true) {
    try {
      const buf = await captureViaHttpDigest(cfg);
      latestFrames[camNum] = {
        buffer: buf,
        timestamp: Date.now(),
        method: 'HTTP-DIGEST',
        count: latestFrames[camNum].count + 1,
      };
      await new Promise((r) => setTimeout(r, 200));
    } catch {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

/**
 * One small HTTPS request to the cloud ERP. Resolves with the parsed JSON reply
 * (or null when it is not JSON); rejects on a network error or non-2xx status,
 * with `statusCode` on the error so callers can tell "old server" from "down".
 */
function cloudRequest(method, pathAndQuery, { body = null, contentType = null, timeoutMs = 6000 } = {}) {
  const cloudUrl = `${CONFIG.cloudApiUrl}${pathAndQuery}`;
  return new Promise((resolve, reject) => {
    const isHttps = cloudUrl.startsWith('https:');
    const lib = isHttps ? https : http;
    const urlObj = new URL(cloudUrl);
    const headers = {
      'X-CCTV-Bridge-Key': CONFIG.bridgeKey,
      'Connection': 'keep-alive',
    };
    if (body) {
      headers['Content-Type'] = contentType;
      headers['Content-Length'] = body.length;
    }

    const req = lib.request(
      {
        hostname: urlObj.hostname,
        port: urlObj.port || (isHttps ? 443 : 80),
        path: urlObj.pathname + urlObj.search,
        method,
        agent: isHttps ? httpsAgent : httpAgent,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        res.on('error', reject);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          const err = new Error(`HTTP ${res.statusCode}`);
          err.statusCode = res.statusCode;
          reject(err);
          return;
        }
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          // Never let a misbehaving response grow unbounded in cabin memory.
          if (text.length < 4096) text += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(text));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      reject(new Error('Timeout'));
    });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Raw JPEG bytes, not base64 in JSON: a third smaller on the wire, and the
 * server holds one Buffer instead of text + parsed object + decoded bytes.
 * Falls back to JSON for a server that predates raw uploads (it answers 400).
 */
let uploadAsJson = false;

async function broadcastToCloud(camNum, buffer) {
  if (!CONFIG.bridgeKey || CONFIG.bridgeKey.length < 24) {
    throw new Error('CCTV_BRIDGE_KEY is missing or too short');
  }
  if (!uploadAsJson) {
    try {
      const reply = await cloudRequest('POST', `/weighbridge/cctv/broadcast?cam=${camNum}`, {
        body: buffer,
        contentType: 'image/jpeg',
      });
      return reply?.relay ?? null;
    } catch (err) {
      if (err.statusCode !== 400 && err.statusCode !== 415) throw err;
      uploadAsJson = true;
      console.log('[CCTV-BRIDGE] Cloud server does not take raw JPEG uploads yet - using JSON');
    }
  }
  const payload = Buffer.from(JSON.stringify({ cam: camNum, image: buffer.toString('base64') }));
  const reply = await cloudRequest('POST', '/weighbridge/cctv/broadcast', {
    body: payload,
    contentType: 'application/json',
  });
  return reply?.relay ?? null;
}

/**
 * Apply the server's directive for one camera: send pictures or stay quiet.
 * The server turns the cameras on only while the weighbridge weight is
 * moving (and a short while after the lorry drives off). The rest of the
 * time nothing is uploaded.
 */
function applyDirective(num, relay) {
  const upload = cloudUpload[num];
  if (!relay || typeof relay.wanted !== 'boolean') return;
  const wasWanted = upload.relayWanted;
  upload.relayWanted = relay.wanted;
  upload.relayReason = relay.reason ?? null;
  upload.relayIntervalMs = Number.isFinite(relay.intervalMs) && relay.intervalMs > 0 ? relay.intervalMs : null;
  if (wasWanted !== upload.relayWanted) {
    const why = relay.reason === 'WEIGHING' ? 'a lorry is on the weighbridge'
      : 'no weight movement on the weighbridge';
    console.log(`[CCTV-BRIDGE] Cam ${num} cloud relay ${upload.relayWanted ? 'ON' : 'OFF'} - ${why}`);
  }
}

/**
 * The idle check: "should I be sending pictures?" The cloud holds it open until
 * a lorry arrives or the wait ends, so it is about two small replies a minute. `demandSupported` stays null until the first
 * answer; a server without the endpoint (404) puts the bridge back on the old
 * behaviour, where the directive rides back on each upload instead.
 */
let demandSupported = null;
let demandInFlight = false;
let demandLastErrorAt = 0;

setInterval(async () => {
  if (demandSupported === false || demandInFlight) return;
  if (!CONFIG.bridgeKey || CONFIG.bridgeKey.length < 24) return;
  demandInFlight = true;
  try {
    const reply = await cloudRequest('GET', `/weighbridge/cctv/demand?wait=${CONFIG.demandWaitSec}`, {
      timeoutMs: CONFIG.demandWaitSec * 1000 + 6000,
    });
    if (reply && reply.cams) {
      if (demandSupported !== true) {
        console.log('[CCTV-BRIDGE] Cloud relay is on-demand: pictures go up only while the weighbridge weight moves');
      }
      demandSupported = true;
      applyDirective(1, reply.cams[1]);
      applyDirective(2, reply.cams[2]);
    }
  } catch (err) {
    if (err.statusCode === 404) {
      demandSupported = false;
      for (const num of [1, 2]) cloudUpload[num].relayWanted = true;
      console.log('[CCTV-BRIDGE] Cloud server has no demand check yet - relaying the old way');
    } else if (Date.now() - demandLastErrorAt > 30000) {
      demandLastErrorAt = Date.now();
      console.warn(`[CCTV-BRIDGE] Cloud demand check: ${err.message}`);
    }
  } finally {
    demandInFlight = false;
  }
}, CONFIG.demandCheckIntervalMs);

/**
 * Upload timer. Sends a camera's latest frame only while the server wants it.
 */
setInterval(() => {
  for (const num of [1, 2]) {
    const frame = latestFrames[num];
    const upload = cloudUpload[num];
    // Quiet unless the server has asked for this camera. On an old server
    // (no demand check) relayWanted is forced on and the upload replies steer
    // the rate, as before.
    if (!upload.relayWanted && demandSupported !== false) continue;
    if (Date.now() < upload.nextUploadAt) continue;
    if (frame && frame.buffer && Date.now() - frame.timestamp < 3000 && !upload.inFlight) {
      upload.inFlight = true;
      upload.lastAttemptAt = Date.now();
      broadcastToCloud(num, frame.buffer)
        .then((relay) => {
          upload.lastSuccessAt = Date.now();
          upload.lastError = null;
          upload.consecutiveErrors = 0;
          applyDirective(num, relay);
          // Measure the gap from when this upload STARTED, so the round trip
          // does not quietly halve the rate.
          upload.nextUploadAt = upload.relayIntervalMs ? upload.lastAttemptAt + upload.relayIntervalMs : 0;
        })
        .catch((err) => {
          upload.lastError = err.message;
          upload.consecutiveErrors += 1;
          // Ease off a server that is down or restarting rather than retrying
          // every tick, capped so we recover promptly once it is back.
          upload.nextUploadAt =
            Date.now() + Math.min(30_000, CONFIG.cloudBroadcastIntervalMs * upload.consecutiveErrors);
          if (Date.now() - upload.lastErrorAt > 30000) {
            upload.lastErrorAt = Date.now();
            console.warn(`[CCTV-BRIDGE] Cloud relay Cam ${num}: ${err.message}`);
          }
        })
        .finally(() => {
          upload.inFlight = false;
        });
    }
  }
}, CONFIG.cloudBroadcastIntervalMs);

/**
 * Start embedded local HTTP server
 */
function startLocalServer() {
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const url = new URL(req.url, `http://localhost:${CONFIG.localPort}`);

    // 1. Instant Single Snapshot (Serves from RAM in <1ms)
    if (url.pathname === '/api/weighbridge/cctv/snapshot') {
      const camNum = url.searchParams.get('cam') === '2' ? 2 : 1;
      const frame = latestFrames[camNum];

      if (frame && frame.buffer) {
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Content-Length': frame.buffer.length,
          'X-Frame-Timestamp': String(frame.timestamp),
          'X-Frame-Method': frame.method || 'UNKNOWN',
        });
        return res.end(frame.buffer);
      } else {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Camera ${camNum} not ready yet` }));
      }
    }

    // 2. Continuous Native MJPEG Live Stream
    if (url.pathname === '/api/weighbridge/cctv/stream') {
      const camNum = url.searchParams.get('cam') === '2' ? 2 : 1;
      res.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=--frame',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Connection': 'close',
        'Pragma': 'no-cache',
      });

      const frame = latestFrames[camNum];
      if (frame && frame.buffer) {
        try {
          res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.buffer.length}\r\n\r\n`);
          res.write(frame.buffer);
          res.write('\r\n');
        } catch {
          // ignore initial write errors
        }
      }

      streamSubscribers[camNum].add(res);
      res.on('error', () => {
        streamSubscribers[camNum].delete(res);
      });
      req.on('close', () => {
        streamSubscribers[camNum].delete(res);
      });
      return;
    }

    // 3. Status & Diagnostic API
    if (url.pathname === '/api/weighbridge/cctv/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          cam1: {
            online: Date.now() - latestFrames[1].timestamp < 8000,
            lastSeen: latestFrames[1].timestamp || null,
            sizeBytes: latestFrames[1].buffer?.length || 0,
            method: latestFrames[1].method,
            ip: CONFIG.cameras[1].ip,
            cloudRelayOnline: Date.now() - cloudUpload[1].lastSuccessAt < 10000 || (!cloudUpload[1].relayWanted && !cloudUpload[1].lastError),
            cloudRelayConfigured: CONFIG.bridgeKey.length >= 24,
            cloudRelayLastAttempt: cloudUpload[1].lastAttemptAt || null,
            cloudRelayLastSuccess: cloudUpload[1].lastSuccessAt || null,
            cloudRelayError: cloudUpload[1].lastError,
            cloudRelayMode: cloudUpload[1].relayWanted ? 'ACTIVE' : 'IDLE',
            cloudRelayReason: cloudUpload[1].relayReason,
            cloudRelayIntervalMs: cloudUpload[1].relayIntervalMs ?? CONFIG.cloudBroadcastIntervalMs,
          },
          cam2: {
            online: Date.now() - latestFrames[2].timestamp < 8000,
            lastSeen: latestFrames[2].timestamp || null,
            sizeBytes: latestFrames[2].buffer?.length || 0,
            method: latestFrames[2].method,
            ip: CONFIG.cameras[2].ip,
            cloudRelayOnline: Date.now() - cloudUpload[2].lastSuccessAt < 10000 || (!cloudUpload[2].relayWanted && !cloudUpload[2].lastError),
            cloudRelayConfigured: CONFIG.bridgeKey.length >= 24,
            cloudRelayLastAttempt: cloudUpload[2].lastAttemptAt || null,
            cloudRelayLastSuccess: cloudUpload[2].lastSuccessAt || null,
            cloudRelayError: cloudUpload[2].lastError,
            cloudRelayMode: cloudUpload[2].relayWanted ? 'ACTIVE' : 'IDLE',
            cloudRelayReason: cloudUpload[2].relayReason,
            cloudRelayIntervalMs: cloudUpload[2].relayIntervalMs ?? CONFIG.cloudBroadcastIntervalMs,
          },
        })
      );
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('RVP CCTV Bridge Running');
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[CCTV-BRIDGE] Local port ${CONFIG.localPort} already in use by an active bridge instance. Exiting duplicate process.`);
      process.exit(0);
    } else {
      console.error('[CCTV-BRIDGE] Local server error:', err.message);
    }
  });

  server.listen(CONFIG.localPort, '0.0.0.0', () => {
    console.log(`[CCTV-BRIDGE] Local HTTP snapshot server listening on http://127.0.0.1:${CONFIG.localPort}`);
  });
}

console.log('================================================================');
console.log('  RVP Industries - Kata Cabin CCTV Dual RTSP Stream Bridge      ');
console.log(`  CAM 1: ${CONFIG.cameras[1].ip} -> RTSP configured`);
console.log(`  CAM 2: ${CONFIG.cameras[2].ip} -> RTSP configured`);
console.log(`  Local Endpoint: http://127.0.0.1:${CONFIG.localPort}/api/weighbridge/cctv/snapshot?cam=1`);
console.log(`  Cloud Relay: ${CONFIG.cloudApiUrl}`);
console.log(`  Cloud Relay Key: ${CONFIG.bridgeKey.length >= 24 ? 'configured' : 'MISSING / TOO SHORT'}`);
console.log(`  FFmpeg engine: ${foundFfmpeg || 'NOT FOUND'}`);
console.log(`  Log file: ${LOG_FILE}`);
console.log('================================================================');

if (CONFIG.bridgeKey.length < 24) {
  console.error('[CCTV-BRIDGE] REMOTE SNAPSHOTS ARE DISABLED: configure CCTV_BRIDGE_KEY in scripts/cctv-bridge.config.json or as a Windows environment variable, then restart this bridge.');
}

startLocalServer();
startRtspWorker(1);
startRtspWorker(2, true);
