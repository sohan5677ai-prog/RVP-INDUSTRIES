import { logger } from './logger.js';

/**
 * Guards for running the server from source on someone's PC.
 *
 * This PC's .env points at the live database, so an ordinary `npm run dev` used
 * to run test code, and every scheduled WhatsApp job, against the real books.
 *
 * "From source" means tsx is executing a .ts file. The hosted server runs the
 * compiled dist/index.js and never enters any of this, whatever its settings.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'db', 'host.docker.internal']);

export function isLocalDatabase(url: string | undefined): boolean {
  if (!url) return true;
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface DevPlan {
  fromSource: boolean;
  liveDatabase: boolean;
  /** Set when the server must not start. */
  refusal: string | null;
  runJobs: boolean;
  host: string;
}

export function planDevStart(input: {
  entryUrl: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
}): DevPlan {
  const { entryUrl, argv, env } = input;
  const fromSource = /\.ts(\?|$)/.test(entryUrl);
  if (!fromSource) {
    return { fromSource, liveDatabase: false, refusal: null, runJobs: true, host: '0.0.0.0' };
  }
  const liveDatabase = !isLocalDatabase(env.DATABASE_URL);
  const allowed = argv.includes('--live-db') || env.ALLOW_LIVE_DATABASE === 'true';
  return {
    fromSource,
    liveDatabase,
    refusal:
      liveDatabase && !allowed
        ? 'This would run the development server against the LIVE database. ' +
          'Use a local database, or run "npm run dev:live" if you really mean the live one.'
        : null,
    // The hosted server already runs these; a second copy double-sends WhatsApp.
    runJobs: !liveDatabase,
    host: env.DEV_LAN === 'true' ? '0.0.0.0' : '127.0.0.1',
  };
}

export function assertSafeDevStart(plan: DevPlan): void {
  if (plan.refusal) {
    logger.error(plan.refusal);
    process.exit(1);
  }
  if (plan.liveDatabase) {
    logger.warn('[dev] Connected to the LIVE database. Every change is real. Scheduled jobs are off.');
  }
}
