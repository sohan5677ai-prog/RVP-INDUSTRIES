import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { AuthError, AuthShell } from '@/components/AuthShell';
import { PasswordFields, passwordFormReady } from '@/components/PasswordFields';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

/**
 * Set a new password from a reset link.
 *
 * The token arrives in the query string, which is why the server makes it
 * single-use and 15-minute-lived. Nothing is stored client-side and no session
 * is created here: a successful reset revokes every session for the account,
 * including any an intruder might hold, so the user signs in afresh.
 */
export default function ResetPassword() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const token = params.get('token') ?? '';

  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api<{ ok: boolean }>('/auth/reset-password', {
        method: 'POST',
        body: { token, newPassword: password },
      });
      toast.success('Password changed. Please sign in.');
      navigate('/login', { replace: true });
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : 'Could not reset the password. Try again.'
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (!token) {
    return (
      <AuthShell title="Reset password" className="space-y-4 text-center">
          <h1 className="text-xl font-semibold text-foreground">That link is incomplete</h1>
          <p className="text-sm text-muted-foreground">
            Open the link from your email again, or ask for a new one.
          </p>
          <Link to="/forgot-password" className="text-sm text-muted-foreground hover:text-foreground underline underline-offset-4">
            Request a new link
          </Link>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Reset password">
        <form onSubmit={onSubmit} className="space-y-6">
          <div className="space-y-2">
            <h1 className="text-xl font-semibold text-foreground">Choose a new password</h1>
            <p className="text-sm text-muted-foreground">
              This will sign you out everywhere else, which is what you want if someone else has
              had access.
            </p>
          </div>

          <PasswordFields
            password={password}
            confirm={confirm}
            onPasswordChange={setPassword}
            onConfirmChange={setConfirm}
            idPrefix="reset"
          />

          {error && (
            <AuthError>{error}</AuthError>
          )}

          <Button
            type="submit"
            disabled={submitting || !passwordFormReady(password, confirm)}
            className="h-12 w-full"
          >
            {submitting ? (
              <><Loader2 className="h-5 w-5 animate-spin" /> Saving</>
            ) : (
              'Set new password'
            )}
          </Button>

          <Link
            to="/login"
            className="flex items-center justify-center gap-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to sign in
          </Link>
        </form>
    </AuthShell>
  );
}
