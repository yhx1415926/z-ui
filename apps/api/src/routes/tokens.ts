import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { apiTokenCreateSchema, type ApiTokenDto, type ApiTokenScope } from '@z-ui/shared';
import { newApiToken } from '../auth/apitoken.ts';
import { requireStepUp } from '../auth/middleware.ts';
import { apiTokens } from '../db/schema.ts';
import type { AppBindings } from '../env.ts';
import { audit } from '../lib/audit.ts';
import { sha256Hex } from '../lib/crypto.ts';
import { body, notFound } from '../lib/http.ts';
import { newId } from '../lib/id.ts';

const MAX_TOKENS = 20;

function toDto(r: typeof apiTokens.$inferSelect): ApiTokenDto {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: r.scopes as ApiTokenScope[],
    createdAt: r.createdAt,
    lastUsedAt: r.lastUsedAt,
    expiresAt: r.expiresAt,
  };
}

/** API tokens for scripts (Security page). Creating one needs a fresh verification. */
export const tokenRoutes = new Hono<AppBindings>()
  .get('/', async (c) => {
    const rows = await c.var.deps.db.select().from(apiTokens).where(eq(apiTokens.userId, c.var.user.id)).orderBy(desc(apiTokens.createdAt));
    return c.json(rows.map(toDto));
  })

  .post('/', requireStepUp, async (c) => {
    const input = await body(c, apiTokenCreateSchema);
    const { db, now } = c.var.deps;
    const existing = await db.select({ id: apiTokens.id }).from(apiTokens).where(eq(apiTokens.userId, c.var.user.id));
    if (existing.length >= MAX_TOKENS) return c.json({ error: `at most ${MAX_TOKENS} tokens`, code: 'LIMIT' }, 400);
    const token = newApiToken();
    const t = now();
    const row = {
      id: newId(t),
      userId: c.var.user.id,
      name: input.name,
      tokenHash: await sha256Hex(token),
      prefix: token.slice(0, 10),
      scopes: [...new Set(input.scopes)],
      createdAt: t,
      lastUsedAt: null,
      expiresAt: input.expiresInDays === null ? null : t + input.expiresInDays * 86_400_000,
    };
    await db.insert(apiTokens).values(row);
    await audit(c, 'token.create', { name: row.name, prefix: row.prefix, scopes: row.scopes });
    // The only time the token itself leaves the server.
    return c.json({ ...toDto(row), token }, 201);
  })

  // Revoking never needs a step-up: taking access away is always safe.
  .delete('/:id', async (c) => {
    const { db } = c.var.deps;
    const r = await db
      .delete(apiTokens)
      .where(and(eq(apiTokens.id, c.req.param('id')), eq(apiTokens.userId, c.var.user.id)))
      .returning({ name: apiTokens.name, prefix: apiTokens.prefix });
    if (!r[0]) notFound('token');
    await audit(c, 'token.revoke', { name: r[0].name, prefix: r[0].prefix });
    return c.json({ ok: true });
  });
