import type { ReactNode } from 'react';
import { BrandMark } from '@/components/BrandLogo';

/** Full-page wait, on the app's own background so it never flashes dark first. */
export function LoadingScreen({ children }: { children?: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-5 bg-background px-6 text-center text-muted-foreground">
      <BrandMark className="h-12 w-12 animate-pulse" />
      {children || (
        <>
          <span role="status" className="sr-only">Loading</span>
          <div className="h-[3px] w-28 overflow-hidden rounded-full bg-muted">
            <div className="h-full w-1/3 rounded-full bg-primary animate-[sweep_1.4s_ease-in-out_infinite]" />
          </div>
        </>
      )}
    </div>
  );
}
