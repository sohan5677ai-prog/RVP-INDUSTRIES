import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { downloadWhatsAppMedia, MEDIA_RETRY_DELAYS_MS } = await import('./whatsapp.service.js');

/**
 * 30 Nov 2026: a transporter's burst of kata slips was forwarded as plain
 * photos 1-2 s after arriving - the webhook beat the CDN to the file, the one
 * download attempt failed, and nothing tried again. The same URLs downloaded
 * fine minutes later.
 */
const URL = 'https://files.fast2sms.com/chat_uploads/2012326/1432166215339042.jpg';
const saved = [...MEDIA_RETRY_DELAYS_MS];

function reply(status: number, type: string, body = 'x') {
  return new Response(body, { status, headers: { 'content-type': type } });
}

beforeEach(() => {
  MEDIA_RETRY_DELAYS_MS.splice(0, MEDIA_RETRY_DELAYS_MS.length, 0, 0, 0);
  delete process.env.FAST2SMS_API_KEY;
});
afterEach(() => {
  MEDIA_RETRY_DELAYS_MS.splice(0, MEDIA_RETRY_DELAYS_MS.length, ...saved);
  vi.unstubAllGlobals();
});

describe('downloadWhatsAppMedia', () => {
  it('retries until the CDN has the photo', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(reply(404, 'text/plain'))
      .mockResolvedValueOnce(reply(200, 'text/html', '<html>processing</html>'))
      .mockResolvedValueOnce(reply(200, 'image/jpeg', 'jpegbytes'));
    vi.stubGlobal('fetch', fetchMock);

    const got = await downloadWhatsAppMedia(URL);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(got?.mimeType).toBe('image/jpeg');
    expect(got?.buffer.toString()).toBe('jpegbytes');
  });

  it('never hands an HTML page to the OCR as an image', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => reply(200, 'text/html; charset=utf-8', '<html/>')));
    expect(await downloadWhatsAppMedia(URL)).toBeNull();
  });
});
