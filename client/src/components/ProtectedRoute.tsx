import { useState } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '@/lib/auth';
import { AuthShell } from '@/components/AuthShell';
import { LoadingScreen } from '@/components/LoadingScreen';
import { Button } from '@/components/ui/button';

export default function ProtectedRoute() {
  const { user, loading, reconnecting, paused, logout } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <LoadingScreen>
        {reconnecting && (
          <div className="space-y-2">
            <p className="font-medium text-foreground">Can't reach the server. Trying again…</p>
            <p className="text-sm">You are still signed in. This page will open by itself once the connection is back.</p>
            <Button variant="link" onClick={logout}>Sign out</Button>
          </div>
        )}
      </LoadingScreen>
    );
  }
  if (!user) {
    if (localStorage.getItem('rvp_kata_cabin_installation_key')) {
      return <Navigate to="/kata-cabin" replace />;
    }
    // Remember where they were going (e.g. a WhatsApp "Review" link to
    // /quality-inspections?open=...) so login lands them there, not on Home.
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }
  // Rendering this instead of the app unmounts every page, poll and heartbeat,
  // so a remembered device left idle sends the server nothing at all.
  if (paused) return <PausedScreen />;
  return <Outlet />;
}

function PausedScreen() {
  const { user, resume, logout } = useAuth();
  const [busy, setBusy] = useState(false);

  const onContinue = async () => {
    setBusy(true);
    try {
      await resume();
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell title="Paused" className="text-center">
      <p className="text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">Paused</p>
      <h1 className="mt-2 text-xl font-semibold">Welcome back{user?.name ? `, ${user.name}` : ''}</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        This remembered device was idle for 20 minutes. Continue where you left off, no password needed.
      </p>
      <Button onClick={onContinue} disabled={busy} autoFocus className="mt-6 h-12 w-full">
        {busy ? 'Reconnecting… this may take a moment' : 'Continue'}
      </Button>
      <Button variant="link" onClick={logout} className="mt-2 text-muted-foreground hover:text-foreground">
        Sign out
      </Button>
    </AuthShell>
  );
}
