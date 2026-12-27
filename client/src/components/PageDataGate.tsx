import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQueryClient, type Query } from '@tanstack/react-query';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';

/**
 * Stops a failed load from passing as "₹0" or "nothing found".
 *
 * Pages read `data ?? []`, so when the server fails they total an empty list
 * and show zero as though it were the answer. Rather than trust every page to
 * remember an error state, this watches all queries the page is using:
 *
 *  - failed while the page was opening: the page is covered by an error panel.
 *  - failed later (another tab or filter, a dialog's lookup): a banner, because
 *    covering the page could hide a form someone is half way through.
 *
 * The page stays mounted either way, so nothing typed is lost.
 */

/** The cabin must be able to keep weighing even if a side panel fails. */
const NEVER_COVER = ['/reports/weighbridge'];

const statusOf = (q: Query) => (q.state.error instanceof ApiError ? q.state.error.status : 0);
/** The server or connection failed, as opposed to refusing this one request. */
const isOutage = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

interface Failure {
  cover: boolean;
  denied: boolean;
}

export default function PageDataGate({ children }: { children: ReactNode }) {
  const shell = useQueryClient();
  const { pathname } = useLocation();
  const [failure, setFailure] = useState<Failure | null>(null);
  const [showAnyway, setShowAnyway] = useState(false);

  // Same cache as the rest of the app; it only tags what the page itself asks
  // for, so a failing reminder in the menu bar never covers a page.
  const pageClient = useMemo(() => {
    const defaults = shell.getDefaultOptions();
    return new QueryClient({
      queryCache: shell.getQueryCache(),
      mutationCache: shell.getMutationCache(),
      defaultOptions: { ...defaults, queries: { ...defaults.queries, meta: { page: true } } },
    });
  }, [shell]);

  // Queries first used after the person started working on this page.
  const late = useRef(new Set<string>());
  const touched = useRef(false);
  const shownPath = useRef(pathname);
  if (shownPath.current !== pathname) {
    // During render on purpose: the new page's queries attach before effects run.
    shownPath.current = pathname;
    touched.current = false;
    late.current.clear();
  }
  useEffect(() => setShowAnyway(false), [pathname]);

  const failedQueries = useCallback(
    () =>
      shell.getQueryCache().getAll().filter(
        (q) =>
          q.state.status === 'error' &&
          q.state.data === undefined &&
          // 404 is an answer ("there is none yet"), not a failure to load.
          statusOf(q) !== 404 &&
          q.observers.some((o) => o.options.meta?.page && o.options.enabled !== false)
      ),
    [shell]
  );

  useEffect(() => {
    const check = () => {
      const failed = failedQueries();
      const next: Failure | null = failed.length
        ? {
            cover:
              !NEVER_COVER.some((p) => pathname.startsWith(p)) &&
              failed.some((q) => isOutage(statusOf(q)) && !late.current.has(q.queryHash)),
            denied: failed.every((q) => statusOf(q) === 403),
          }
        : null;
      setFailure((prev) =>
        prev?.cover === next?.cover && prev?.denied === next?.denied && !prev === !next ? prev : next
      );
    };
    check();
    return shell.getQueryCache().subscribe((event) => {
      if (event.type === 'observerAdded' && touched.current) late.current.add(event.query.queryHash);
      check();
    });
  }, [shell, pathname, failedQueries]);

  const markTouched = () => {
    touched.current = true;
  };
  const retry = () => {
    for (const q of failedQueries()) void shell.refetchQueries({ queryKey: q.queryKey, exact: true });
  };

  const covered = !!failure?.cover && !showAnyway;
  return (
    <QueryClientProvider client={pageClient}>
      {covered && (
        <div role="alert" className="mx-auto mt-16 max-w-md rounded-2xl border border-border bg-card p-8 text-center shadow-lg">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10 text-destructive">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <h2 className="text-lg font-bold">This page couldn’t load</h2>
          <p className="mt-2 text-sm text-foreground/80">
            The server or your internet connection didn’t respond. Your records are safe. Figures are hidden because
            they would wrongly show as zero.
          </p>
          <div className="mt-6 flex justify-center gap-3">
            <Button variant="outline" onClick={() => setShowAnyway(true)}>Show page anyway</Button>
            <Button onClick={retry}>
              <RefreshCw className="mr-1.5 h-4 w-4" /> Try again
            </Button>
          </div>
        </div>
      )}
      {failure && !covered && (
        <div role="alert" className="mb-6 flex flex-wrap items-center gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
          <AlertTriangle className="h-5 w-5 shrink-0 text-destructive" />
          <p className="min-w-0 flex-1">
            {failure.denied
              ? 'Your login doesn’t have access to some information on this page, so zeros or empty lists here may not be real.'
              : 'Some information on this page couldn’t load. Zeros or empty lists here may not be real.'}
          </p>
          {!failure.denied && (
            <Button size="sm" variant="outline" onClick={retry}>
              <RefreshCw className="mr-1.5 h-4 w-4" /> Try again
            </Button>
          )}
        </div>
      )}
      <div hidden={covered} onPointerDownCapture={markTouched} onKeyDownCapture={markTouched}>
        {children}
      </div>
    </QueryClientProvider>
  );
}
