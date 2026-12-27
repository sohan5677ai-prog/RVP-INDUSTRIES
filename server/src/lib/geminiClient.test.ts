import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGeminiClient } from './geminiClient.js';

// A non-literal path: the function lives outside rootDir, so a plain import
// would fail the server's tsc build.
const RELAY_MODULE = new URL('../../../supabase/functions/gemini-relay/index.ts', import.meta.url).href;
const { relay } = (await import(/* @vite-ignore */ RELAY_MODULE)) as {
  relay: (req: Request, secret: string | undefined) => Promise<Response>;
};

const SECRET = 's'.repeat(40);
const BASE = 'https://example.supabase.co/functions/v1/gemini-relay';
const PATH = '/v1beta/models/gemini-2.5-flash:generateContent';

const googleOk = () =>
  new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] } }] }), {
    headers: { 'content-type': 'application/json' },
  });

function call(over: { secret?: string | null; path?: string; method?: string } = {}) {
  const headers: Record<string, string> = { 'x-goog-api-key': 'k' };
  if (over.secret !== null) headers['x-relay-secret'] = over.secret ?? SECRET;
  return new Request(`${BASE}${over.path ?? PATH}`, {
    method: over.method ?? 'POST',
    headers,
    body: over.method === 'GET' ? undefined : '{}',
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('gemini relay', () => {
  it('carries an SDK call through the relay to Google', async () => {
    vi.stubEnv('GEMINI_RELAY_URL', `${BASE}/`);
    vi.stubEnv('GEMINI_RELAY_SECRET', SECRET);
    const seen: Request[] = [];
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push(req);
      return req.url.startsWith(BASE) ? relay(req, SECRET) : googleOk();
    });

    const res = await createGeminiClient('test-key').models.generateContent({
      model: 'gemini-2.5-flash',
      contents: 'hi',
    });

    expect(res.text).toBe('OK');
    expect(seen.map((r) => r.url)).toEqual([
      `${BASE}${PATH}`,
      `https://generativelanguage.googleapis.com${PATH}`,
    ]);
    expect(seen[0].headers.get('x-region')).toBe('ap-south-1');
    expect(seen[1].headers.get('x-goog-api-key')).toBe('test-key');
    expect(seen[1].headers.get('x-relay-secret')).toBeNull();
  });

  it('refuses callers without the secret, and other paths or methods', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    expect((await relay(call({ secret: null }), SECRET)).status).toBe(401);
    expect((await relay(call({ secret: 'wrong' }), SECRET)).status).toBe(401);
    expect((await relay(call({ path: '/v1beta/files' }), SECRET)).status).toBe(404);
    expect((await relay(call({ method: 'GET' }), SECRET)).status).toBe(404);
    expect((await relay(call(), undefined)).status).toBe(503);
    expect((await relay(call({ secret: 'short' }), 'short')).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });
});
