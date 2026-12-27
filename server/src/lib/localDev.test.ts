import { describe, expect, it } from 'vitest';
import { isLocalDatabase, planDevStart } from './localDev.js';

const LIVE = 'postgresql://u:p@aws-0.pooler.supabase.com:6543/postgres';
const LOCAL = 'postgresql://u:p@localhost:5432/rvp';
const plan = (entryUrl: string, url: string, argv: string[] = [], extra = {}) =>
  planDevStart({ entryUrl, argv, env: { DATABASE_URL: url, ...extra } });

describe('running the server from source', () => {
  it('never affects the compiled, hosted server', () => {
    expect(plan('file:///app/dist/index.js', LIVE)).toMatchObject({ refusal: null, runJobs: true, host: '0.0.0.0' });
  });
  it('refuses the live database unless asked for', () => {
    expect(plan('file:///x/src/index.ts', LIVE).refusal).toMatch(/LIVE database/);
    expect(plan('file:///x/src/index.ts', LIVE, ['--live-db'])).toMatchObject({ refusal: null, runJobs: false });
  });
  it('runs normally, on this computer only, with a local database', () => {
    expect(plan('file:///x/src/index.ts', LOCAL)).toMatchObject({ refusal: null, runJobs: true, host: '127.0.0.1' });
    expect(plan('file:///x/src/index.ts', LOCAL, [], { DEV_LAN: 'true' }).host).toBe('0.0.0.0');
  });
  it('treats an unreadable address as live', () => expect(isLocalDatabase('not a url')).toBe(false));
});
