import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentJobDto, ImportBatchDto, ImportRow } from '@z-ui/shared';
import { eq } from 'drizzle-orm';
import { importBatches, importImages } from '../src/db/schema.ts';
import { pruneImportImages } from '../src/routes/imports.ts';
import { client, login, makeUser, setup, type TestEnv } from './helpers.ts';

/** API tokens, and the Codex import flow: upload → claim → draft → edit / rework → commit. */

let t: TestEnv;
type C = ReturnType<typeof client>;

beforeEach(async () => {
  t = await setup();
});
afterEach(() => t.cleanup());

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function signedIn(name = 'alice') {
  const u = await makeUser(t, name, 'admin');
  return login(t, u);
}

/** A script's request: bearer token only, no cookie, no Origin, no CSRF header. */
async function agent(token: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await t.app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json, res };
}

async function makeToken(c: C, body: Record<string, unknown> = {}) {
  const r = await c.post('/api/tokens', { name: 'codex', ...body });
  expect(r.status).toBe(201);
  return r.json.token as string;
}

async function fixtures(c: C) {
  const inst = (await c.post('/api/institutions', { name: 'Chase', country: 'US', type: 'bank' })).json.id as string;
  const acc = await c.post('/api/accounts', {
    institutionId: inst,
    name: 'Checking',
    type: 'checking',
    currencies: [{ currency: 'USD', openingBalance: 100000 }],
    openingDate: '2026-01-01',
  });
  expect(acc.status).toBe(201);
  const other = await c.post('/api/accounts', {
    institutionId: inst,
    name: 'Savings',
    type: 'savings',
    currencies: [{ currency: 'USD', openingBalance: 0 }],
    openingDate: '2026-01-01',
  });
  const cats = (await c.get('/api/categories')).json as { id: string; kind: string }[];
  return {
    accountId: acc.json.id as string,
    savingsId: other.json.id as string,
    expenseCat: cats.find((x) => x.kind === 'expense')!.id,
    incomeCat: cats.find((x) => x.kind === 'income')!.id,
  };
}

async function queuedBatch(c: C) {
  const b = await c.post('/api/imports', { instructions: 'Chase 账单' });
  expect(b.status).toBe(201);
  expect((await c.post(`/api/imports/${b.json.id}/images`, { mime: 'image/png', data: PNG })).status).toBe(201);
  expect((await c.post(`/api/imports/${b.json.id}/submit`, {})).json.status).toBe('queued');
  return b.json.id as string;
}

const row = (over: Record<string, unknown> = {}) => ({
  ref: null,
  image: 0,
  type: 'expense',
  date: '2026-10-10',
  amount: '12.50',
  currency: 'USD',
  originalAmount: null,
  originalCurrency: null,
  accountId: null,
  cardId: null,
  toAccountId: null,
  toAmount: null,
  categoryId: null,
  tagIds: [],
  counterparty: 'Starbucks',
  note: null,
  externalId: null,
  accountHint: null,
  confidence: 'high',
  issues: [],
  ...over,
});

describe('API tokens', () => {
  it('are shown once, scoped to /api/agent, and can be revoked', async () => {
    const c = await signedIn();
    const token = await makeToken(c);
    expect(token).toMatch(/^zui_/);
    const list = (await c.get('/api/tokens')).json;
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(token);

    expect((await agent(null, 'POST', '/api/agent/claim')).status).toBe(401);
    expect((await agent('zui_wrong', 'POST', '/api/agent/claim')).status).toBe(401);
    expect((await agent(token, 'POST', '/api/agent/claim')).status).toBe(204);
    // A token is never a session.
    expect((await agent(token, 'GET', '/api/accounts')).status).toBe(401);
    expect((await agent(token, 'GET', '/api/imports')).status).toBe(401);
    expect((await agent(token, 'GET', '/api/cards')).status).toBe(401);

    expect((await c.del(`/api/tokens/${list[0].id}`)).status).toBe(200);
    expect((await agent(token, 'POST', '/api/agent/claim')).status).toBe(401);
  });

  it('expire, and creating one needs a recent verification', async () => {
    const c = await signedIn();
    const token = await makeToken(c, { expiresInDays: 1 });
    t.advance(2 * 86_400_000);
    expect((await agent(token, 'POST', '/api/agent/claim')).status).toBe(401);
    expect((await c.post('/api/tokens', { name: 'late' })).json.code).toBe('STEP_UP_REQUIRED');
  });
});

describe('Codex imports', () => {
  it('turns a claimed job into a checked draft, then books it', async () => {
    const c = await signedIn();
    const f = await fixtures(c);
    const token = await makeToken(c);
    const id = await queuedBatch(c);

    const claim = await agent(token, 'POST', '/api/agent/claim');
    expect(claim.status).toBe(200);
    const job = claim.json as AgentJobDto;
    expect(job.attempt).toBe(1);
    expect(job.context.accounts.map((a) => a.name)).toContain('Checking');
    expect(job.context.categories.length).toBeGreaterThan(0);
    // Context carries no balances or card numbers.
    expect(JSON.stringify(job.context)).not.toMatch(/balance|pan/i);
    const img = await agent(token, 'GET', `/api/agent/jobs/${id}/images/${job.images[0]!.id}`);
    expect(img.status).toBe(200);
    expect(img.res.headers.get('content-type')).toBe('image/png');
    // Nothing else to claim meanwhile.
    expect((await agent(token, 'POST', '/api/agent/claim')).status).toBe(204);

    const result = await agent(token, 'POST', `/api/agent/jobs/${id}/result`, {
      attempt: 1,
      notes: '读到 3 笔',
      rows: [
        row({ accountId: f.accountId, categoryId: f.expenseCat }),
        row({ accountId: 'someone-elses-account', amount: '-8', counterparty: 'Uber', categoryId: f.incomeCat }),
        row({ type: 'income', accountId: f.accountId, amount: '1,000.00', counterparty: 'Payroll', date: '10/01' }),
      ],
    });
    expect(result.status).toBe(200);

    let b = (await c.get(`/api/imports/${id}`)).json as ImportBatchDto;
    expect(b.status).toBe('review');
    expect(b.notes).toBe('读到 3 笔');
    const [r1, r2, r3] = b.rows;
    expect(r1).toMatchObject({ amount: 1250, accountId: f.accountId, categoryId: f.expenseCat, issues: [] });
    expect(r2).toMatchObject({ amount: 800, accountId: null, categoryId: null });
    expect(r2!.issues).toEqual(expect.arrayContaining(['@unknownAccount', '@categoryKind']));
    expect(r3).toMatchObject({ type: 'income', amount: 100000, occurredAt: null, issues: ['@badDate'] });

    // An incomplete row blocks the whole commit; nothing is written.
    const bad = await c.post(`/api/imports/${id}/commit`, {});
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe('IMPORT_INVALID');
    expect(bad.json.details.map((e: { rowId: string }) => e.rowId).sort()).toEqual([r2!.id, r3!.id].sort());
    expect((await c.get(`/api/transactions?accountId=${f.accountId}`)).json.total).toBe(0);

    // The user fixes one row, skips the other, and books.
    const edited: ImportRow[] = b.rows.map((r) =>
      r.id === r2!.id ? { ...r, accountId: f.accountId } : r.id === r3!.id ? { ...r, include: false } : r,
    );
    b = (await c.put(`/api/imports/${id}/rows`, { rows: edited })).json;
    const ok = await c.post(`/api/imports/${id}/commit`, {});
    expect(ok.status).toBe(200);
    expect(ok.json.booked).toBe(2);
    expect(ok.json.batch.status).toBe('done');
    // Fully booked: the screenshots are deleted, the draft rows stay.
    expect(ok.json.batch.images).toEqual([]);
    expect(ok.json.batch.rows).toHaveLength(3);
    expect((await c.get(`/api/imports/${id}/images/${job.images[0]!.id}`)).status).toBe(404);
    const txs = (await c.get(`/api/transactions?accountId=${f.accountId}`)).json;
    expect(txs.total).toBe(2);
    const acc = (await c.get(`/api/accounts/${f.accountId}`)).json;
    expect(JSON.stringify(acc)).toContain('97950'); // 1000.00 − 12.50 − 8.00

    // Booked rows can't be edited back or booked twice.
    const forged = ok.json.batch.rows.map((r: ImportRow) => ({ ...r, amount: 1, transactionId: null }));
    const saved = (await c.put(`/api/imports/${id}/rows`, { rows: forged })).json as ImportBatchDto;
    expect(saved.rows.find((r) => r.id === r1!.id)).toMatchObject({ amount: 1250 });
    expect(saved.rows.find((r) => r.id === r1!.id)!.transactionId).toBeTruthy();
    expect((await c.post(`/api/imports/${id}/commit`, {})).json.code).toBe('NOTHING_TO_BOOK');
  });

  it('flags rows that match booked transactions or each other', async () => {
    const c = await signedIn();
    const f = await fixtures(c);
    await c.post('/api/transactions', { type: 'expense', accountId: f.accountId, amount: 1250, occurredAt: '2026-10-10', counterparty: 'Starbucks' });
    const token = await makeToken(c);
    const id = await queuedBatch(c);
    await agent(token, 'POST', '/api/agent/claim');
    await agent(token, 'POST', `/api/agent/jobs/${id}/result`, {
      attempt: 1,
      rows: [row({ accountId: f.accountId }), row({ accountId: f.accountId, amount: '3', counterparty: 'Shell' }), row({ accountId: f.accountId, amount: '3', counterparty: 'shell ', image: 1 })],
    });
    const b = (await c.get(`/api/imports/${id}`)).json as ImportBatchDto;
    expect(b.rows[0]!.duplicateOf).toBeTruthy();
    expect(b.rows[1]!.duplicateOf).toBeNull();
    expect(b.rows[2]!.duplicateRow).toBe(b.rows[1]!.id);
  });

  it('reworks only the chosen rows, with the feedback', async () => {
    const c = await signedIn();
    const f = await fixtures(c);
    const token = await makeToken(c);
    const id = await queuedBatch(c);
    await agent(token, 'POST', '/api/agent/claim');
    await agent(token, 'POST', `/api/agent/jobs/${id}/result`, {
      attempt: 1,
      rows: [row({ accountId: f.accountId, counterparty: 'A' }), row({ accountId: f.accountId, counterparty: 'B' }), row({ accountId: f.accountId, counterparty: 'C' })],
    });
    const before = (await c.get(`/api/imports/${id}`)).json as ImportBatchDto;
    const target = before.rows[1]!.id;

    expect((await c.post(`/api/imports/${id}/submit`, { feedback: 'B 是 15.00', rowIds: [target] })).json.status).toBe('queued');
    const job = (await agent(token, 'POST', '/api/agent/claim')).json as AgentJobDto;
    expect(job).toMatchObject({ attempt: 2, feedback: 'B 是 15.00', reworkRowIds: [target] });
    expect(job.rows).toHaveLength(3);

    // A result for the old attempt is refused.
    expect((await agent(token, 'POST', `/api/agent/jobs/${id}/result`, { attempt: 1, rows: [] })).json.code).toBe('STALE_JOB');
    await agent(token, 'POST', `/api/agent/jobs/${id}/result`, {
      attempt: 2,
      rows: [row({ ref: target, accountId: f.accountId, counterparty: 'B', amount: '15.00' }), row({ ref: 'unknown', accountId: f.accountId, counterparty: 'D' })],
    });
    const after = (await c.get(`/api/imports/${id}`)).json as ImportBatchDto;
    expect(after.rows.map((r) => r.counterparty)).toEqual(['A', 'B', 'C', 'D']);
    expect(after.rows[1]).toMatchObject({ id: target, amount: 1500 });
    expect(after.rows[0]!.id).toBe(before.rows[0]!.id);
    expect(after.reworkRowIds).toBeNull();
  });

  it('keeps users and stale runners apart', async () => {
    const c = await signedIn();
    const token = await makeToken(c);
    const id = await queuedBatch(c);
    const job = (await agent(token, 'POST', '/api/agent/claim')).json as AgentJobDto;

    // The user takes the job back: the runner's late answer is refused, and its image access ends.
    expect((await c.post(`/api/imports/${id}/cancel`, {})).json.status).toBe('draft');
    expect((await agent(token, 'POST', `/api/agent/jobs/${id}/fail`, { attempt: 1, error: 'x' })).json.code).toBe('STALE_JOB');
    expect((await agent(token, 'GET', `/api/agent/jobs/${id}/images/${job.images[0]!.id}`)).status).toBe(404);

    // Another user's token sees none of it.
    const bob = await signedIn('bob');
    const bobToken = await makeToken(bob);
    await c.post(`/api/imports/${id}/submit`, {});
    expect((await agent(bobToken, 'POST', '/api/agent/claim')).status).toBe(204);
    expect((await bob.get(`/api/imports/${id}`)).status).toBe(404);

    // A lease that runs out is claimed again.
    expect((await agent(token, 'POST', '/api/agent/claim')).json.attempt).toBe(2);
    expect((await agent(token, 'POST', '/api/agent/claim')).status).toBe(204);
    t.advance(16 * 60_000);
    expect((await agent(token, 'POST', '/api/agent/claim')).json.attempt).toBe(3);
  });

  it('books a foreign-currency charge read off a screenshot', async () => {
    const c = await signedIn();
    const f = await fixtures(c);
    expect((await c.put('/api/fx/EUR', { perUsd: 0.5 })).status).toBe(200);
    const token = await makeToken(c);
    const id = await queuedBatch(c);
    await agent(token, 'POST', '/api/agent/claim');
    await agent(token, 'POST', `/api/agent/jobs/${id}/result`, {
      attempt: 1,
      rows: [row({ accountId: f.accountId, currency: 'EUR', amount: '10.00' })],
    });
    const b = (await c.get(`/api/imports/${id}`)).json as ImportBatchDto;
    expect(b.rows[0]).toMatchObject({ amount: null, currency: null, originalAmount: 1000, originalCurrency: 'EUR' });
    const ok = await c.post(`/api/imports/${id}/commit`, {});
    expect(ok.status).toBe(200);
    const [tx] = (await c.get(`/api/transactions?accountId=${f.accountId}`)).json.items;
    expect(tx).toMatchObject({ amount: -2000, currency: 'USD', originalAmount: 1000, originalCurrency: 'EUR' });
  });
});

describe('import screenshots', () => {
  it('stay while some rows are unbooked, and go after 30 days untouched', async () => {
    const c = await signedIn();
    const f = await fixtures(c);
    const token = await makeToken(c);
    const id = await queuedBatch(c);
    await agent(token, 'POST', '/api/agent/claim');
    await agent(token, 'POST', `/api/agent/jobs/${id}/result`, { attempt: 1, rows: [row({ accountId: f.accountId }), row({ accountId: null })] });
    const b = (await c.get(`/api/imports/${id}`)).json as ImportBatchDto;
    // Book one row of two: still under review, images kept.
    const partial = await c.post(`/api/imports/${id}/commit`, { rowIds: [b.rows[0]!.id] });
    expect(partial.json.batch.status).toBe('review');
    expect(partial.json.batch.images).toHaveLength(1);

    const other = await queuedBatch(c);
    t.advance(29 * 86_400_000);
    await t.db.update(importBatches).set({ updatedAt: t.clock.t }).where(eq(importBatches.id, other)); // touched recently
    t.advance(2 * 86_400_000);
    await pruneImportImages(t.deps);
    // (The session expired with the clock; look at the tables directly.)
    const imgs = async (batchId: string) => (await t.db.select().from(importImages).where(eq(importImages.batchId, batchId))).length;
    expect(await imgs(id)).toBe(0);
    expect(await imgs(other)).toBe(1);
    const [kept] = await t.db.select().from(importBatches).where(eq(importBatches.id, id));
    expect(kept!.rows).toHaveLength(2);
  });
});

describe('credit card repayments', () => {
  it('a repay row books a transfer into the credit account, linked to its statement', async () => {
    const c = await signedIn();
    const f = await fixtures(c);
    const inst = (await c.get('/api/institutions')).json[0].id as string;
    const credit = (await c.post('/api/accounts', { institutionId: inst, name: 'Sapphire', type: 'credit', currencies: [{ currency: 'USD' }], openingDate: '2026-01-01' })).json.id as string;
    const card = (await c.post('/api/cards', { accountId: credit, last4: '4417', funding: 'credit' })).json.id as string;
    const st = await c.post('/api/statements', { cardId: card, statementDate: '2026-10-05', dueDate: '2026-10-28', statementAmount: 3000 });
    expect(st.status).toBe(201);
    await c.post('/api/statements', { cardId: card, statementDate: '2026-11-05', dueDate: '2026-11-28', statementAmount: 9900 });

    const token = await makeToken(c);
    const id = await queuedBatch(c);
    await agent(token, 'POST', '/api/agent/claim');
    // Codex names the paying account and the credit card (by card), plus one aimed at a non-credit account.
    const res = await agent(token, 'POST', `/api/agent/jobs/${id}/result`, {
      attempt: 1,
      rows: [
        row({ type: 'repay', date: '2026-10-20', amount: '30.00', accountId: f.accountId, cardId: card, categoryId: f.expenseCat, counterparty: 'Chase' }),
        row({ type: 'repay', date: '2026-10-21', amount: '5.00', accountId: f.accountId, toAccountId: f.savingsId }),
      ],
    });
    expect(res.status).toBe(200);
    const b = (await c.get(`/api/imports/${id}`)).json as ImportBatchDto;
    expect(b.rows[0]).toMatchObject({ type: 'repay', accountId: f.accountId, toAccountId: credit, cardId: null, categoryId: null });
    expect(b.rows[1]!.issues).toContain('@notCredit');

    // Not a credit account: refused, nothing written.
    const bad = await c.post(`/api/imports/${id}/commit`, {});
    expect(bad.status).toBe(400);
    expect(bad.json.details).toEqual([expect.objectContaining({ rowId: b.rows[1]!.id, code: 'NOT_CREDIT' })]);

    const ok = await c.post(`/api/imports/${id}/commit`, { rowIds: [b.rows[0]!.id] });
    expect(ok.status).toBe(200);
    // Linked to the October statement (the latest on or before the payment date).
    const list = (await c.get('/api/statements')).json as { statementDate: string; paidAmount: number; status: string }[];
    expect(list.find((s) => s.statementDate === '2026-10-05')).toMatchObject({ paidAmount: 3000, status: 'paid' });
    expect(list.find((s) => s.statementDate === '2026-11-05')).toMatchObject({ paidAmount: 0 });
    const accs = (await c.get('/api/accounts')).json as { id: string; currencies: { balance: number }[] }[];
    expect(accs.find((a) => a.id === credit)!.currencies[0]!.balance).toBe(3000);
    expect(accs.find((a) => a.id === f.accountId)!.currencies[0]!.balance).toBe(97000);
  });
});

describe('draft order and notes', () => {
  it('rows are sorted oldest first, Codex notes dropped, the user\'s note survives a rework', async () => {
    const c = await signedIn();
    const f = await fixtures(c);
    const token = await makeToken(c);
    const id = await queuedBatch(c);
    await agent(token, 'POST', '/api/agent/claim');
    await agent(token, 'POST', `/api/agent/jobs/${id}/result`, {
      attempt: 1,
      rows: [
        row({ date: '2026-10-12', counterparty: 'C', note: '拿铁', accountId: f.accountId }),
        row({ date: null, counterparty: 'X', accountId: f.accountId }),
        row({ date: '2026-10-03', counterparty: 'A', note: '订单详情', accountId: f.accountId }),
        row({ date: '2026-10-12', counterparty: 'D', accountId: f.accountId }),
        row({ date: '2026-10-05', counterparty: 'B', accountId: f.accountId }),
      ],
    });
    let b = (await c.get(`/api/imports/${id}`)).json as ImportBatchDto;
    expect(b.rows.map((r) => r.counterparty)).toEqual(['A', 'B', 'C', 'D', 'X']);
    expect(b.rows.every((r) => r.note === null)).toBe(true);

    // The user writes a note on C, then has Codex redo C (which comes back with another date).
    const rows = b.rows.map(({ duplicateOf: _a, duplicateRow: _b, ...r }) => (r.counterparty === 'C' ? { ...r, note: '和同事' } : r));
    await c.put(`/api/imports/${id}/rows`, { rows });
    const cId = b.rows[2]!.id;
    await c.post(`/api/imports/${id}/submit`, { rowIds: [cId], feedback: '日期是 10-01' });
    const job = (await agent(token, 'POST', '/api/agent/claim')).json as AgentJobDto;
    await agent(token, 'POST', `/api/agent/jobs/${id}/result`, { attempt: job.attempt, rows: [row({ ref: cId, date: '2026-10-01', counterparty: 'C', note: 'Codex 的备注', accountId: f.accountId })] });
    b = (await c.get(`/api/imports/${id}`)).json as ImportBatchDto;
    expect(b.rows.map((r) => r.counterparty)).toEqual(['C', 'A', 'B', 'D', 'X']);
    expect(b.rows[0]!.note).toBe('和同事');
  });
});

describe('undo booking, progress, history', () => {
  it('undo deletes the booked transactions (both legs of a transfer) and restores the drafts', async () => {
    const c = await signedIn();
    const f = await fixtures(c);
    const token = await makeToken(c);
    const id = await queuedBatch(c);
    await agent(token, 'POST', '/api/agent/claim');
    await agent(token, 'POST', `/api/agent/jobs/${id}/result`, {
      attempt: 1,
      rows: [
        row({ date: '2026-10-01', amount: '10.00', accountId: f.accountId, counterparty: 'A' }),
        row({ date: '2026-10-02', amount: '20.00', accountId: f.savingsId, counterparty: 'B' }),
        row({ type: 'transfer', date: '2026-10-03', amount: '5.00', accountId: f.accountId, toAccountId: f.savingsId }),
      ],
    });
    // Each row keeps its own account through booking.
    const ok = await c.post(`/api/imports/${id}/commit`, {});
    expect(ok.status).toBe(200);
    const txs = (await c.get('/api/transactions?pageSize=50')).json.items as { accountId: string; counterparty: string | null; type: string }[];
    expect(txs.find((x) => x.counterparty === 'A')!.accountId).toBe(f.accountId);
    expect(txs.find((x) => x.counterparty === 'B')!.accountId).toBe(f.savingsId);
    const bal = async () => Object.fromEntries(((await c.get('/api/accounts')).json as { id: string; currencies: { balance: number }[] }[]).map((a) => [a.id, a.currencies[0]!.balance]));
    expect(await bal()).toMatchObject({ [f.accountId]: 100000 - 1000 - 500, [f.savingsId]: -2000 + 500 });

    const b = ok.json.batch as ImportBatchDto;
    // Undo one row, then the rest.
    const one = await c.post(`/api/imports/${id}/uncommit`, { rowIds: [b.rows[0]!.id] });
    expect(one.status).toBe(200);
    expect(one.json.undone).toBe(1);
    expect(one.json.batch.rows[0].transactionId).toBeNull();
    expect(one.json.batch.rows[1].transactionId).not.toBeNull();
    const rest = await c.post(`/api/imports/${id}/uncommit`, {});
    expect(rest.json).toMatchObject({ undone: 2, transactions: 3 });
    expect(rest.json.batch.status).toBe('review');
    expect(rest.json.batch.rows.every((r: ImportRow) => r.transactionId === null)).toBe(true);
    expect(await bal()).toMatchObject({ [f.accountId]: 100000, [f.savingsId]: 0 });
    expect(((await c.get('/api/transactions?pageSize=50')).json.items as unknown[]).length).toBe(0);
    expect((await c.post(`/api/imports/${id}/uncommit`, {})).json.code).toBe('NOTHING_TO_UNDO');
    // And it can be booked again.
    expect((await c.post(`/api/imports/${id}/commit`, {})).status).toBe(200);
  });

  it('progress keeps the lease and shows on the page; history carries no accounts', async () => {
    const c = await signedIn();
    const f = await fixtures(c);
    await c.post('/api/transactions', { type: 'expense', accountId: f.accountId, amount: 500, occurredAt: '2026-09-01', counterparty: 'Starbucks', categoryId: f.expenseCat });
    const token = await makeToken(c);
    const id = await queuedBatch(c);
    const job = (await agent(token, 'POST', '/api/agent/claim')).json as AgentJobDto;
    expect(job.context.history[0]).toEqual({ counterparty: 'Starbucks', categoryId: f.expenseCat, count: 1 });

    t.advance(14 * 60_000);
    expect((await agent(token, 'POST', `/api/agent/jobs/${id}/progress`, { attempt: job.attempt, done: 6, total: 40 })).status).toBe(200);
    expect((await c.get(`/api/imports/${id}`)).json).toMatchObject({ status: 'working', progress: { done: 6, total: 40 }, notes: null });
    // 14 more minutes: past the original lease, but the heartbeat renewed it.
    t.advance(14 * 60_000);
    expect((await agent(token, 'POST', '/api/agent/claim')).status).toBe(204);
    expect((await agent(token, 'POST', `/api/agent/jobs/${id}/progress`, { attempt: job.attempt + 1, done: 1, total: 2 })).status).toBe(409);
    await agent(token, 'POST', `/api/agent/jobs/${id}/result`, { attempt: job.attempt, rows: [row({ accountId: f.accountId })], notes: '好了' });
    expect((await c.get(`/api/imports/${id}`)).json).toMatchObject({ status: 'review', progress: null, notes: '好了' });
  });
});
