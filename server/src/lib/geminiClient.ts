import { GoogleGenAI } from '@google/genai';

/**
 * The one place a Gemini client is built.
 *
 * Google rejects calls from the live server's address, so when GEMINI_RELAY_URL
 * and GEMINI_RELAY_SECRET are set, requests go through the gemini-relay edge
 * function (supabase/functions/gemini-relay) pinned to Mumbai. With neither set
 * (local development) the SDK talks to Google directly.
 */
export function createGeminiClient(apiKey: string): GoogleGenAI {
  const url = process.env.GEMINI_RELAY_URL?.trim().replace(/\/+$/, '');
  const secret = process.env.GEMINI_RELAY_SECRET?.trim();
  if (!url || !secret) return new GoogleGenAI({ apiKey });
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      baseUrl: url,
      headers: { 'x-relay-secret': secret, 'x-region': 'ap-south-1' },
    },
  });
}
