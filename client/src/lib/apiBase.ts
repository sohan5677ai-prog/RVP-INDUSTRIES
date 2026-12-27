/**
 * API origin and token storage.
 *
 * Split out of api.ts so that modules api.ts itself depends on can read the
 * base URL and the token without an import cycle. api.ts re-exports all of it,
 * so `import { API_BASE, getToken } from './api'` keeps working everywhere.
 */

export const API_BASE = (
  import.meta.env.VITE_API_URL && import.meta.env.VITE_API_URL !== '/api'
    ? import.meta.env.VITE_API_URL
    : typeof window !== 'undefined' &&
      window.location.hostname !== 'localhost' &&
      window.location.hostname !== '127.0.0.1'
    ? 'https://rvp-server.onrender.com/api'
    : '/api'
).replace(/\/+$/, '');

export const TOKEN_KEY = 'rvp_token';
const REFRESH_KEY = 'rvp_refresh';
const DEVICE_KEY = 'rvp_device_id';
/** Set when the server says this session is a "Remember this device" one. */
const TRUSTED_KEY = 'rvp_trusted_device';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

export function getRefreshToken(): string | null {
  return localStorage.getItem(REFRESH_KEY);
}

/** Store both halves of a freshly issued pair. */
export function setSession(token: string, refreshToken?: string | null, trusted?: boolean) {
  setToken(token);
  if (refreshToken) localStorage.setItem(REFRESH_KEY, refreshToken);
  if (trusted === true) localStorage.setItem(TRUSTED_KEY, '1');
  else if (trusted === false) localStorage.removeItem(TRUSTED_KEY);
}

export function clearSession() {
  clearToken();
  localStorage.removeItem(REFRESH_KEY);
  localStorage.removeItem(TRUSTED_KEY);
}

/**
 * Remembered devices pause after the idle window instead of signing out, and
 * resume without a password (the server exempts them from its idle cutoff).
 */
export function isTrustedDevice(): boolean {
  return localStorage.getItem(TRUSTED_KEY) === '1';
}

/**
 * Authorization header for a hand-rolled fetch, empty when signed out.
 *
 * For calls that go out through api() this is already handled. It exists for
 * the few that cannot — the scale writes in scaleContext, which post at up to
 * several times a second and so bypass api()'s deadline wrapper.
 */
export function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Whose access token this is, or null. Read only, nothing is verified here. */
export function tokenUserId(token: string | null): string | null {
  try {
    const part = token?.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    return (JSON.parse(json) as { userId?: string }).userId ?? null;
  } catch {
    return null;
  }
}

/**
 * How an attempt to renew the access token ended. `unavailable` is not a
 * verdict on the session: the server could not be reached, was still waking up
 * or had a fault, so the user stays signed in and can simply try again.
 */
export type RefreshOutcome = 'refreshed' | 'rejected' | 'unavailable';

/** Waking a sleeping server can take most of a minute. */
const REFRESH_TIMEOUT_MS = 60_000;

let refreshInFlight: Promise<RefreshOutcome> | null = null;

/**
 * Exchange the refresh token for a new pair.
 *
 * Access tokens last fifteen minutes, so this runs roughly every quarter of an
 * hour of use. The server rotates the refresh token on every use, so only one
 * exchange may run at a time: one shared promise within a tab, and a browser
 * lock between tabs. Whoever gets the lock second finds the token already
 * renewed and has nothing left to do.
 *
 * `staleToken` is the access token that was just refused.
 */
export function refreshAccessToken(staleToken: string): Promise<RefreshOutcome> {
  if (refreshInFlight) return refreshInFlight;
  const run = () => exchangeRefreshToken(staleToken);
  // The await flattens the lock's result, which TypeScript types as a nested promise.
  const work = (async (): Promise<RefreshOutcome> =>
    navigator.locks ? await navigator.locks.request('rvp-token-refresh', run) : run())();
  refreshInFlight = work
    .catch((): RefreshOutcome => 'unavailable')
    .finally(() => {
      refreshInFlight = null;
    });
  return refreshInFlight;
}

async function exchangeRefreshToken(staleToken: string): Promise<RefreshOutcome> {
  const current = getToken();
  if (current && current !== staleToken) {
    // Renewed by another tab. If it now belongs to somebody else, never repeat
    // this user's request in their name; AuthProvider reloads the tab.
    return tokenUserId(current) === tokenUserId(staleToken) ? 'refreshed' : 'unavailable';
  }
  const refreshToken = getRefreshToken();
  const deviceId = localStorage.getItem(DEVICE_KEY);
  if (!current || !refreshToken || !deviceId) return 'rejected';

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REFRESH_TIMEOUT_MS);
  try {
    // A bare fetch: a 401 here must not recurse back into the refresh path.
    const res = await fetch(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken, deviceId }),
      cache: 'no-store',
      signal: abort.signal,
    });
    if (res.status === 400 || res.status === 401) return 'rejected';
    if (!res.ok) return 'unavailable';
    const data = (await res.json()) as {
      token?: string;
      refreshToken?: string;
      trusted?: boolean;
    };
    if (!data.token) return 'unavailable';
    // Signed out, or signed in afresh, while we waited: that wins.
    if (getRefreshToken() !== refreshToken) return getToken() ? 'unavailable' : 'rejected';
    setSession(data.token, data.refreshToken, data.trusted);
    return 'refreshed';
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
}

/** The server refused this token for good. Ignored if it is no longer ours. */
function endSession(usedToken: string) {
  const current = getToken();
  if (current && current !== usedToken) return;
  clearSession();
  window.dispatchEvent(new Event('auth:unauthorized'));
}

/** Endpoints whose 401 is an answer about the credentials just typed. */
const NO_REFRESH_PATHS = [
  '/auth/refresh',
  '/auth/login',
  '/auth/mfa/verify',
  '/auth/kiosk',
  '/auth/forgot-password',
  '/auth/reset-password',
];

/**
 * fetch() against the API with the bearer token attached.
 *
 * A 401 usually means nothing worse than an expired access token, so it renews
 * the token and repeats the request once. The user is signed out only when the
 * server says the session is over, never because it could not be reached.
 * Every authenticated request should go through here, PDFs and images too.
 */
export async function authFetch(
  path: string,
  init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {}
): Promise<Response> {
  const send = (token: string | null) =>
    fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { ...init.headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });

  const token = getToken();
  const res = await send(token);
  if (res.status !== 401 || !token || NO_REFRESH_PATHS.includes(path)) return res;

  const outcome = await refreshAccessToken(token);
  if (outcome === 'unavailable') {
    throw new Error('Could not reach the server. Check the internet connection and try again.');
  }
  if (outcome === 'rejected') {
    endSession(token);
    return res;
  }
  const renewed = getToken();
  if (!renewed) return res;
  const retry = await send(renewed);
  if (retry.status === 401) endSession(renewed);
  return retry;
}

/**
 * Origin of the API server ("https://host" with no /api), absolute so it works
 * inside print iframes and on other devices. Derived from API_BASE so a staging
 * build never quietly reads photos from production.
 */
export const SERVER_ORIGIN: string = /^https?:\/\//.test(API_BASE)
  ? API_BASE.replace(/\/api$/, '')
  : typeof window !== 'undefined'
    ? window.location.origin
    : '';
