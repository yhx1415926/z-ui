import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { client, login, makeUser, setup, type TestEnv } from './helpers.ts';

/** Transactions list with balance=1: each row's account balance right after it. */
let t: TestEnv;
beforeEach(async () => {
  t = await setup();
});
afterEach(() => t.cleanup());

type Item = { id: string; accountId: string; counterparty: string | null; amount: number; balanceAfter?: number | null };

describe('running balance', () => {
  it('follows date then entry order, honours the balance date, and is the same on any page', async () => {
    const c: ReturnType<typeof client> = await login(t, await makeUser(t, 'alice', 'admin'));
    const inst = (await c.post('/api/institutions', { name: 'Bank', country: 'US', type: 'bank' })).json.id as string;
    const mk = async (name: string, cur: Record<string, unknown>) =>
      (await c.post('/api/accounts', { institutionId: inst, name, type: 'checking', currencies: [{ currency: 'USD', ...cur }], openingDate: '2026-01-01' })).json.id as string;
    const a = await mk('A', { openingBalance: 100000 });
    // B: 500.00 at the end of 10-10; earlier transactions are already in it.
    const b = await mk('B', { openingBalance: 50000, balanceDate: '2026-10-10' });
    const tx = async (accountId: string, amount: number, occurredAt: string, counterparty: string) => {
      t.advance(1000);
      const r = await c.post('/api/transactions', { type: amount < 0 ? 'expense' : 'income', accountId, amount: Math.abs(amount), occurredAt, counterparty });
      expect(r.status).toBe(201);
    };
    await tx(a, -10000, '2026-10-01', 'a1');
    await tx(a, 5000, '2026-10-02', 'a2');
    await tx(a, -3000, '2026-10-02', 'a3'); // same day, entered later
    await tx(b, -2000, '2026-10-05', 'b1');
    await tx(b, -3000, '2026-10-08', 'b2');
    await tx(b, -4000, '2026-10-12', 'b3');
    await tx(b, 1000, '2026-10-15', 'b4');
    t.advance(1000);
    await c.post('/api/transactions', { type: 'transfer', fromAccountId: a, toAccountId: b, amount: 2000, occurredAt: '2026-10-20' });

    const list = async (q = '') => (await c.get(`/api/transactions?balance=1${q}`)).json.items as Item[];
    const items = await list();
    const by = (cp: string) => items.find((x) => x.counterparty === cp)!.balanceAfter;
    expect([by('a1'), by('a2'), by('a3')]).toEqual([90000, 95000, 92000]);
    // On/before the balance date: worked back from 500.00; after it: forward.
    expect([by('b1'), by('b2'), by('b3'), by('b4')]).toEqual([53000, 50000, 46000, 47000]);
    const transfer = items.filter((x) => x.counterparty === null);
    expect(transfer.find((x) => x.accountId === a)!.balanceAfter).toBe(90000);
    expect(transfer.find((x) => x.accountId === b)!.balanceAfter).toBe(49000);
    // The newest row of each account is its balance.
    const accs = (await c.get('/api/accounts')).json as { id: string; currencies: { balance: number }[] }[];
    expect(accs.find((x) => x.id === a)!.currencies[0]!.balance).toBe(90000);
    expect(accs.find((x) => x.id === b)!.currencies[0]!.balance).toBe(49000);

    // A later page, or a filter, does not change the numbers.
    const page2 = await list('&pageSize=3&page=2');
    for (const x of page2) expect(x.balanceAfter).toBe(items.find((y) => y.id === x.id)!.balanceAfter);
    const onlyB = await list(`&accountId=${b}`);
    expect(onlyB.find((x) => x.counterparty === 'b2')!.balanceAfter).toBe(50000);
    // Off by default.
    expect(((await c.get('/api/transactions')).json.items as Item[])[0]!.balanceAfter).toBeUndefined();
  });
});
