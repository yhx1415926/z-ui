import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { billAmountAt, introCount, taxIncluded, withTax } from '@z-ui/shared';
import { MIGRATIONS_DIR, openLibsql } from '../src/db/client.ts';
import { client, login, makeUser, setup, type TestEnv } from './helpers.ts';

/**
 * Account transaction defaults, sales tax, introductory bill prices / trials, finished bills,
 * archived parent cards and virtual cards billed on their parent.
 */

let t: TestEnv;
type C = ReturnType<typeof client>;

beforeEach(async () => {
  t = await setup();
});
afterEach(() => t.cleanup());

let alice: Awaited<ReturnType<typeof makeUser>>;
async function signedIn() {
  alice = await makeUser(t, 'alice', 'admin');
  return login(t, alice);
}

async function usdAccount(c: C, body: Record<string, unknown> = {}) {
  const inst = (await c.post('/api/institutions', { name: 'Chase', country: 'US', type: 'bank' })).json.id as string;
  const r = await c.post('/api/accounts', { institutionId: inst, name: 'Checking', type: 'checking', currencies: [{ currency: 'USD', openingBalance: 100000 }], openingDate: '2026-01-01', ...body });
  expect(r.status).toBe(201);
  return r.json;
}

async function expenseCategory(c: C) {
  return ((await c.get('/api/categories')).json as { id: string; kind: string }[]).find((x) => x.kind === 'expense')!.id;
}

describe('shared helpers', () => {
  it('splits tax out of a total and adds it on top', () => {
    expect(taxIncluded(10888, 8.875)).toBe(888); // $100.00 + $8.88 ≈ $108.88
    expect(withTax(10000, 8.875)).toBe(10888);
    expect(taxIncluded(10000, 0)).toBe(0);
  });

  it('prices each charge of a bill with introductory phases', () => {
    const phases = [
      { count: 1, amount: 0 },
      { count: 2, amount: 500 },
    ];
    expect([0, 1, 2, 3, 4].map((k) => billAmountAt(2000, phases, k))).toEqual([0, 500, 500, 2000, 2000]);
    expect(introCount(phases)).toBe(3);
    expect(billAmountAt(2000, null, 0)).toBe(2000);
  });
});

describe('account defaults and merchants', () => {
  it('stores validated defaults and suggests merchants used on the account', async () => {
    const c = await signedIn();
    const cat = await expenseCategory(c);
    const hidden = (await c.post('/api/tags', { name: 'hidden' })).json.id;
    const acc = await usdAccount(c, { txDefaults: { categoryId: cat, tagIds: [hidden], taxRegion: 'NY' } });
    expect(acc.txDefaults).toEqual({ categoryId: cat, tagIds: [hidden], taxRegion: 'NY' });
    // Someone else's (or a made-up) category is refused.
    expect((await c.patch(`/api/accounts/${acc.id}`, { txDefaults: { categoryId: 'nope' } })).status).toBe(404);
    // '' = no tax for this account.
    expect((await c.patch(`/api/accounts/${acc.id}`, { txDefaults: { taxRegion: '' } })).json.txDefaults).toEqual({ taxRegion: '' });
    expect((await c.patch(`/api/accounts/${acc.id}`, { txDefaults: null })).json.txDefaults).toBeNull();

    for (const who of ['Starbucks', 'Starbucks', 'Trader Joe’s']) {
      await c.post('/api/transactions', { type: 'expense', accountId: acc.id, amount: 500, occurredAt: '2026-10-10', counterparty: who });
    }
    const other = await usdAccount(c);
    await c.post('/api/transactions', { type: 'expense', accountId: other.id, amount: 500, occurredAt: '2026-10-10', counterparty: 'Elsewhere' });
    const list = (await c.get(`/api/transactions/counterparties?accountId=${acc.id}`)).json;
    expect(list.map((m: { name: string }) => m.name)).toEqual(['Starbucks', 'Trader Joe’s']);
    expect(list[0].count).toBe(2);
  });
});

describe('sales tax', () => {
  it('keeps the tax of an expense, clears it on other types and sums it in the statistics', async () => {
    const c = await signedIn();
    const acc = await usdAccount(c);
    const r = await c.post('/api/transactions', { type: 'expense', accountId: acc.id, amount: 10888, taxAmount: 888, taxRegion: 'NY', occurredAt: '2026-10-10' });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ amount: -10888, taxAmount: 888, taxRegion: 'NY' });
    // Never more tax than was paid.
    const big = await c.put(`/api/transactions/${r.json.id}`, { type: 'expense', accountId: acc.id, amount: 500, taxAmount: 900, taxRegion: 'NY', occurredAt: '2026-10-10' });
    expect(big.json.taxAmount).toBe(500);
    // Income carries no tax.
    const inc = await c.put(`/api/transactions/${r.json.id}`, { type: 'income', accountId: acc.id, amount: 500, taxAmount: 40, occurredAt: '2026-10-10' });
    expect(inc.json).toMatchObject({ taxAmount: null, taxRegion: null });
    await c.post('/api/transactions', { type: 'expense', accountId: acc.id, amount: 10888, taxAmount: 888, taxRegion: 'NY', occurredAt: '2026-10-11' });
    const stats = (await c.get('/api/stats?from=2026-10-01&to=2026-10-31&currency=USD')).json;
    expect(stats.totals.tax).toBe(888);
  });
});

describe('bills: introductory prices, trials and done', () => {
  it('charges intro prices first, settles free charges without a transaction and reminds to cancel', async () => {
    let c = await signedIn();
    const acc = await usdAccount(c);
    const r = await c.post('/api/bills', {
      name: 'Streaming',
      kind: 'subscription',
      amount: 2000,
      currency: 'USD',
      accountId: acc.id,
      freq: 'monthly',
      startDate: '2026-10-20',
      phases: [{ count: 1, amount: 0 }],
      cancelAfterTrial: true,
      taxRegion: 'NY',
    });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ trialEndsAt: '2026-11-20', cancelAfterTrial: true, finished: false });

    const occ = (await c.get(`/api/bills/occurrences?billId=${r.json.id}`)).json as { id: string; dueDate: string; amount: number }[];
    expect(occ.slice(0, 2).map((o) => [o.dueDate, o.amount])).toEqual([
      ['2026-10-20', 0],
      ['2026-11-20', 2000],
    ]);
    // The free charge is just marked paid.
    const free = await c.post(`/api/bills/occurrences/${occ[0]!.id}/pay`, {});
    expect(free.json.transaction).toBeNull();
    // The first regular charge records the tax of the bill's region (NYC 8.875%).
    const paid = await c.post(`/api/bills/occurrences/${occ[1]!.id}/pay`, {});
    expect(paid.json.transaction).toMatchObject({ amount: -2000, taxAmount: taxIncluded(2000, 8.875), taxRegion: 'NY' });
    await c.post(`/api/bills/occurrences/${occ[1]!.id}/reset`);

    // Trial reminder within the lookahead (14 days): from 2026-11-10 on.
    t.advance(26 * 86_400_000); // → 2026-11-10
    c = await login(t, alice); // the session idled out meanwhile
    const rem = (await c.get('/api/reminders')).json as { kind: string; date: string }[];
    expect(rem.find((x) => x.kind === 'trial_end')).toMatchObject({ date: '2026-11-20' });

    // Done: finished, no due dates or reminders; reopening resumes it.
    const done = await c.patch(`/api/bills/${r.json.id}`, { done: true });
    expect(done.json).toMatchObject({ done: true, active: false, finished: true, nextDueDate: null });
    const after = (await c.get('/api/reminders')).json as { kind: string }[];
    expect(after.some((x) => x.kind === 'trial_end' || x.kind === 'bill')).toBe(false);
    const reopened = await c.patch(`/api/bills/${r.json.id}`, { done: false });
    expect(reopened.json).toMatchObject({ done: false, active: true, finished: false });
  });

  it('marks a settled one-time bill finished and records past intro charges', async () => {
    const c = await signedIn();
    const acc = await usdAccount(c);
    const once = (await c.post('/api/bills', { name: 'Visa fee', kind: 'once', amount: 18500, currency: 'USD', accountId: acc.id, startDate: '2026-10-01', pastPolicy: 'record' })).json;
    expect(once.finished).toBe(true);
    const sub = await c.post('/api/bills', {
      name: 'Gym',
      kind: 'subscription',
      amount: 5000,
      currency: 'USD',
      accountId: acc.id,
      freq: 'monthly',
      startDate: '2026-07-15',
      phases: [{ count: 2, amount: 1000 }],
      pastPolicy: 'record',
    });
    expect(sub.json.past).toEqual({ recorded: 3, markedPaid: 0 }); // Jul, Aug, Sep (Oct 15 is today)
    const txs = (await c.get(`/api/transactions?accountId=${acc.id}&pageSize=50`)).json.items as { counterparty: string; amount: number }[];
    expect(txs.filter((x) => x.counterparty === 'Gym').map((x) => x.amount).sort()).toEqual([-5000, -1000, -1000].sort());
  });
});

describe('cards', () => {
  it('refuses an archived parent for a new virtual card but keeps an existing link', async () => {
    const c = await signedIn();
    const acc = await usdAccount(c);
    const parent = (await c.post('/api/cards', { accountId: acc.id, last4: '1111', funding: 'credit' })).json;
    const child = (await c.post('/api/cards', { accountId: acc.id, last4: '2222', funding: 'credit', form: 'virtual', parentCardId: parent.id })).json;
    await c.patch(`/api/cards/${parent.id}`, { archived: true });
    expect((await c.post('/api/cards', { accountId: acc.id, last4: '3333', funding: 'credit', form: 'virtual', parentCardId: parent.id })).status).toBe(400);
    expect((await c.patch(`/api/cards/${child.id}`, { nickname: 'subs', parentCardId: parent.id })).status).toBe(200);
  });

  it('does not remind about the due day of a virtual card billed on its parent', async () => {
    const c = await signedIn();
    const acc = await usdAccount(c);
    const parent = (await c.post('/api/cards', { accountId: acc.id, last4: '1111', funding: 'credit', dueDay: 20 })).json;
    await c.post('/api/cards', { accountId: acc.id, last4: '2222', funding: 'credit', form: 'virtual', parentCardId: parent.id, dueDay: 20 });
    const due = ((await c.get('/api/reminders')).json as { kind: string; refId: string }[]).filter((x) => x.kind === 'card_due');
    expect(due.map((x) => x.refId)).toEqual([parent.id]);
  });
});

describe('migration 0006', () => {
  it('adds the new columns without touching existing rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zui-mig-'));
    try {
      const old = join(dir, 'migrations');
      mkdirSync(join(old, 'meta'), { recursive: true });
      const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8'));
      journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 5);
      writeFileSync(join(old, 'meta/_journal.json'), JSON.stringify(journal));
      for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => /^000[0-5]_/.test(f))) copyFileSync(join(MIGRATIONS_DIR, f), join(old, f));
      const url = `file:${join(dir, 'old.db')}`;
      const raw = createClient({ url });
      await migrate(drizzle(raw), { migrationsFolder: old });
      await raw.executeMultiple(`
        INSERT INTO users (id, username, display_name, role, status, webauthn_user_id, totp_enabled, created_at, updated_at) VALUES ('u1','alice','Alice','admin','active','w',0,0,0);
        INSERT INTO institutions (id, user_id, name, country, type, extra, sort, archived, created_at, updated_at) VALUES ('i1','u1','Chase','US','bank','{}',0,0,0,0);
        INSERT INTO accounts (id, user_id, institution_id, name, type, currency, opening_date, extra, sort, archived, created_at, updated_at) VALUES ('a1','u1','i1','Checking','checking','USD','2026-01-01','{}',0,0,0,0);
        INSERT INTO transactions (id, user_id, account_id, type, amount, currency, occurred_at, extra, created_at, updated_at) VALUES ('t1','u1','a1','expense',-1234,'USD','2026-10-01','{}',0,0);
        INSERT INTO bills (id, user_id, name, kind, amount, currency, freq, interval, start_date, remind_days_before, active, created_at, updated_at) VALUES ('b1','u1','Netflix','subscription',1599,'USD','monthly',1,'2026-01-05',3,1,0,0);
      `);
      raw.close();
      await openLibsql(url);
      const check = createClient({ url });
      expect((await check.execute('SELECT name, tx_defaults FROM accounts')).rows[0]).toMatchObject({ name: 'Checking', tx_defaults: null });
      expect((await check.execute('SELECT amount, tax_amount, tax_region FROM transactions')).rows[0]).toMatchObject({ amount: -1234, tax_amount: null, tax_region: null });
      expect((await check.execute('SELECT amount, active, phases, cancel_after_trial, done, tax_region FROM bills')).rows[0]).toMatchObject({
        amount: 1599,
        active: 1,
        phases: null,
        cancel_after_trial: 0,
        done: 0,
        tax_region: null,
      });
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
