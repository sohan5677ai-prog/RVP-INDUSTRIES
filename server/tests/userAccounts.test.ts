import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const findUnique = vi.fn();
const update = vi.fn();
const create = vi.fn();
vi.mock('../src/lib/prisma.js', () => ({ prisma: { user: { findUnique, update, create } } }));
vi.mock('../src/services/identity.service.js', () => ({ revokeSessions: vi.fn(), setPassword: vi.fn() }));

const { createUser, updateUser } = await import('../src/controllers/user.controller.js');

const target = (role: string, id = 'target') => ({ id, role, name: 'N', username: 'n', email: null });
const call = (role: string, body: object, userId = 'me') =>
  updateUser(
    { params: { id: 'target' }, body, user: { userId, role } } as unknown as Request,
    { json: vi.fn() } as unknown as Response,
  );

beforeEach(() => {
  findUnique.mockReset();
  update.mockReset().mockResolvedValue({ disabledAt: null });
  create.mockReset();
});

describe('who can change an owner account', () => {
  it.each([{ role: 'USER' }, { disabled: true }, { password: 'whatever-long-1' }, { email: 'a@b.co' }])(
    'an admin cannot: %o',
    async (body) => {
      findUnique.mockResolvedValue(target('OWNER'));
      await expect(call('ADMIN', body)).rejects.toThrow(/Only an owner/);
      expect(update).not.toHaveBeenCalled();
    },
  );

  it('an admin cannot make an owner', async () => {
    findUnique.mockResolvedValue(target('USER'));
    await expect(call('ADMIN', { role: 'OWNER' })).rejects.toThrow(/Only an owner/);
    const req = { body: { name: 'A', username: 'a', password: 'x', role: 'OWNER' }, user: { role: 'ADMIN' } };
    await expect(createUser(req as unknown as Request, {} as Response)).rejects.toThrow(/Only an owner/);
  });

  it('another owner still can, and an admin still manages ordinary users', async () => {
    findUnique.mockResolvedValue(target('OWNER'));
    await call('OWNER', { disabled: true });
    findUnique.mockResolvedValue(target('USER'));
    await call('ADMIN', { disabled: true });
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('nobody can disable or demote themselves', async () => {
    findUnique.mockResolvedValue(target('OWNER'));
    await expect(call('OWNER', { disabled: true }, 'target')).rejects.toThrow(/your own account/);
    await expect(call('OWNER', { role: 'USER' }, 'target')).rejects.toThrow(/your own role/);
    await call('OWNER', { name: 'New', role: 'OWNER' }, 'target');
    expect(update).toHaveBeenCalledTimes(1);
  });
});
