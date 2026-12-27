import { usePageTitle } from '@/lib/usePageTitle';
import { useEffect, useState } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import { CheckCircle2, CircleAlert, Loader2 } from 'lucide-react';
import { API_BASE } from '@/lib/apiBase';

/**
 * Landing page of the owner's WhatsApp "Approve" button: approves on load (POST),
 * shows the result. A link the server does not recognise (the template's fixed
 * sample link, or an expired one) goes to Crew entries instead, behind the login.
 */
interface Result { approved: number; needRate: number; already: number; total: number }

export default function HamaliApprove() {
  usePageTitle('Hamali work approval');
  const { token = '' } = useParams();
  const [state, setState] = useState<{ kind: 'busy' } | { kind: 'review' } | { kind: 'ok'; r: Result } | { kind: 'err'; msg: string }>({ kind: 'busy' });

  useEffect(() => {
    let alive = true;
    fetch(`${API_BASE}/public/hamali-approve/${encodeURIComponent(token)}`, { method: 'POST' })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!alive) return;
        if (res.status === 404) { setState({ kind: 'review' }); return; }
        setState(res.ok ? { kind: 'ok', r: body as Result } : { kind: 'err', msg: body?.error || body?.message || 'Could not approve.' });
      })
      .catch(() => alive && setState({ kind: 'err', msg: 'No connection. Try again.' }));
    return () => { alive = false; };
  }, [token]);

  if (state.kind === 'review') return <Navigate to="/accounts/hamali-ledger?crew=1" replace />;

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
      <div className="w-full max-w-sm rounded-2xl border bg-white p-6 text-center shadow-sm">
        {state.kind === 'busy' && <><Loader2 className="mx-auto h-10 w-10 animate-spin text-slate-400" /><p className="mt-3 text-sm">Approving…</p></>}
        {state.kind === 'err' && <><CircleAlert className="mx-auto h-10 w-10 text-red-500" /><p className="mt-3 text-sm">{state.msg}</p></>}
        {state.kind === 'ok' && (
          <>
            <CheckCircle2 className="mx-auto h-10 w-10 text-green-600" />
            <p className="mt-3 text-lg font-semibold">
              {state.r.approved > 0 ? `${state.r.approved} entr${state.r.approved === 1 ? 'y' : 'ies'} approved` : state.r.already > 0 ? 'Already approved' : 'Nothing to approve'}
            </p>
            <p className="mt-1 text-sm text-slate-600">Booked on the Hamali Report.</p>
            {state.r.needRate > 0 && (
              <p className="mt-3 rounded-lg bg-amber-50 p-2 text-sm text-amber-800">
                {state.r.needRate} need a rate - open Hamali Ledger → Crew entries in the app.
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
