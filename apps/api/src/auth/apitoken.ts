import { eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import type { ApiTokenScope } from '@z-ui/shared';
import { apiTokens, users } from '../db/schema.ts';
import type { AppBindings } from '../env.ts';
import { randomToken, sha256Hex } from '../lib/crypto.ts';
import { fail } from '../lib/http.ts';

/**
 * API tokens for scripts, e.g. the Codex import runner on the user's Mac.
 *
 * - The token is shown once; only sha256(token) is stored, like session ids.
 * - A token never stands in for a session: requireAuth reads only the session cookie, and
 *   requireToken is mounted only on /api/agent, whose routes can read import jobs and write
 *   draft rows — not balances, card numbers, settings, or the ledger itself.
 * - Requests carry it in Authorization, which browsers never send on their own, so the
 *   cookie CSRF checks don't apply to these routes (csrfGuard skips /api/agent).
 */

export const TOKEN_PREFIX = 'zui_';
const TOUCH_INTERVAL_MS = 60_000;

export function newApiToken(): string {
  return TOKEN_PREFIX + randomToken(32);
}

export function requireToken(scope: ApiTokenScope): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const auth = c.req.header('authorization') ?? '';
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    const token = m?.[1];
    if (!token || !token.startsWith(TOKEN_PREFIX) || token.length > 100) fail(401, 'API token required', 'UNAUTHENTICATED');
    const { db, now, limiter } = c.var.deps;
    if (limiter && !(await limiter(`token:${c.var.ip ?? 'unknown'}`))) fail(429, 'too many requests', 'RATE_LIMITED');
    const hash = await sha256Hex(token);
    const [hit] = await db
      .select({ token: apiTokens, user: users })
      .from(apiTokens)
      .innerJoin(users, eq(users.id, apiTokens.userId))
      .where(eq(apiTokens.tokenHash, hash))
      .limit(1);
    const t = now();
    if (!hit || (hit.token.expiresAt !== null && t >= hit.token.expiresAt) || hit.user.status !== 'active') {
      fail(401, 'invalid or expired API token', 'UNAUTHENTICATED');
    }
    if (!hit.token.scopes.includes(scope)) fail(403, `token lacks the "${scope}" scope`, 'FORBIDDEN');
    if (hit.token.lastUsedAt === null || t - hit.token.lastUsedAt > TOUCH_INTERVAL_MS) {
      await db.update(apiTokens).set({ lastUsedAt: t }).where(eq(apiTokens.id, hit.token.id));
    }
    c.set('user', hit.user);
    await next();
  };
}
