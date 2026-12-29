import { useState, useEffect } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '@/lib/auth';
import { api, ApiError } from '@/lib/api';
import type { MaintenanceStatus } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Lock, Mail, Loader2, ArrowRight, Eye, EyeOff, Wrench, Clock, ShieldAlert } from 'lucide-react';
import { BrandLogo } from '@/components/BrandLogo';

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

  useEffect(() => {
    document.title = 'Sign in · RVP ERP';
  }, []);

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
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-login-zinc-950">
      {/* Premium Background Gradients */}
      <div className="absolute -top-[20%] -left-[10%] w-[50%] h-[50%] rounded-full bg-login-violet-600/30 blur-[120px]" />
      <div className="absolute -bottom-[20%] -right-[10%] w-[50%] h-[50%] rounded-full bg-login-amber-600/20 blur-[120px]" />
      <div className="absolute top-[20%] right-[10%] w-[30%] h-[30%] rounded-full bg-login-emerald-600/20 blur-[100px]" />

      <div className="relative z-10 w-full max-w-md p-6 sm:p-10">
        {/* Brand Header */}
        <div className="flex flex-col items-center text-center mb-8">
          <BrandLogo
            tone="dark"
            className="h-28 sm:h-32 mb-5 drop-shadow-[0_8px_24px_rgba(0,0,0,0.6)]"
          />
          <p className="text-login-zinc-400 text-xs sm:text-sm tracking-[0.22em] uppercase">Enterprise Resource Planning</p>
        </div>

        {/* Maintenance Banner on Login */}
        {maintenance?.isUnderMaintenance && (
          <div className="mb-6 rounded-2xl bg-gradient-to-r from-login-amber-500/20 via-login-orange-500/20 to-login-amber-600/20 border border-login-amber-500/40 p-4 shadow-xl backdrop-blur-xl animate-in fade-in slide-in-from-top-2">
            <div className="flex items-start gap-3">
              <div className="h-9 w-9 rounded-xl bg-login-amber-500/20 border border-login-amber-400/30 flex items-center justify-center shrink-0 text-login-amber-400 mt-0.5">
                <Wrench className="h-4 w-4" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-xs font-bold uppercase tracking-wider text-login-amber-300 flex items-center gap-1.5">
                    <ShieldAlert className="h-3.5 w-3.5" />
                    Maintenance Active
                  </span>
                  <span className="font-mono text-xs font-bold bg-login-amber-400/20 text-login-amber-300 border border-login-amber-400/30 px-2 py-0.5 rounded-md">
                    <Clock className="inline h-3 w-3 mr-1 -mt-0.5" />
                    {timeStr} Left
                  </span>
                </div>
                <p className="text-xs text-login-zinc-300 mt-1.5 leading-relaxed line-clamp-3">
                  {maintenance.message || 'System maintenance in progress. Non-developer logins are temporarily paused.'}
                </p>
                <div className="mt-2 text-[10.5px] text-login-amber-200/70">
                  Developer accounts can still sign in below.
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Glass Card */}
        <div className="backdrop-blur-xl bg-login-zinc-900/50 border border-white/10 rounded-[1.5rem] p-8 shadow-2xl">
          {challenge ? (
            <form onSubmit={onSubmitCode} className="space-y-6">
              <div className="space-y-2 text-center">
                <h2 className="text-lg font-semibold text-white">Two-factor authentication</h2>
                <p className="text-sm text-login-zinc-400">
                  {useRecoveryCode
                    ? 'Enter one of the recovery codes you saved when you set this up.'
                    : 'Enter the 6-digit code from your authenticator app.'}
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="mfa-code" className="text-login-zinc-300 ml-1">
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
                  className="login-field-dark h-12 !bg-login-zinc-950/70 border-white/10 !text-white placeholder:text-login-zinc-500 focus-visible:ring-login-amber-500/50 rounded-xl text-center tracking-[0.3em] text-lg"
                />
              </div>

              {error && (
                <div role="alert" className="p-3 text-sm text-login-rose-400 bg-login-rose-500/10 border border-login-rose-500/20 rounded-lg text-center animate-in fade-in slide-in-from-top-1">
                  {error}
                </div>
              )}

              <Button
                type="submit"
                className="w-full h-12 bg-white text-login-zinc-950 hover:bg-login-zinc-200 rounded-xl font-semibold tracking-wide flex items-center justify-center gap-2 transition-all hover:gap-3"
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
                  className="text-login-zinc-400 hover:text-login-zinc-200 underline underline-offset-4"
                >
                  {useRecoveryCode ? 'Use my authenticator app' : 'Use a recovery code'}
                </button>
                <button
                  type="button"
                  onClick={abandonMfa}
                  className="text-login-zinc-500 hover:text-login-zinc-300"
                >
                  Start again
                </button>
              </div>
            </form>
          ) : (
          <form onSubmit={onSubmit} className="space-y-6">
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="username" className="text-login-zinc-300 ml-1">Username</Label>
                <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-login-zinc-500" />
                  <Input
                    id="username"
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="admin"
                    className="login-field-dark pl-10 h-12 !bg-login-zinc-950/70 border-white/10 !text-white placeholder:text-login-zinc-500 focus-visible:ring-login-amber-500/50 rounded-xl"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between ml-1">
                  <Label htmlFor="password" className="text-login-zinc-300">Password</Label>
                </div>
                <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-login-zinc-500" />
                  <Input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    autoComplete="current-password"
                    placeholder="••••••••"
                    className="login-field-dark pl-10 pr-10 h-12 !bg-login-zinc-950/70 border-white/10 !text-white placeholder:text-login-zinc-500 focus-visible:ring-login-amber-500/50 rounded-xl"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-login-zinc-500 hover:text-login-zinc-300"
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
              <div role="alert" className="p-3 text-sm text-login-rose-400 bg-login-rose-500/10 border border-login-rose-500/20 rounded-lg text-center animate-in fade-in slide-in-from-top-1">
                {error}
              </div>
            )}

            <Button 
              type="submit" 
              className="w-full h-12 bg-white text-login-zinc-950 hover:bg-login-zinc-200 rounded-xl font-semibold tracking-wide flex items-center justify-center gap-2 transition-all hover:gap-3" 
              disabled={submitting}
            >
              {submitting ? (
                <><Loader2 className="h-5 w-5 animate-spin" /> Authenticating</>
              ) : (
                <>Sign In <ArrowRight className="h-4 w-4" /></>
              )}
            </Button>

            <div className="flex items-center justify-between text-xs">
              <label className="flex items-center gap-2 text-login-zinc-400 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-white/20 bg-login-zinc-950/70 accent-login-amber-500"
                />
                Remember this device
              </label>
              <Link
                to="/forgot-password"
                className="text-login-zinc-400 hover:text-login-zinc-200 underline underline-offset-4"
              >
                Forgot password?
              </Link>
            </div>
          </form>
          )}
        </div>

        {/* Footer */}
        <p className="text-center text-xs text-login-zinc-500 mt-8">
          Secure access restricted to authorized personnel only.<br />
          &copy; {new Date().getFullYear()} RVP Industries.
        </p>
      </div>
    </div>
  );
}
