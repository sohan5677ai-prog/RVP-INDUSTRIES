import { useEffect, type ReactNode } from 'react';
import { BrandLogo } from '@/components/BrandLogo';
import { cn } from '@/lib/utils';

/**
 * The one look for every screen outside the app itself: sign in, password
 * reset, forced password change, paused session. Same bone canvas, card and
 * controls as the pages behind it.
 */
export function AuthShell({ children, top, footer, className, title }: {
  /** Names the browser tab. */
  title?: string;
  children: ReactNode;
  /** Shown between the logo and the card, e.g. a maintenance notice. */
  top?: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  useEffect(() => {
    if (title) document.title = `${title} · RVP ERP`;
  }, [title]);

  return (
    <main className="premium-bg min-h-screen text-foreground">
      <div className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-4 py-10">
        <BrandLogo tone="auto" className="mx-auto mb-7 h-24 sm:h-28" />
        {top}
        <div className={cn('glass rounded-2xl p-6 sm:p-8', className)}>{children}</div>
        {footer}
      </div>
    </main>
  );
}

export function AuthError({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="rounded-lg border border-destructive/25 bg-destructive/10 p-3 text-center text-sm text-destructive">
      {children}
    </div>
  );
}
