import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { ZodError } from 'zod';
import { db, schema } from '../db/index.js';
import { hashApiKey } from '../crypto/credentials.js';
import { AuthError, MessageGoneError, PermanentError, RetryableError } from '../providers/errors.js';
import { OrgSuspendedError } from '../tenancy/orgs.js';
import { accountAccess } from '../accounts/shares.js';

export async function apiKeyAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const header = req.headers.authorization;
  const key = header?.startsWith('Bearer ') ? header.slice(7) : null;
  if (!key) {
    return reply.code(401).send({ error: 'Missing Authorization: Bearer <api key>' });
  }
  const row = db
    .select()
    .from(schema.apiKeys)
    .where(eq(schema.apiKeys.keyHash, hashApiKey(key)))
    .get();
  if (!row || row.revokedAt) {
    return reply.code(401).send({ error: 'Invalid or revoked API key' });
  }
  db.update(schema.apiKeys)
    .set({ lastUsedAt: Date.now() })
    .where(eq(schema.apiKeys.id, row.id))
    .run();
  const enriched = req as FastifyRequest & { orgId?: string; scopes?: string[] };
  enriched.orgId = row.orgId;
  enriched.scopes = JSON.parse(row.scopes) as string[];
}

// The org the request's API key belongs to (set by apiKeyAuth).
export function orgOf(req: FastifyRequest): string {
  return (req as FastifyRequest & { orgId?: string }).orgId ?? 'org_default';
}

export type ApiScope = 'send' | 'read' | 'accounts' | 'webhooks' | 'export';
export const ALL_SCOPES: ApiScope[] = ['send', 'read', 'accounts', 'webhooks', 'export'];

export function hasScope(scopes: string[] | undefined, scope: ApiScope): boolean {
  return !!scopes && (scopes.includes('*') || scopes.includes(scope));
}

// Per-route guard: replies 403 and returns false when the key lacks the scope.
export function requireScope(
  req: FastifyRequest,
  reply: FastifyReply,
  scope: ApiScope,
): boolean {
  const scopes = (req as FastifyRequest & { scopes?: string[] }).scopes;
  if (hasScope(scopes, scope)) return true;
  void reply.code(403).send({ error: `This API key lacks the "${scope}" permission` });
  return false;
}

// Thrown by loadAccount when a workspace the mailbox is shared with asks for
// something only the owner may do; answered 403.
export class OwnerOnlyError extends Error {
  constructor(message = 'This mailbox is shared with your workspace; only the workspace that owns it can do this') {
    super(message);
  }
}

// Account lookup scoped to the requesting org — cross-tenant ids read as 404.
// `need` = 'own' (default): owner only, a sharee gets OwnerOnlyError (403);
// 'use': the owner or a workspace it is shared with (accounts/shares.ts says
// what sharing covers).
export function loadAccount(accountId: string, req?: FastifyRequest, need: 'own' | 'use' = 'own') {
  const account = db
    .select()
    .from(schema.accounts)
    .where(eq(schema.accounts.id, accountId))
    .get();
  if (!account) return undefined;
  if (!req) return account;
  const access = accountAccess(account, orgOf(req));
  if (!access) return undefined;
  if (access === 'shared' && need === 'own') throw new OwnerOnlyError();
  return account;
}

// Uniform error envelope for API routes, including provider passthrough errors.
export function registerApiErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'Validation failed',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    if (err instanceof OwnerOnlyError) {
      return reply.code(403).send({ error: err.message });
    }
    if (err instanceof OrgSuspendedError) {
      return reply.code(429).send({ error: err.message });
    }
    if (err instanceof AuthError) {
      return reply
        .code(503)
        .send({ error: 'Account authentication failed; reconnect the account', detail: err.message });
    }
    if (err instanceof RetryableError) {
      return reply.code(502).send({ error: 'Upstream provider error', detail: err.message });
    }
    if (err instanceof MessageGoneError) {
      return reply.code(404).send({ error: 'Unknown message', detail: err.message });
    }
    if (err instanceof PermanentError) {
      return reply.code(400).send({ error: 'Provider rejected the request', detail: err.message });
    }
    req.log.error({ err }, 'unhandled API error');
    const fastifyErr = err as { statusCode?: number; message?: string };
    const statusCode =
      typeof fastifyErr.statusCode === 'number' ? fastifyErr.statusCode : 500;
    return reply.code(statusCode).send({
      error: statusCode >= 500 ? 'Internal server error' : fastifyErr.message ?? 'Error',
    });
  });
}
