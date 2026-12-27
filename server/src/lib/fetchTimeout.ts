/** How long to wait for a provider before giving the person an answer. */
export const WHATSAPP_TIMEOUT_MS = 30_000;
export const RAZORPAY_TIMEOUT_MS = 20_000;

/** True when a fetch was given up on by AbortSignal.timeout(). */
export function isTimeout(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'TimeoutError';
}

/**
 * What to say when a WhatsApp send fails. After a timeout nobody knows whether
 * the message went, and "failed" would invite sending it twice.
 */
export function whatsappErrorMessage(err: unknown): string {
  if (isTimeout(err)) {
    return 'WhatsApp provider did not answer in time. The message may still have been sent - check before sending again.';
  }
  return err instanceof Error ? err.message : String(err);
}
