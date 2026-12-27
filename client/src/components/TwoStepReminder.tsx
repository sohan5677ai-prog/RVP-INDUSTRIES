import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Smartphone, X } from 'lucide-react';
import { useAuth } from '@/lib/auth';

const SNOOZE_KEY = 'rvp_two_step_snooze';
const SNOOZE_MS = 14 * 24 * 60 * 60 * 1000;

/** Quiet nudge for owners who have not set up two-step login. Never blocks work. */
export default function TwoStepReminder() {
  const { user } = useAuth();
  const [hidden, setHidden] = useState(() => Number(localStorage.getItem(SNOOZE_KEY)) > Date.now());

  if (hidden || !user?.mfaEnrolmentRequired) return null;

  function snooze() {
    localStorage.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS));
    setHidden(true);
  }

  return (
    <div className="mb-4 flex items-center gap-3 rounded-lg border bg-card px-4 py-2.5 text-sm print:hidden">
      <Smartphone className="h-4 w-4 shrink-0 text-muted-foreground" />
      <p className="flex-1 text-muted-foreground">
        Protect your account with a code from your phone at sign-in.{' '}
        <Link to="/settings?tab=security" className="font-medium text-foreground underline underline-offset-4">
          Set up two-step login
        </Link>
      </p>
      <button
        type="button"
        onClick={snooze}
        aria-label="Remind me in two weeks"
        title="Remind me in two weeks"
        className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
