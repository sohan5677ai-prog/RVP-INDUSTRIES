// Gemini relay (Supabase Edge Function).
//
// Google refuses Gemini calls from the API server's outbound address ("User
// location is not supported"). The server sends them here instead, pinned to
// Mumbai with the x-region header, and this passes them on unchanged.
//
// Deploy with "Verify JWT" OFF: access is controlled by GEMINI_RELAY_SECRET
// (set it as a secret on this function and as an env var on the server). The
// Gemini API key is not stored here - it arrives with each request.
// Nothing about the request or response is logged.

const UPSTREAM = 'https://generativelanguage.googleapis.com';
const ALLOWED_PATH = /\/(v1(?:beta)?\/models\/[A-Za-z0-9._-]+:generateContent)$/;

function reply(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { code: status, message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export async function relay(req: Request, secret: string | undefined): Promise<Response> {
  // Fail closed: with no secret configured this would be open to anyone.
  if (!secret || secret.length < 32) return reply(503, 'Relay is not configured.');
  if (req.headers.get('x-relay-secret') !== secret) return reply(401, 'Unauthorized.');

  const path = ALLOWED_PATH.exec(new URL(req.url).pathname)?.[1];
  if (req.method !== 'POST' || !path) return reply(404, 'Not found.');

  const apiKey = req.headers.get('x-goog-api-key');
  if (!apiKey) return reply(400, 'Missing API key.');

  // Only these two headers go upstream, so nothing about the caller (its IP in
  // particular) is forwarded to Google.
  const res = await fetch(`${UPSTREAM}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: await req.arrayBuffer(),
  });
  return new Response(res.body, {
    status: res.status,
    headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
  });
}

// Absent outside the edge runtime, which lets the server's tests import relay().
// deno-lint-ignore no-explicit-any
const deno = (globalThis as any).Deno;
if (deno) deno.serve((req: Request) => relay(req, deno.env.get('GEMINI_RELAY_SECRET')));
