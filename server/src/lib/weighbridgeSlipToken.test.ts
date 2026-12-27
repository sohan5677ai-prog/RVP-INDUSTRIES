import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SLIP_LINK_TTL_MS, checkWeighbridgeSlipToken, weighbridgeSlipToken } from './weighbridgeSlipToken.js';

const createdAt = new Date('2026-12-01T05:00:00Z');
const ticket = { id: 't1', paidAt: null, createdAt };
const sentAt = Date.parse('2026-12-20T05:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

describe('kata slip links', () => {
  const token = weighbridgeSlipToken('t1', null, createdAt, sentAt)!;

  it('work for 30 days from sending, then expire', () => {
    expect(checkWeighbridgeSlipToken(token, ticket, sentAt + 29 * DAY)).toBe('ok');
    expect(checkWeighbridgeSlipToken(token, ticket, sentAt + SLIP_LINK_TTL_MS + 1000)).toBe('expired');
  });

  it('cannot have their date pushed back or be moved to another ticket', () => {
    const [exp, sig] = token.split('.');
    expect(checkWeighbridgeSlipToken(`${Number(exp) + 9999}.${sig}`, ticket, sentAt)).toBe('invalid');
    expect(checkWeighbridgeSlipToken(token, { ...ticket, id: 't2' }, sentAt)).toBe('invalid');
    expect(checkWeighbridgeSlipToken(undefined, ticket, sentAt)).toBe('invalid');
  });

  it('links sent before this change last 30 days from the ticket', () => {
    const old = createHmac('sha256', process.env.JWT_SECRET!)
      .update(`weighbridge-slip:t1:${createdAt.getTime()}`)
      .digest('hex');
    expect(checkWeighbridgeSlipToken(old, ticket, createdAt.getTime() + 29 * DAY)).toBe('ok');
    expect(checkWeighbridgeSlipToken(old, ticket, createdAt.getTime() + 31 * DAY)).toBe('expired');
  });
});
