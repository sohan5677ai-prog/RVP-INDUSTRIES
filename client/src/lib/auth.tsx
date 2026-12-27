import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, ApiError, getToken } from './api';
import { clearSession, isTrustedDevice, setSession, tokenUserId, TOKEN_KEY } from './apiBase';
import { clearMediaToken, ensureMediaToken } from './mediaToken';
import { clearSignatureArt, ensureSignatureArt } from './signatureAssets';
import { getDeviceId } from './device';
import { startIdleWatch, markActivity } from './idle';
import type { User } from './types';

/** What the server returns from a successful sign-in or refresh. */
interface SessionResponse {
  token: string;
  refreshToken?: string;
  expiresAt?: string;
  /** True for a "Remember this device" session. */
  trusted?: boolean;
  user: User;
}

/** What it returns instead when the account has two-factor enabled. */
interface MfaChallengeResponse {
  mfaRequired: true;
  challenge: string;
}

type LoginResult = { mfaRequired: false } | { mfaRequired: true; challenge: string };

interface AuthState {
  user: User | null;
  loading: boolean;
  /** Still loading because the server cannot be reached; retrying by itself. */
  reconnecting: boolean;
  /**
   * Resolves with `mfaRequired: true` when a second factor is needed; the
   * caller then collects a code and calls completeMfa with the challenge.
   */
  login: (username: string, password: string, remember?: boolean) => Promise<LoginResult>;
  completeMfa: (
    challenge: string,
    input: { code?: string; recoveryCode?: string },
    remember?: boolean
  ) => Promise<void>;
  logout: () => void;
  /** Re-read /auth/me, e.g. after enrolling in MFA or changing a password. */
  refreshUser: () => Promise<void>;
  /** Replace the stored session after an endpoint hands back a new pair. */
  adoptSession: (res: SessionResponse) => void;
  /**
   * A remembered device that sat idle past the window. The app is unmounted
   * (so every poll and stream stops and the server can sleep) but the session
   * is kept; resume() brings it back without a password.
   */
  paused: boolean;
  resume: () => Promise<void>;
}

/**
 * Did the server actually turn this session down? Anything else (no network, a
 * server still waking up, a 5xx, a rate limit) says nothing about it.
 */
function sessionRefused(err: unknown): boolean {
  if (!getToken()) return true; // authFetch already ended it
  return err instanceof ApiError && [401, 403, 404].includes(err.status);
}

const AuthContext = createContext<AuthState | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [reconnecting, setReconnecting] = useState(false);
  const [paused, setPaused] = useState(false);
  const queryClient = useQueryClient();
  /** Whose data the query cache currently holds. */
  const cacheOwner = useRef<string | null>(null);
  /** Stops the start-up check once someone signs in or out by hand. */
  const stopStartup = useRef<() => void>(() => {});

  // On mount, if we have a token, fetch the current user. api() will quietly
  // refresh the access token first if it has expired, so a browser left closed
  // overnight comes back signed in rather than being bounced to the login page.
  useEffect(() => {
    const token = getToken();
    if (!token) {
      setLoading(false);
      return;
    }
    let stopped = false;
    let timer: number | undefined;
    const finish = () => {
      stopped = true;
      window.clearTimeout(timer);
      setReconnecting(false);
      setLoading(false);
    };
    const attempt = (n: number) => {
      api<{ user: User }>('/auth/me')
        .then((res) => {
          if (stopped) return;
          setUser(res.user);
          finish();
        })
        .catch((err) => {
          if (stopped) return;
          if (sessionRefused(err)) {
            clearSession();
            clearMediaToken();
            clearSignatureArt();
            finish();
            return;
          }
          // Offline, or the server is asleep. Keep the login and keep trying.
          setReconnecting(true);
          timer = window.setTimeout(() => attempt(n + 1), Math.min(2000 * 2 ** n, 15_000));
        });
    };
    stopStartup.current = finish;
    attempt(0);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, []);

  // Everything fetched for one user is dropped before the next one can see it.
  // On sign-out the pages showing it unmount in this same commit.
  useEffect(() => {
    if (user) {
      cacheOwner.current = user.id;
    } else if (cacheOwner.current) {
      cacheOwner.current = null;
      queryClient.clear();
    }
  }, [user, queryClient]);

  const adoptSession = useCallback((res: SessionResponse) => {
    stopStartup.current();
    if (cacheOwner.current && cacheOwner.current !== res.user.id) {
      // Straight from one user to another, without a sign-out in between.
      queryClient.clear();
      clearMediaToken();
    }
    setSession(res.token, res.refreshToken, res.trusted);
    markActivity();
    setPaused(false);
    setUser(res.user);
    if (!res.user.mustChangePassword) void ensureMediaToken();
  }, [queryClient]);

  const login = useCallback(
    async (username: string, password: string, remember?: boolean): Promise<LoginResult> => {
      const res = await api<SessionResponse | MfaChallengeResponse>('/auth/login', {
        method: 'POST',
        body: { username, password, deviceId: getDeviceId(), remember },
      });
      if ('mfaRequired' in res && res.mfaRequired) {
        // No session yet: the password is proven, the second factor is not.
        return { mfaRequired: true, challenge: res.challenge };
      }
      adoptSession(res as SessionResponse);
      return { mfaRequired: false };
    },
    [adoptSession]
  );

  const completeMfa = useCallback(
    async (
      challenge: string,
      input: { code?: string; recoveryCode?: string },
      remember?: boolean
    ) => {
      const res = await api<SessionResponse>('/auth/mfa/verify', {
        method: 'POST',
        body: { challenge, deviceId: getDeviceId(), remember, ...input },
      });
      adoptSession(res);
    },
    [adoptSession]
  );

  const refreshUser = useCallback(async () => {
    const res = await api<{ user: User }>('/auth/me');
    setUser(res.user);
  }, []);

  const logout = useCallback(() => {
    stopStartup.current();
    // Fire-and-forget: releasing the device slot server-side is best effort,
    // an idle session is pruned anyway.
    if (getToken()) {
      api('/auth/logout', { method: 'POST' }).catch(() => {});
    }
    clearSession();
    // The media capability token is only re-mintable while signed in, and it
    // must not outlive the session in localStorage.
    clearMediaToken();
    clearSignatureArt();
    setPaused(false);
    setUser(null);
  }, []);

  // One request on the user's click: api() trades the stored refresh token for
  // a fresh access token if the old one has lapsed, then the app remounts.
  const resume = useCallback(async () => {
    try {
      const res = await api<{ user: User }>('/auth/me');
      markActivity();
      setUser(res.user);
      setPaused(false);
      void ensureMediaToken();
    } catch (err) {
      if (!sessionRefused(err)) {
        toast.error('Could not reach the server. You are still signed in, please try again.');
        return;
      }
      logout();
      toast.info('Your session has ended. Please sign in again.');
    }
  }, [logout]);

  // The server can end a session out from under us (signed out elsewhere, the
  // idle window lapsed, the password changed, the account was disabled). api()
  // broadcasts that as an event once a token refresh has also failed.
  useEffect(() => {
    const onUnauthorized = () => {
      clearMediaToken();
      setPaused(false);
      setUser(null);
    };
    window.addEventListener('auth:unauthorized', onUnauthorized);
    return () => window.removeEventListener('auth:unauthorized', onUnauthorized);
  }, []);

  // Tabs share one stored login. When another tab signs out, follow it; when
  // it signs in as someone else, start over as them rather than showing one
  // person's screen while sending requests as the other. (The browser fires
  // this only for changes made by other tabs.)
  const userId = user?.id;
  useEffect(() => {
    if (!userId) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== TOKEN_KEY) return;
      const token = getToken();
      if (!token) {
        clearMediaToken();
        clearSignatureArt();
        setPaused(false);
        setUser(null);
        return;
      }
      const other = tokenUserId(token);
      if (other && other !== userId) window.location.reload();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [userId]);

  // Ready before anyone prints: documents are built in one go and cannot wait.
  useEffect(() => {
    if (user && !paused) void ensureSignatureArt();
  }, [user, paused]);

  // Idle sign-out, armed only while someone is signed in. A remembered device
  // pauses instead: no password next time, and no traffic while it waits.
  useEffect(() => {
    if (!user || paused) return;
    return startIdleWatch({
      onIdle: () => {
        if (isTrustedDevice()) {
          // Drops the scale stream, which lives outside the protected routes.
          clearMediaToken();
    clearSignatureArt();
          setPaused(true);
          return;
        }
        logout();
        toast.info('Signed out after 20 minutes of inactivity.');
      },
      heartbeat: () => {
        api('/auth/heartbeat', { method: 'POST' }).catch(() => {});
      },
    });
  }, [user, paused, logout]);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        reconnecting,
        login,
        completeMfa,
        logout,
        refreshUser,
        adoptSession,
        paused,
        resume,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
