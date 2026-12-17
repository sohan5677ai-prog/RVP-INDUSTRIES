import { beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import helmet from 'helmet';
import request from 'supertest';
import fileRoutes from './file.routes.js';
import { mintQualityMediaUrl } from '../lib/fileAccessToken.js';

/**
 * A stored file is painted by an `<img>` on the client origin, which is a
 * different origin from this API. helmet()'s default
 * `Cross-Origin-Resource-Policy: same-origin` makes the browser discard the
 * bytes after a successful fetch - silently, with nothing to see in the
 * network tab - so this route has to override it. Regression test for the
 * blank CCTV photos on the kata slip.
 */
describe('/files cross-origin resource policy', () => {
  const app = express();
  app.use(helmet());
  app.use('/api/files', fileRoutes);

  it('lets another origin embed the file', async () => {
    // A bad token: the header must be set before the request is judged, so a
    // rejection carries it too, and no Supabase call is needed to assert it.
    const res = await request(app).get(`/api/files/${'a'.repeat(32)}.jpg?exp=1&sig=${'b'.repeat(64)}`);
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });
});

/** Public route, so the token is the only lock on it: every bad one must fail. */
describe('/files/qm token', () => {
  const PATH = 'cmabcdef1234567890/photo_1.jpg';
  const app = express();
  app.use('/api/files', fileRoutes);
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? err.statusCode ?? 500).end();
  });
  const status = async (url: string) => (await request(app).get(url)).status;
  const link = (path: string, ttl?: number) => {
    const u = new URL(mintQualityMediaUrl(path, ttl)!.url);
    return { path: `/api/files/qm/${path}`, query: u.search };
  };

  beforeAll(() => { vi.stubEnv('JWT_SECRET', 'test-secret-for-file-links'); });

  it('refuses a missing, tampered, expired or borrowed token', async () => {
    const good = link(PATH);
    expect(await status(good.path)).toBe(403);
    expect(await status(good.path + good.query.replace(/exp=(\d+)/, (_m, e) => `exp=${Number(e) + 999}`))).toBe(403);
    const old = link(PATH, -60);
    expect(await status(old.path + old.query)).toBe(403);
    expect(await status(`/api/files/qm/cmabcdef1234567890/photo_2.jpg${good.query}`)).toBe(403);
  });

  it('refuses a path outside the expected shape', async () => {
    const { query } = link(PATH);
    expect(await status(`/api/files/qm/..%2F..%2Fsecret/photo_1.jpg${query}`)).toBe(404);
  });
});
