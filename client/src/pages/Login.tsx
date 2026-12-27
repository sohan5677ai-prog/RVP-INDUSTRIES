import { useState, useEffect } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '@/lib/auth';
import { api, ApiError } from '@/lib/api';
import type { MaintenanceStatus } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Lock, User, Loader2, ArrowRight, Eye, EyeOff, Wrench, Clock, ShieldAlert } from 'lucide-react';
import { AuthError, AuthShell } from '@/components/AuthShell';

/**
 * Where to go after signing in: the page ProtectedRoute bounced us from, if it
 * is one of ours. Only a same-site path is accepted ("/x", never "//host",
 * "/\host" or a full URL), so a crafted link cannot turn login into an open
 * redirect.
 */
function returnTo(state: unknown): string {
  const from = (state as { from?: unknown } | null)?.from;
  if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('//') || from.startsWith('/\\')) return '/';
  if (from.startsWith('/login')) return '/';
  return from;
}

export default function Login() {
  const { login, completeMfa } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Second-factor step. `challenge` is the server's short-lived note that the
  // password was already proven; it is not a session and cannot be used as one.
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [remember, setRemember] = useState(false);

  // Maintenance mode detection on login page
  const [maintenance, setMaintenance] = useState<MaintenanceStatus | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);

  useEffect(() => {
    let alive = true;
    const checkMaint = async () => {
      try {
        const res = await api<MaintenanceStatus>('/system/maintenance/status');
        if (!alive) return;
        setMaintenance(res);
        if (res.isUnderMaintenance && res.endsAt) {
          const diff = Math.floor((new Date(res.endsAt).getTime() - Date.now()) / 1000);
          setSecondsLeft(Math.max(0, diff));
        }
      } catch {
        /* fail open */
      }
    };
    checkMaint();
    const interval = setInterval(checkMaint, maintenance?.isUnderMaintenance ? 6000 : 60_000);
    return () => {
      alive = false;
      clearInterval(interval);
    };
  }, [maintenance?.isUnderMaintenance]);

  useEffect(() => {
    if (!maintenance?.isUnderMaintenance || secondsLeft <= 0) return;
    const timer = setInterval(() => {
      setSecondsLeft((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [maintenance?.isUnderMaintenance, secondsLeft]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      localStorage.removeItem('rvp_kata_cabin_installation_key');
      const result = await login(username, password, remember);
      if (result.mfaRequired) {
        // Password accepted, but the account has two-factor on. Hold the
        // challenge and ask for a code; no session exists yet.
        setChallenge(result.challenge);
        return;
      }
      navigate(returnTo(location.state), { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Invalid credentials. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function onSubmitCode(e: React.FormEvent) {
    e.preventDefault();
    if (!challenge) return;
    setError(null);
    setSubmitting(true);
    try {
      await completeMfa(
        challenge,
        useRecoveryCode ? { recoveryCode: code } : { code },
        remember
      );
      navigate(returnTo(location.state), { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That code was not correct.');
      // A spent or mistyped code leaves the challenge usable for another go,
      // but an expired one does not - the message says which.
      setCode('');
    } finally {
      setSubmitting(false);
    }
  }

  function abandonMfa() {
    setChallenge(null);
    setCode('');
    setUseRecoveryCode(false);
    setError(null);
    setPassword('');
  }

  const mins = Math.floor(secondsLeft / 60);
  const secs = secondsLeft % 60;
  const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

  const staffLoginRequested = new URLSearchParams(window.location.search).get('staff') === '1';
  if (staffLoginRequested) {
    localStorage.removeItem('rvp_kata_cabin_installation_key');
  }
  const isActivatedCabin = Boolean(localStorage.getItem('rvp_kata_cabin_installation_key'));
  if (isActivatedCabin && !staffLoginRequested) {
    return <Navigate to="/kata-cabin" replace />;
  }

  return (
    <AuthShell
      title="Sign in"
      top={maintenance?.isUnderMaintenance && (
          <div className="mb-5 flex items-start gap-3 rounded-2xl border border-amber-500/40 bg-amber-500/12 p-4">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/20 text-amber-700">
              <Wrench className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-amber-700">
                <span className="flex items-center gap-1.5"><ShieldAlert className="size-3.5" /> Maintenance in progress</span>
                <span className="flex items-center gap-1 font-mono"><Clock className="size-3" /> {timeStr} left</span>
              </div>
              <p className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-foreground">
                {maintenance.message || 'System maintenance in progress. Non-developer logins are temporarily paused.'}
              </p>
              <p className="mt-1.5 text-xs text-muted-foreground">Developer accounts can still sign in below.</p>
            </div>
          </div>
        )}
      footer={
        <p className="mt-7 text-center text-xs text-muted-foreground">
          Secure access restricted to authorized personnel only.<br />
          &copy; {new Date().getFullYear()} RVP Industries.
        </p>
      }
    >
          {challenge ? (
            <form onSubmit={onSubmitCode} className="space-y-6">
              <div className="space-y-2 text-center">
                <h2 className="text-xl font-semibold text-foreground">Two-factor authentication</h2>
                <p className="text-sm text-muted-foreground">
                  {useRecoveryCode
                    ? 'Enter one of the recovery codes you saved when you set this up.'
                    : 'Enter the 6-digit code from your authenticator app.'}
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="mfa-code" className="ml-1">
                  {useRecoveryCode ? 'Recovery code' : 'Authentication code'}
                </Label>
                <Input
                  id="mfa-code"
                  // Numeric keypad for the 6-digit case, plain text for a
                  // recovery code, which contains letters.
                  inputMode={useRecoveryCode ? 'text' : 'numeric'}
                  autoComplete={useRecoveryCode ? 'off' : 'one-time-code'}
                  autoFocus
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  required
                  placeholder={useRecoveryCode ? 'ABCDE-FGHJK' : '123456'}
                  className="login-field h-12 text-center tracking-[0.3em] text-lg"
                />
              </div>

              {error && (
                <AuthError>{error}</AuthError>
              )}

              <Button
                type="submit"
                className="h-12 w-full"
                disabled={submitting}
              >
                {submitting ? (
                  <><Loader2 className="h-5 w-5 animate-spin" /> Verifying</>
                ) : (
                  <>Verify <ArrowRight className="h-4 w-4" /></>
                )}
              </Button>

              <div className="flex items-center justify-between text-xs">
                <button
                  type="button"
                  onClick={() => { setUseRecoveryCode(!useRecoveryCode); setCode(''); setError(null); }}
                  className="text-muted-foreground hover:text-foreground underline underline-offset-4"
                >
                  {useRecoveryCode ? 'Use my authenticator app' : 'Use a recovery code'}
                </button>
                <button
                  type="button"
                  onClick={abandonMfa}
                  className="text-muted-foreground hover:text-foreground"
                >
                  Start again
                </button>
              </div>
            </form>
          ) : (
          <form onSubmit={onSubmit} className="space-y-6">
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="username" className="ml-1">Username</Label>
                <div className="relative">
                  <User className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
                  <Input
                    id="username"
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    className="login-field pl-10 h-12"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between ml-1">
                  <Label htmlFor="password">Password</Label>
                </div>
                <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
                  <Input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    autoComplete="current-password"
                    className="login-field pl-10 pr-10 h-12"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                  >
                    {showPassword ? (
                      <EyeOff className="h-5 w-5" />
                    ) : (
                      <Eye className="h-5 w-5" />
                    )}
                  </button>
                </div>
              </div>
            </div>

            {error && (
              <AuthError>{error}</AuthError>
            )}

            <Button 
              type="submit" 
              className="h-12 w-full" 
              disabled={submitting}
            >
              {submitting ? (
                <><Loader2 className="h-5 w-5 animate-spin" /> Authenticating</>
              ) : (
                <>Sign In <ArrowRight className="h-4 w-4" /></>
              )}
            </Button>

            <div className="flex items-center justify-between text-xs">
              <label className="flex items-center gap-2 text-muted-foreground cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                  className="h-4 w-4"
                />
                Remember this device
              </label>
              <Link
                to="/forgot-password"
                className="text-muted-foreground hover:text-foreground underline underline-offset-4"
              >
                Forgot password?
              </Link>
            </div>
          </form>
          )}
    </AuthShell>
  );
}
