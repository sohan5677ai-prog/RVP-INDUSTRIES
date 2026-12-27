import { api, ApiError } from '@/lib/api';
import { confirmDialog } from '@/lib/confirm';

/**
 * POST /payments, handling the unfixed-contract over-advance warning.
 *
 * The server answers 428 when a SUPPLIER payment would take an unfixed-price
 * contract past its advance share before the price is fixed. That is a warning,
 * not a refusal: ask the user, and if they accept, send the same payment again
 * with `confirmOverAdvance`. Returns null when the user declines.
 */
export async function postPaymentWithAdvanceCheck<T = unknown>(
  fields: Record<string, unknown>,
  file?: File | null
): Promise<T | null> {
  const send = (confirm: boolean) => {
    const body = confirm ? { ...fields, confirmOverAdvance: true } : fields;
    if (file) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(body)) {
        if (v !== undefined && v !== null) fd.append(k, String(v));
      }
      fd.append('screenshot', file);
      return api<T>('/payments', { method: 'POST', body: fd, multipart: true });
    }
    return api<T>('/payments', { method: 'POST', body });
  };
  try {
    return await send(false);
  } catch (e) {
    if (e instanceof ApiError && e.status === 428) {
      if (!await confirmDialog(e.message)) return null;
      return send(true);
    }
    throw e;
  }
}
