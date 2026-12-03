import { and, asc, count, desc, eq, gte, inArray, isNotNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  agentFailSchema,
  agentResultSchema,
  currencyDecimals,
  IMPORT_MAX_IMAGES,
  agentProgressSchema,
  importCommitSchema,
  importUncommitSchema,
  importCreateSchema,
  importImageSchema,
  importRowProblems,
  importRowSchema,
  importRowsSchema,
  importRowToInput,
  importSubmitSchema,
  isMoveType,
  isIsoDate,
  toMinor,
  transactionSchema,
  type AgentContextDto,
  type AgentJobDto,
  type AgentRow,
  type ImportBatchDto,
  type ImportBatchSummaryDto,
  type ImportCommitErrorDto,
  type ImportListDto,
  type ImportRow,
  type ImportRowDto,
} from '@z-ui/shared';
import { requireToken } from '../auth/apitoken.ts';
import type { DB } from '../db/client.ts';
import { apiTokens, billOccurrences, creditStatements, importBatches, importImages, institutions, transactions, transactionTags } from '../db/schema.ts';
import type { AppBindings, Deps } from '../env.ts';
import { audit } from '../lib/audit.ts';
import { pairsOf, recalcOps } from '../lib/balances.ts';
import { chunkIds, chunkRows, inChunks } from '../lib/chunks.ts';
import { body, fail, notFound } from '../lib/http.ts';
import { newId } from '../lib/id.ts';
import { runBatch } from '../lib/ledger.ts';
import { cachedLookups, legRows, planLegs, type TxRow } from './transactions.ts';

type C = Context<AppBindings>;
type BatchRow = typeof importBatches.$inferSelect;

/** Screenshots of a batch nobody touched for this long are deleted (the draft rows stay). */
export const IMPORT_IMAGE_TTL_MS = 30 * 86_400_000;

/**
 * Daily: delete the screenshots of batches untouched for 30 days. Images are the bulk of an
 * import (a few hundred KB each, in D1), and a booked batch already lost its images on commit.
 */
export async function pruneImportImages(deps: Deps) {
  const { db, now } = deps;
  const stale = db.select({ id: importBatches.id }).from(importBatches).where(lt(importBatches.updatedAt, now() - IMPORT_IMAGE_TTL_MS));
  await db.delete(importImages).where(inArray(importImages.batchId, stale));
}

/** A runner that claimed a job and went quiet loses it after this long. */
export const IMPORT_LEASE_MS = 15 * 60_000;

// ------------------------------------------------------------------ helpers

function parseRows(raw: unknown[]): ImportRow[] {
  const out: ImportRow[] = [];
  for (const r of raw) {
    const p = importRowSchema.safeParse(r);
    if (p.success) out.push(p.data);
  }
  return out;
}

async function ownBatch(db: DB, userId: string, id: string): Promise<BatchRow> {
  const [b] = await db.select().from(importBatches).where(and(eq(importBatches.id, id), eq(importBatches.userId, userId)));
  return b ?? notFound('import');
}

function imagesMeta(db: DB, batchId: string) {
  return db
    .select({ id: importImages.id, mime: importImages.mime, size: importImages.size })
    .from(importImages)
    .where(eq(importImages.batchId, batchId))
    .orderBy(asc(importImages.idx));
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function imageResponse(img: { mime: string; data: string }) {
  return new Response(decodeBase64(img.data), {
    headers: { 'content-type': img.mime, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' },
  });
}

const normKey = (s: string | null) => (s ?? '').toLowerCase().replace(/\s+/g, '');

/** Flag rows that match a booked transaction, or an earlier row of the batch (overlapping screenshots). */
async function withDuplicates(db: DB, userId: string, rows: ImportRow[]): Promise<ImportRowDto[]> {
  const open = rows.filter((r) => !r.transactionId && r.occurredAt && r.accountId && r.amount);
  const dates = open.map((r) => r.occurredAt!).sort();
  const existing =
    dates.length === 0
      ? []
      : await db
          .select({ id: transactions.id, accountId: transactions.accountId, amount: transactions.amount, occurredAt: transactions.occurredAt })
          .from(transactions)
          .where(
            and(
              eq(transactions.userId, userId),
              gte(transactions.occurredAt, dates[0]!),
              lte(transactions.occurredAt, dates.at(-1)!),
              ne(transactions.type, 'trade'),
            ),
          )
          .limit(5000);
  // Rows booked from this batch are the batch's own transactions, not duplicates.
  const own = new Set(rows.map((r) => r.transactionId).filter(Boolean));
  const seen = new Map<string, string>();
  return rows.map((r) => {
    let duplicateOf: string | null = null;
    let duplicateRow: string | null = null;
    if (!r.transactionId && r.occurredAt && r.accountId && r.amount) {
      const hit = existing.find(
        (t) => !own.has(t.id) && t.accountId === r.accountId && t.occurredAt === r.occurredAt && Math.abs(t.amount) === r.amount,
      );
      duplicateOf = hit?.id ?? null;
    }
    const amount = r.amount ?? r.originalAmount;
    if (r.occurredAt && amount) {
      const key = `${r.type}|${r.occurredAt}|${amount}|${r.externalId ?? normKey(r.counterparty)}`;
      duplicateRow = seen.get(key) ?? null;
      if (!duplicateRow) seen.set(key, r.id);
    }
    return { ...r, duplicateOf, duplicateRow };
  });
}

/** While a job runs, `notes` holds its progress ("@progress 8/40"); Codex's summary replaces it. */
const PROGRESS = /^@progress (\d+)\/(\d+)$/;

async function batchDto(db: DB, b: BatchRow): Promise<ImportBatchDto> {
  const [images, rows] = await Promise.all([imagesMeta(db, b.id), withDuplicates(db, b.userId, parseRows(b.rows))]);
  const p = b.notes ? PROGRESS.exec(b.notes) : null;
  return {
    id: b.id,
    title: b.title,
    status: b.status,
    attempt: b.attempt,
    instructions: b.instructions,
    feedback: b.feedback,
    reworkRowIds: b.reworkRowIds,
    notes: p ? null : b.notes,
    progress: p && b.status === 'working' ? { done: Number(p[1]), total: Number(p[2]) } : null,
    error: b.error,
    claimedAt: b.claimedAt,
    committedAt: b.committedAt,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
    images,
    rows,
  };
}

/** The error message planLegs / fail() put in an HTTPException. */
async function errorOf(e: unknown): Promise<{ error: string; code?: string }> {
  if (e instanceof HTTPException) {
    const j = (await e
      .getResponse()
      .json()
      .catch(() => ({}))) as { error?: string; code?: string };
    return { error: j.error ?? e.message, code: j.code };
  }
  throw e;
}

// ------------------------------------------------------------------ agent: context & normalising

async function agentContext(c: C) {
  const { db, config, now } = c.var.deps;
  const userId = c.var.user.id;
  const cfg = config.get();
  const [lk, insts, history] = await Promise.all([
    cachedLookups(db, userId),
    db.select({ id: institutions.id, name: institutions.name }).from(institutions).where(eq(institutions.userId, userId)),
    db
      .select({ counterparty: transactions.counterparty, categoryId: transactions.categoryId, n: count() })
      .from(transactions)
      .where(
        and(
          eq(transactions.userId, userId),
          isNotNull(transactions.counterparty),
          ne(transactions.counterparty, ''),
          inArray(transactions.type, ['income', 'expense']),
        ),
      )
      .groupBy(transactions.counterparty, transactions.categoryId)
      .orderBy(desc(count()))
      .limit(200),
  ]);
  const instName = new Map(insts.map((i) => [i.id, i.name]));
  const catName = new Map(lk.categories.map((x) => [x.id, x]));
  const path = (id: string) => {
    const cat = catName.get(id)!;
    const parent = cat.parentId ? catName.get(cat.parentId) : undefined;
    return parent ? `${parent.name} / ${cat.name}` : cat.name;
  };
  const d = new Date(now());
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const ctx: AgentContextDto = {
    today,
    defaultCurrency: cfg.app.defaultCurrency,
    currencies: cfg.currencies.map((x) => ({ code: x.code, decimals: x.decimals })),
    accounts: lk.accounts
      .filter((a) => !a.archived)
      .map((a) => ({
        id: a.id,
        name: a.name,
        institution: instName.get(a.institutionId) ?? '',
        type: a.type,
        currencies: lk.held.get(a.id) ?? [a.currency],
        cards: lk.cards
          .filter((k) => k.accountId === a.id && !k.archived && k.status !== 'closed')
          .map((k) => ({ id: k.id, name: k.nickname ?? k.brand, last4: k.last4, virtual: k.form === 'virtual' })),
        defaultCategoryId: a.txDefaults?.categoryId ?? null,
      })),
    categories: lk.categories.filter((x) => !x.archived).map((x) => ({ id: x.id, kind: x.kind, name: path(x.id) })),
    tags: lk.tags,
    history: history.map((h) => ({ counterparty: h.counterparty!, categoryId: h.categoryId, count: h.n })),
  };
  return { ctx, lk };
}

type Lk = Awaited<ReturnType<typeof cachedLookups>>;

/**
 * Turn Codex's rows into draft rows: every id is checked against the user's own data and
 * amounts become minor units. Anything unusable is dropped with an "@code" issue the page
 * translates — Codex can make a draft wrong, never invalid or someone else's.
 */
export function normalizeAgentRows(input: AgentRow[], lk: Lk, defaultCurrency: string, decimals: (code: string) => number, enabled: Set<string>): ImportRow[] {
  const accMap = new Map(lk.accounts.map((a) => [a.id, a]));
  const cardMap = new Map(lk.cards.map((k) => [k.id, k]));
  const catMap = new Map(lk.categories.map((x) => [x.id, x]));
  const tagSet = new Set(lk.tags.map((t) => t.id));
  const money = (s: string | null, cur: string, issues: string[]) => {
    if (!s) return null;
    const n = toMinor(s.replace(/[^\d.,\-+]/g, ''), decimals(cur));
    if (n === null || n === 0) {
      issues.push('@badAmount');
      return null;
    }
    return Math.abs(n);
  };
  const currencyOf = (s: string | null, issues: string[]) => {
    const code = s?.toUpperCase() ?? null;
    if (code && !enabled.has(code)) {
      issues.push('@unknownCurrency');
      return null;
    }
    return code;
  };

  return input.map((r) => {
    const issues = (r.issues ?? []).map((x) => x.slice(0, 300)).slice(0, 6);
    const type = r.type;
    const moves = isMoveType(type);
    let accountId = r.accountId && accMap.has(r.accountId) ? r.accountId : null;
    if (r.accountId && !accountId) issues.push('@unknownAccount');
    let cardId = r.cardId && cardMap.has(r.cardId) ? r.cardId : null;
    if (r.cardId && !cardId) issues.push('@unknownCard');
    // A repayment names the credit card being paid: that is the destination, not the payer.
    let repayTo: string | null = null;
    if (cardId && type === 'repay') {
      const cardAcc = cardMap.get(cardId)!.accountId;
      if (cardAcc !== accountId) repayTo = cardAcc;
      cardId = null;
    }
    if (cardId && type === 'transfer') cardId = null;
    if (cardId) {
      const card = cardMap.get(cardId)!;
      if (!accountId) accountId = card.accountId;
      else if (card.accountId !== accountId) {
        issues.push('@cardAccount');
        cardId = null;
      }
    }
    const acc = accountId ? accMap.get(accountId)! : null;
    const held = acc ? (lk.held.get(acc.id) ?? [acc.currency]) : null;

    let currency = currencyOf(r.currency, issues);
    let originalCurrency = currencyOf(r.originalCurrency, issues);
    let amountText = r.amount;
    let originalText = r.originalAmount;
    // A charge in a currency the account doesn't hold is a foreign-currency charge.
    if (held && currency && !held.includes(currency) && !moves) {
      if (!originalCurrency) {
        originalCurrency = currency;
        originalText = amountText;
        amountText = null;
      } else issues.push('@currencyNotHeld');
      currency = null;
    } else if (held && currency && !held.includes(currency)) {
      issues.push('@currencyNotHeld');
      currency = null;
    }
    if (acc && currency === acc.currency) currency = null;
    const bookedIn = currency ?? acc?.currency ?? defaultCurrency;
    const amount = money(amountText, bookedIn, issues);
    const originalAmount = originalCurrency ? money(originalText, originalCurrency, issues) : null;
    if (!originalAmount) originalCurrency = null;

    let toAccountId: string | null = null;
    let toAmount: number | null = null;
    if (moves) {
      toAccountId = r.toAccountId && accMap.has(r.toAccountId) ? r.toAccountId : repayTo;
      if (r.toAccountId && !accMap.has(r.toAccountId)) issues.push('@unknownAccount');
      const to = toAccountId ? accMap.get(toAccountId)! : null;
      if (type === 'repay' && to && to.type !== 'credit') issues.push('@notCredit');
      if (to && to.currency !== bookedIn) toAmount = money(r.toAmount, to.currency, issues);
    }

    let categoryId = r.categoryId && catMap.has(r.categoryId) ? r.categoryId : null;
    if (r.categoryId && !categoryId) issues.push('@unknownCategory');
    if (categoryId && type === 'repay') categoryId = null;
    if (categoryId && !moves && catMap.get(categoryId)!.kind !== type) {
      issues.push('@categoryKind');
      categoryId = null;
    }
    // The account's defaults fill what the screenshot didn't say (as on the manual form).
    const defaults = acc?.txDefaults;
    if (!categoryId && !moves && defaults?.categoryId && catMap.get(defaults.categoryId)?.kind === type) {
      categoryId = defaults.categoryId;
    }
    let tagIds = [...new Set((r.tagIds ?? []).filter((t) => tagSet.has(t)))];
    if ((r.tagIds ?? []).length !== tagIds.length) issues.push('@unknownTag');
    if (tagIds.length === 0 && defaults?.tagIds?.length) tagIds = defaults.tagIds.filter((t) => tagSet.has(t));

    let occurredAt = r.date && isIsoDate(r.date) ? r.date : null;
    if (r.date && !occurredAt) issues.push('@badDate');

    return importRowSchema.parse({
      id: newId(),
      include: true,
      type,
      occurredAt,
      amount,
      currency,
      originalAmount,
      originalCurrency,
      accountId,
      cardId,
      toAccountId,
      toAmount,
      toCurrency: null,
      categoryId,
      tagIds: tagIds.slice(0, 20),
      counterparty: r.counterparty,
      // Notes are the user's: Codex never writes one.
      note: null,
      image: r.image != null && r.image >= 0 && r.image <= IMPORT_MAX_IMAGES ? r.image : null,
      externalId: r.externalId,
      accountHint: r.accountHint,
      confidence: r.confidence ?? null,
      issues: [...new Set(issues)].slice(0, 10),
      transactionId: null,
    });
  });
}

/**
 * Put a runner's rows into the draft. Booked rows are never touched. A rework of some rows
 * replaces just those (in place; one returned with an unknown ref is added at the end); a full
 * pass replaces every unbooked row.
 */
export function mergeRows(current: ImportRow[], fresh: { row: ImportRow; ref: string | null }[], reworkIds: string[] | null): ImportRow[] {
  const booked = new Set(current.filter((r) => r.transactionId).map((r) => r.id));
  const usable = fresh.filter((f) => !(f.ref && booked.has(f.ref)));
  if (!reworkIds?.length) return [...current.filter((r) => r.transactionId), ...usable.map((f) => f.row)];
  const redo = new Set(reworkIds.filter((id) => !booked.has(id)));
  const before = new Map(current.map((r) => [r.id, r]));
  const byRef = new Map<string, ImportRow[]>();
  const extra: ImportRow[] = [];
  for (const f of usable) {
    // A reworked row keeps the note the user wrote on it.
    if (f.ref && redo.has(f.ref)) byRef.set(f.ref, [...(byRef.get(f.ref) ?? []), { ...f.row, id: byRef.has(f.ref) ? f.row.id : f.ref, note: before.get(f.ref)!.note }]);
    else extra.push(f.row);
  }
  // A reworked row Codex left out is kept as it was (never silently deleted).
  return [...current.flatMap((r) => (redo.has(r.id) && byRef.has(r.id) ? byRef.get(r.id)! : [r])), ...extra];
}

/** Oldest first; rows without a date go last; the same day keeps Codex's order (stable sort). */
export function byDate(rows: ImportRow[]): ImportRow[] {
  return [...rows].sort((a, b) => (a.occurredAt ?? '9999').localeCompare(b.occurredAt ?? '9999'));
}

// ------------------------------------------------------------------ browser routes

export const importRoutes = new Hono<AppBindings>()
  .get('/', async (c) => {
    const { db } = c.var.deps;
    const userId = c.var.user.id;
    const [batches, imgCounts, [seen]] = await Promise.all([
      db.select().from(importBatches).where(eq(importBatches.userId, userId)).orderBy(desc(importBatches.createdAt)).limit(100),
      db.select({ batchId: importImages.batchId, n: count() }).from(importImages).where(eq(importImages.userId, userId)).groupBy(importImages.batchId),
      db
        .select({ t: sql<number | null>`max(${apiTokens.lastUsedAt})` })
        .from(apiTokens)
        .where(and(eq(apiTokens.userId, userId), sql`${apiTokens.scopes} like '%"import"%'`)),
    ]);
    const imgs = new Map(imgCounts.map((r) => [r.batchId, r.n]));
    const items: ImportBatchSummaryDto[] = batches.map((b) => {
      const rows = parseRows(b.rows);
      return {
        id: b.id,
        title: b.title,
        status: b.status,
        attempt: b.attempt,
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
        rowCount: rows.length,
        bookedCount: rows.filter((r) => r.transactionId).length,
        imageCount: imgs.get(b.id) ?? 0,
      };
    });
    return c.json({ items, agentSeenAt: seen?.t ?? null } satisfies ImportListDto);
  })

  .post('/', async (c) => {
    const input = await body(c, importCreateSchema);
    const { db, now } = c.var.deps;
    const t = now();
    const d = new Date(t);
    const row = {
      id: newId(t),
      userId: c.var.user.id,
      title: input.title || `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
      status: 'draft' as const,
      instructions: input.instructions || null,
      feedback: null,
      reworkRowIds: null,
      rows: [],
      notes: null,
      error: null,
      attempt: 0,
      claimedAt: null,
      committedAt: null,
      createdAt: t,
      updatedAt: t,
    };
    await db.insert(importBatches).values(row);
    return c.json(await batchDto(db, row), 201);
  })

  .get('/:id', async (c) => {
    const { db } = c.var.deps;
    return c.json(await batchDto(db, await ownBatch(db, c.var.user.id, c.req.param('id'))));
  })

  .patch('/:id', async (c) => {
    const input = await body(c, importCreateSchema);
    const { db, now } = c.var.deps;
    const b = await ownBatch(db, c.var.user.id, c.req.param('id'));
    await db
      .update(importBatches)
      .set({ title: input.title || b.title, instructions: input.instructions === undefined ? b.instructions : input.instructions || null, updatedAt: now() })
      .where(eq(importBatches.id, b.id));
    return c.json({ ok: true });
  })

  .post('/:id/images', async (c) => {
    const input = await body(c, importImageSchema);
    const { db, now } = c.var.deps;
    const b = await ownBatch(db, c.var.user.id, c.req.param('id'));
    if (b.status === 'queued' || b.status === 'working') fail(409, 'Codex is reading this batch', 'IMPORT_BUSY');
    const [n] = await db.select({ n: count(), max: sql<number | null>`max(${importImages.idx})` }).from(importImages).where(eq(importImages.batchId, b.id));
    if ((n?.n ?? 0) >= IMPORT_MAX_IMAGES) fail(400, `at most ${IMPORT_MAX_IMAGES} images`, 'LIMIT');
    const size = Math.floor((input.data.length * 3) / 4) - (input.data.endsWith('==') ? 2 : input.data.endsWith('=') ? 1 : 0);
    const t = now();
    const row = { id: newId(t), batchId: b.id, userId: b.userId, idx: (n?.max ?? -1) + 1, mime: input.mime, data: input.data, size, createdAt: t };
    await runBatch(db, [db.insert(importImages).values(row), db.update(importBatches).set({ updatedAt: t }).where(eq(importBatches.id, b.id))]);
    return c.json({ id: row.id, mime: row.mime, size }, 201);
  })

  .get('/:id/images/:imageId', async (c) => {
    const { db } = c.var.deps;
    const [img] = await db
      .select({ mime: importImages.mime, data: importImages.data })
      .from(importImages)
      .where(and(eq(importImages.id, c.req.param('imageId')), eq(importImages.batchId, c.req.param('id')), eq(importImages.userId, c.var.user.id)));
    if (!img) notFound('image');
    return imageResponse(img);
  })

  .delete('/:id/images/:imageId', async (c) => {
    const { db, now } = c.var.deps;
    const b = await ownBatch(db, c.var.user.id, c.req.param('id'));
    if (b.status === 'queued' || b.status === 'working') fail(409, 'Codex is reading this batch', 'IMPORT_BUSY');
    await runBatch(db, [
      db.delete(importImages).where(and(eq(importImages.id, c.req.param('imageId')), eq(importImages.batchId, b.id))),
      db.update(importBatches).set({ updatedAt: now() }).where(eq(importBatches.id, b.id)),
    ]);
    return c.json({ ok: true });
  })

  /** Save the user's edits. Booked rows stay as they were booked. */
  .put('/:id/rows', async (c) => {
    const input = await body(c, importRowsSchema);
    const { db, now } = c.var.deps;
    const b = await ownBatch(db, c.var.user.id, c.req.param('id'));
    if (b.status === 'working') fail(409, 'Codex is reading this batch', 'IMPORT_BUSY');
    const stored = parseRows(b.rows);
    const booked = new Map(stored.filter((r) => r.transactionId).map((r) => [r.id, r]));
    const ids = new Set<string>();
    const rows: ImportRow[] = [];
    for (const r of input.rows) {
      if (ids.has(r.id)) fail(400, 'duplicate row id', 'VALIDATION');
      ids.add(r.id);
      // transactionId comes only from the server.
      rows.push(booked.get(r.id) ?? { ...r, transactionId: null });
    }
    for (const r of booked.values()) if (!ids.has(r.id)) rows.push(r);
    const status = b.status === 'draft' && rows.length ? 'review' : b.status;
    await db.update(importBatches).set({ rows, status, updatedAt: now() }).where(eq(importBatches.id, b.id));
    return c.json(await batchDto(db, { ...b, rows, status }));
  })

  /** Hand the batch to Codex: the first read, or a rework (optionally of some rows) with feedback. */
  .post('/:id/submit', async (c) => {
    const input = await body(c, importSubmitSchema);
    const { db, now } = c.var.deps;
    const b = await ownBatch(db, c.var.user.id, c.req.param('id'));
    if (b.status === 'working') fail(409, 'Codex is reading this batch', 'IMPORT_BUSY');
    const [n] = await db.select({ n: count() }).from(importImages).where(eq(importImages.batchId, b.id));
    if (!n?.n) fail(400, 'upload at least one image', 'NO_IMAGES');
    const known = new Set(parseRows(b.rows).map((r) => r.id));
    const rowIds = input.rowIds?.filter((id) => known.has(id)) ?? [];
    const set = { status: 'queued' as const, feedback: input.feedback || null, reworkRowIds: rowIds.length ? rowIds : null, error: null, claimedAt: null, updatedAt: now() };
    await db.update(importBatches).set(set).where(eq(importBatches.id, b.id));
    return c.json(await batchDto(db, { ...b, ...set }));
  })

  /** Take a queued batch back (e.g. the runner isn't running). */
  .post('/:id/cancel', async (c) => {
    const { db, now } = c.var.deps;
    const b = await ownBatch(db, c.var.user.id, c.req.param('id'));
    if (b.status !== 'queued' && b.status !== 'working') return c.json(await batchDto(db, b));
    const set = { status: parseRows(b.rows).length ? ('review' as const) : ('draft' as const), claimedAt: null, updatedAt: now() };
    await db.update(importBatches).set(set).where(eq(importBatches.id, b.id));
    return c.json(await batchDto(db, { ...b, ...set }));
  })

  /**
   * Book the ticked rows, all or nothing: every row is checked exactly like the transaction
   * form; if any fails, nothing is written and the errors come back per row.
   */
  .post('/:id/commit', async (c) => {
    const input = await body(c, importCommitSchema);
    const { db, now } = c.var.deps;
    const userId = c.var.user.id;
    const b = await ownBatch(db, userId, c.req.param('id'));
    if (b.status === 'queued' || b.status === 'working') fail(409, 'Codex is reading this batch', 'IMPORT_BUSY');
    const rows = parseRows(b.rows);
    const wanted = input.rowIds ? new Set(input.rowIds) : null;
    const targets = rows.filter((r) => r.include && !r.transactionId && (!wanted || wanted.has(r.id)));
    if (targets.length === 0) fail(400, 'no rows to book', 'NOTHING_TO_BOOK');

    const lk = await cachedLookups(db, userId);
    const tagSet = new Set(lk.tags.map((t) => t.id));
    // Repayments are linked to a statement, as the 信用卡还款 page does.
    const statements = targets.some((r) => r.type === 'repay')
      ? await db.select().from(creditStatements).where(eq(creditStatements.userId, userId)).orderBy(desc(creditStatements.statementDate)).limit(2000)
      : [];
    const errors: ImportCommitErrorDto[] = [];
    const planned: { row: ImportRow; legs: Awaited<ReturnType<typeof planLegs>>; tagIds: string[]; statementId: string | null }[] = [];
    for (const row of targets) {
      const problems = importRowProblems(row);
      if (problems.length) {
        errors.push({ rowId: row.id, error: `missing: ${problems.join(', ')}`, code: 'INCOMPLETE' });
        continue;
      }
      const parsed = transactionSchema.safeParse(importRowToInput(row));
      if (!parsed.success) {
        errors.push({ rowId: row.id, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'VALIDATION' });
        continue;
      }
      const tagIds = [...new Set(parsed.data.tagIds ?? [])];
      if (tagIds.some((t) => !tagSet.has(t))) {
        errors.push({ rowId: row.id, error: 'tag not found', code: 'NOT_FOUND' });
        continue;
      }
      let statementId: string | null = null;
      if (row.type === 'repay' && parsed.data.type === 'transfer') {
        const to = lk.accounts.find((a) => a.id === row.toAccountId);
        if (to?.type !== 'credit') {
          errors.push({ rowId: row.id, error: 'not a credit account', code: 'NOT_CREDIT' });
          continue;
        }
        const cardIds = new Set(lk.cards.filter((k) => k.accountId === to.id).map((k) => k.id));
        const st = row.statementId
          ? statements.find((s) => s.id === row.statementId && cardIds.has(s.cardId))
          : statements.find((s) => cardIds.has(s.cardId) && s.statementDate <= row.occurredAt!);
        if (row.statementId && !st) {
          errors.push({ rowId: row.id, error: 'statement not found', code: 'NOT_FOUND' });
          continue;
        }
        if (st) {
          statementId = st.id;
          if (!parsed.data.toCurrency && st.currency) parsed.data.toCurrency = st.currency;
        }
      }
      try {
        planned.push({ row, legs: await planLegs(c, parsed.data, {}, [], lk.look), tagIds, statementId });
      } catch (e) {
        errors.push({ rowId: row.id, ...(await errorOf(e)) });
      }
    }
    if (errors.length) fail(400, `${errors.length} row(s) cannot be booked`, 'IMPORT_INVALID', errors);

    const t = now();
    const txRows: TxRow[] = [];
    const tagValues: { transactionId: string; tagId: string }[] = [];
    const bookedAs = new Map<string, string>();
    for (const p of planned) {
      const legsRows = legRows(userId, p.legs, t, p.statementId ? { statementId: p.statementId, statementLeg: 'to' } : {});
      txRows.push(...legsRows);
      for (const r of legsRows) for (const tagId of p.tagIds) tagValues.push({ transactionId: r.id, tagId });
      bookedAs.set(p.row.id, legsRows[0]!.id);
    }
    const nextRows = rows.map((r) => (bookedAs.has(r.id) ? { ...r, transactionId: bookedAs.get(r.id)! } : r));
    const allDone = nextRows.every((r) => !r.include || r.transactionId);
    const ops: BatchItem<'sqlite'>[] = [
      ...chunkRows(txRows).map((part) => db.insert(transactions).values(part)),
      ...chunkRows(tagValues).map((part) => db.insert(transactionTags).values(part)),
      ...recalcOps(db, pairsOf(txRows)),
      db
        .update(importBatches)
        .set({ rows: nextRows, status: allDone ? 'done' : 'review', committedAt: t, updatedAt: t })
        .where(eq(importBatches.id, b.id)),
      // Everything is booked: the screenshots have done their job (they are the bulk of D1 use).
      ...(allDone ? [db.delete(importImages).where(eq(importImages.batchId, b.id))] : []),
    ];
    await runBatch(db, ops);
    await audit(c, 'import.commit', { batch: b.id, rows: planned.length, transactions: txRows.length });
    return c.json({ booked: planned.length, transactions: txRows.length, batch: await batchDto(db, { ...b, rows: nextRows, status: allDone ? 'done' : 'review', committedAt: t, updatedAt: t }) });
  })

  /**
   * Undo booking: delete the transactions this batch wrote (a transfer's both legs and its fee
   * included) and turn the rows back into drafts. Transactions already deleted by hand are skipped.
   */
  .post('/:id/uncommit', async (c) => {
    const input = await body(c, importUncommitSchema);
    const { db, now } = c.var.deps;
    const userId = c.var.user.id;
    const b = await ownBatch(db, userId, c.req.param('id'));
    if (b.status === 'queued' || b.status === 'working') fail(409, 'Codex is reading this batch', 'IMPORT_BUSY');
    const rows = parseRows(b.rows);
    const wanted = input.rowIds ? new Set(input.rowIds) : null;
    const undo = rows.filter((r) => r.transactionId && (!wanted || wanted.has(r.id)));
    if (undo.length === 0) fail(400, 'nothing booked to undo', 'NOTHING_TO_UNDO');
    const firstLegs = await inChunks(
      undo.map((r) => r.transactionId!),
      (part) => db.select().from(transactions).where(and(eq(transactions.userId, userId), inArray(transactions.id, part))),
    );
    if (firstLegs.some((l) => l.type === 'trade')) fail(409, 'delete stock trades on the investments page', 'TRADE_TX');
    const groups = [...new Set(firstLegs.map((l) => l.transferGroupId ?? l.feeOf).filter((g): g is string => !!g))];
    const grouped = await inChunks(groups, (part) =>
      db
        .select()
        .from(transactions)
        .where(and(eq(transactions.userId, userId), or(inArray(transactions.transferGroupId, part), inArray(transactions.feeOf, part)))),
      40,
    );
    const legs = [...new Map([...firstLegs, ...grouped].map((l) => [l.id, l])).values()];
    const ids = legs.map((l) => l.id);
    const undone = new Set(undo.map((r) => r.id));
    const nextRows = rows.map((r) => (undone.has(r.id) ? { ...r, transactionId: null } : r));
    const t = now();
    const status = nextRows.length ? ('review' as const) : ('draft' as const);
    await runBatch(db, [
      ...chunkIds(ids).map((part) => db.update(billOccurrences).set({ status: 'pending', transactionId: null, updatedAt: t }).where(inArray(billOccurrences.transactionId, part))),
      ...chunkIds(ids).map((part) => db.delete(transactionTags).where(inArray(transactionTags.transactionId, part))),
      ...chunkIds(ids).map((part) => db.delete(transactions).where(and(eq(transactions.userId, userId), inArray(transactions.id, part)))),
      ...recalcOps(db, pairsOf(legs)),
      db.update(importBatches).set({ rows: nextRows, status, committedAt: null, updatedAt: t }).where(eq(importBatches.id, b.id)),
    ]);
    await audit(c, 'import.uncommit', { batch: b.id, rows: undo.length, transactions: ids.length });
    return c.json({ undone: undo.length, transactions: ids.length, batch: await batchDto(db, { ...b, rows: nextRows, status, committedAt: null, updatedAt: t }) });
  })

  .delete('/:id', async (c) => {
    const { db } = c.var.deps;
    const b = await ownBatch(db, c.var.user.id, c.req.param('id'));
    // Booked transactions stay; only the draft and its images go.
    await runBatch(db, [db.delete(importImages).where(eq(importImages.batchId, b.id)), db.delete(importBatches).where(eq(importBatches.id, b.id))]);
    return c.json({ ok: true });
  });

// ------------------------------------------------------------------ agent routes (API token)

/**
 * For the Codex runner, with an API token of scope "import". It can claim jobs, read their
 * images and the context needed to fill the form, and write draft rows. Nothing here reads
 * balances or card numbers, and nothing books a transaction: that stays with the signed-in user.
 */
export const agentRoutes = new Hono<AppBindings>()
  .use('*', requireToken('import'))

  .post('/claim', async (c) => {
    const { db, now } = c.var.deps;
    const userId = c.var.user.id;
    const t = now();
    const [next] = await db
      .select({ id: importBatches.id })
      .from(importBatches)
      .where(
        and(
          eq(importBatches.userId, userId),
          or(eq(importBatches.status, 'queued'), and(eq(importBatches.status, 'working'), lt(importBatches.claimedAt, t - IMPORT_LEASE_MS))),
        ),
      )
      .orderBy(asc(importBatches.updatedAt))
      .limit(1);
    if (!next) return c.body(null, 204);
    // Conditional, so two runners never get the same job.
    const [b] = await db
      .update(importBatches)
      .set({ status: 'working', claimedAt: t, attempt: sql`${importBatches.attempt} + 1`, notes: null, updatedAt: t })
      .where(
        and(
          eq(importBatches.id, next.id),
          or(eq(importBatches.status, 'queued'), and(eq(importBatches.status, 'working'), lt(importBatches.claimedAt, t - IMPORT_LEASE_MS))),
        ),
      )
      .returning();
    if (!b) return c.body(null, 204);
    const [images, { ctx }] = await Promise.all([imagesMeta(db, b.id), agentContext(c)]);
    const job: AgentJobDto = {
      id: b.id,
      attempt: b.attempt,
      title: b.title,
      instructions: b.instructions,
      feedback: b.feedback,
      reworkRowIds: b.reworkRowIds,
      rows: parseRows(b.rows),
      images,
      context: ctx,
    };
    return c.json(job);
  })

  .get('/jobs/:id/images/:imageId', async (c) => {
    const { db } = c.var.deps;
    const [img] = await db
      .select({ mime: importImages.mime, data: importImages.data })
      .from(importImages)
      .innerJoin(importBatches, eq(importBatches.id, importImages.batchId))
      .where(
        and(
          eq(importImages.id, c.req.param('imageId')),
          eq(importImages.batchId, c.req.param('id')),
          eq(importBatches.userId, c.var.user.id),
          // Only images of a job the runner is working on.
          eq(importBatches.status, 'working'),
        ),
      );
    if (!img) notFound('image');
    return imageResponse(img);
  })

  .post('/jobs/:id/progress', async (c) => {
    const input = await body(c, agentProgressSchema);
    const { db, now } = c.var.deps;
    const b = await ownBatch(db, c.var.user.id, c.req.param('id'));
    if (b.status !== 'working' || b.attempt !== input.attempt) fail(409, 'this job is no longer yours (cancelled or re-queued)', 'STALE_JOB');
    const t = now();
    await db
      .update(importBatches)
      .set({ claimedAt: t, notes: `@progress ${Math.min(input.done, input.total)}/${input.total}`, updatedAt: t })
      .where(and(eq(importBatches.id, b.id), eq(importBatches.attempt, input.attempt)));
    return c.json({ ok: true });
  })

  .post('/jobs/:id/result', async (c) => {
    const input = await body(c, agentResultSchema);
    const { db, now, config } = c.var.deps;
    const userId = c.var.user.id;
    const b = await ownBatch(db, userId, c.req.param('id'));
    if (b.status !== 'working' || b.attempt !== input.attempt) fail(409, 'this job is no longer yours (cancelled or re-queued)', 'STALE_JOB');
    const cfg = config.get();
    const lk = await cachedLookups(db, userId);
    const fresh = normalizeAgentRows(
      input.rows,
      lk,
      cfg.app.defaultCurrency,
      (code) => currencyDecimals(cfg, code),
      new Set(cfg.currencies.map((x) => x.code)),
    );
    const rows = byDate(mergeRows(
      parseRows(b.rows),
      fresh.map((row, i) => ({ row, ref: input.rows[i]!.ref ?? null })),
      b.reworkRowIds,
    ));
    const t = now();
    await db
      .update(importBatches)
      .set({ rows, status: 'review', notes: input.notes?.trim() || null, error: null, reworkRowIds: null, claimedAt: null, updatedAt: t })
      .where(and(eq(importBatches.id, b.id), eq(importBatches.attempt, input.attempt)));
    return c.json({ ok: true, rows: rows.length });
  })

  .post('/jobs/:id/fail', async (c) => {
    const input = await body(c, agentFailSchema);
    const { db, now } = c.var.deps;
    const b = await ownBatch(db, c.var.user.id, c.req.param('id'));
    if (b.status !== 'working' || b.attempt !== input.attempt) fail(409, 'this job is no longer yours (cancelled or re-queued)', 'STALE_JOB');
    await db
      .update(importBatches)
      .set({ status: 'failed', error: input.error, claimedAt: null, updatedAt: now() })
      .where(and(eq(importBatches.id, b.id), eq(importBatches.attempt, input.attempt)));
    return c.json({ ok: true });
  });
