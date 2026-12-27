import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldCheck, Loader2 } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';
import type { CompanyProfile } from '@/lib/types';

/**
 * Top-bar WhatsApp "Self mode" switch. When ON, every WhatsApp message that
 * would go to an external recipient (parties, brokers, drivers, hamali teams,
 * transporters) is redirected to the owner number instead - owner/internal
 * alerts still reach their real recipients. Distinct from the Settings test
 * mode, which collapses EVERY message to the one test number.
 *
 * Visible only to privileged roles (the same ones that may edit Settings); the
 * server enforces it on the endpoint either way.
 */
export default function SelfModeToggle() {
  const { user } = useAuth();
  const qc = useQueryClient();

  const { data: company } = useQuery({
    queryKey: ['company'],
    queryFn: () => api<CompanyProfile>('/settings/company'),
    staleTime: 60_000,
  });

  const mutation = useMutation({
    mutationFn: (enabled: boolean) =>
      api<CompanyProfile>('/settings/whatsapp-self-mode', {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      }),
    // Optimistic flip so the pill reacts instantly.
    onMutate: async (enabled) => {
      await qc.cancelQueries({ queryKey: ['company'] });
      const prev = qc.getQueryData<CompanyProfile>(['company']);
      if (prev) qc.setQueryData<CompanyProfile>(['company'], { ...prev, whatsappSelfMode: enabled });
      return { prev };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(['company'], ctx.prev);
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['company'] });
    },
  });

  const role = user?.role ?? '';
  if (!['ADMIN', 'OWNER', 'DEVELOPER'].includes(role)) return null;

  const on = company?.whatsappSelfMode ?? false;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={mutation.isPending}
      onClick={() => mutation.mutate(!on)}
      title={
        on
          ? 'Self mode is ON - WhatsApp to parties, drivers, hamali & transporters is redirected to the owner number. Owner alerts still go out. Click to turn OFF.'
          : 'Self mode is OFF - WhatsApp goes to real parties. Click to turn ON (only the owner receives messages).'
      }
      className={cn(
        'flex items-center gap-1.5 sm:gap-2 h-9 px-2 sm:px-3 rounded-lg border text-xs font-semibold transition-all shadow-sm',
        on
          ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/25'
          : 'bg-card/60 border-border text-muted-foreground hover:bg-accent hover:text-foreground'
      )}
    >
      {mutation.isPending ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        <ShieldCheck className={cn('h-4 w-4', on ? 'text-indigo-600 dark:text-indigo-400' : 'text-muted-foreground')} />
      )}
      <span className="hidden lg:inline">Self mode</span>
      <span
        className={cn(
          'inline-flex items-center justify-center text-xs font-bold px-1.5 py-0.5 rounded',
          on ? 'bg-indigo-500/25 text-indigo-700 dark:text-indigo-200' : 'bg-muted text-muted-foreground'
        )}
      >
        {on ? 'ON' : 'OFF'}
      </span>
    </button>
  );
}
