import type { FastifyInstance } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { deleteAccount } from '../accounts/delete.js';
import { buildAccountsCsv } from '../export/accounts-csv.js';
import {
  checkConnectLinkOptions,
  CLAIM_PREFIX_PATTERN,
  CONNECT_REF_PATTERN,
  createConnectHubLink,
  createConnectLink,
  revokeConnectLinks,
} from '../auth/connect-links.js';
import { connectReturnSecret, hasConnectReturnSecret, rotateConnectReturnSecret } from '../auth/connect-return.js';
import { setAccountStatus } from '../accounts/status.js';
import { logActivity } from '../observability/activity.js';
import { config } from '../config.js';
import { loadAccount, orgOf, requireScope } from './plugin.js';
import { normalizeTags, parseTags, setAccountTags, MAX_TAG_LENGTH, MAX_TAGS_PER_ACCOUNT } from '../accounts/tags.js';
import { namesFor, setAccountNames, refreshAccountProfiles } from '../accounts/profile.js';
import { accountsSharedWith, setSharedTags, SHARE_TAG_PREFIXES, tagsFor } from '../accounts/shares.js';

const idList = (v: string | undefined) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

const accountTagsSchema = z
  .object({
    tags: z.array(z.string().max(MAX_TAG_LENGTH)).max(MAX_TAGS_PER_ACCOUNT).optional(),
    firstName: z.string().max(60).nullable().optional(),
    lastName: z.string().max(60).nullable().optional(),
    displayName: z.string().max(120).nullable().optional(),
    // Pause (`disabled`) or resume (`active`, only from `disabled`).
    status: z.enum(['active', 'disabled']).optional(),
  })
  .strict();

export function publicAccount(a: typeof schema.accounts.$inferSelect) {
  return {
    id: a.id,
    provider: a.provider,
    email: a.email,
    displayName: a.displayName,
    status: a.status,
    lastError: a.lastError,
    tags: parseTags(a.tagsJson),
    firstName: namesFor(a).firstName || null,
    lastName: namesFor(a).lastName || null,
    /** Whether the names are stored (provider or hand-set) or guessed from the address. */
    namesSource: namesFor(a).source,
    createdAt: a.createdAt,
  };
}

// The account as the requesting workspace sees it: `shared` says whether it
// is only shared with that workspace, and then `ownerOrgId` names the owner;
// `tags` are that workspace's view (accounts/shares.ts tagsFor).
export function accountView(a: typeof schema.accounts.$inferSelect, orgId: string) {
  const shared = a.orgId !== orgId;
  return { ...publicAccount(a), tags: tagsFor(a, orgId), shared, ...(shared ? { ownerOrgId: a.orgId } : {}) };
}

export function registerAccountRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { tag?: string } }>('/accounts', async (req, reply) => {
    if (!requireScope(req, reply, 'read')) return;
    const orgId = orgOf(req);
    // Owned mailboxes first, then those shared with this workspace.
    const rows = [
      ...db
        .select()
        .from(schema.accounts)
        .where(eq(schema.accounts.orgId, orgId))
        .orderBy(desc(schema.accounts.createdAt))
        .all(),
      ...accountsSharedWith(orgId),
    ];
    const tag = req.query.tag?.trim().toLowerCase();
    const list = tag
      ? rows.filter((a) => tagsFor(a, orgId).some((t) => t.toLowerCase() === tag))
      : rows;
    return list.map((a) => accountView(a, orgId));
  });

  // Tags, names and the paused state are what a caller edits directly: the
  // rest is owned by the provider connection. A workspace the mailbox is
  // shared with may only edit its share-prefixed tags (accounts/shares.ts).
  app.patch<{ Params: { accountId: string } }>('/accounts/:accountId', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const account = loadAccount(req.params.accountId, req, 'use');
    if (!account) return reply.code(404).send({ error: 'Unknown account' });
    const input = accountTagsSchema.parse(req.body ?? {});
    if (account.orgId !== orgOf(req)) {
      if (input.status || input.firstName !== undefined || input.lastName !== undefined || input.displayName !== undefined) {
        return reply.code(403).send({
          error: `This mailbox is shared with your workspace: only tags starting with ${SHARE_TAG_PREFIXES.join(' or ')} can be changed here`,
        });
      }
      if (input.tags) setSharedTags(account, orgOf(req), input.tags);
      return accountView(account, orgOf(req));
    }
    // Status first: a refused re-enable must not leave half the edit applied.
    if (input.status) {
      const res = setAccountStatus(account, input.status);
      if (!res.ok) return reply.code(409).send({ error: res.error });
      if (res.changed) {
        logActivity({
          category: 'api',
          action: 'account-status',
          status: 'ok',
          orgId: account.orgId,
          accountId: account.id,
          detail: `account ${input.status === 'disabled' ? 'disabled' : 'enabled'} by API`,
        });
      }
    }
    if (input.tags) setAccountTags(account.id, input.tags);
    if (input.firstName !== undefined || input.lastName !== undefined || input.displayName !== undefined) {
      setAccountNames(account.id, { firstName: input.firstName, lastName: input.lastName, displayName: input.displayName });
    }
    const fresh = db.select().from(schema.accounts).where(eq(schema.accounts.id, account.id)).get();
    return accountView(fresh ?? account, orgOf(req));
  });

  // CSV with per-account SMTP settings for this proxy (auto-creates missing
  // credentials) — directly importable into sending tools.
  app.get<{ Querystring: { format?: string; tag?: string; accountIds?: string } }>('/accounts/export.csv', async (req, reply) => {
    if (!requireScope(req, reply, 'export')) return;
    const format = req.query.format ?? 'generic';
    return reply
      .type('text/csv; charset=utf-8')
      .header(
        'Content-Disposition',
        `attachment; filename="outreachemailmcp-${format}-accounts.csv"`,
      )
      .send(buildAccountsCsv(orgOf(req), format, { tag: req.query.tag, accountIds: idList(req.query.accountIds) }));
  });

  // Pull the owner's name from the provider for some or all mailboxes.
  app.post<{ Body: { accountIds?: string[] } }>('/accounts/refresh-profile', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const ids = Array.isArray(req.body?.accountIds) ? req.body.accountIds.map(String) : undefined;
    return { results: await refreshAccountProfiles(orgOf(req), ids) };
  });

  // Mint a signed OAuth connect link that works without an admin session —
  // hand it to a user or automation to add accounts. The link is reusable:
  // opening it once per mailbox is the intended flow, and nothing about it is
  // consumed by use. Omit `provider` for a hub link that offers every
  // configured provider and shows what is already connected.
  app.post('/connect-links', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const body = z
      .object({
        provider: z.enum(['google', 'microsoft']).optional(),
        // 0 = never expires (revoke with DELETE /connect-links instead)
        expiresInHours: z.coerce.number().min(0).max(24 * 365).optional(),
        // Every mailbox connected through the link gets these tags.
        tags: z.array(z.string().max(MAX_TAG_LENGTH)).max(MAX_TAGS_PER_ACCOUNT).optional(),
        // After the flow the browser goes here with a signed result instead
        // of to /connect. Origin must be in CONNECT_RETURN_ORIGINS; needs
        // `provider` and a return secret (POST /connect-links/return-secret).
        returnUrl: z.string().url().max(512).optional(),
        // Opaque reference echoed in the result.
        ref: z.string().regex(CONNECT_REF_PATTERN).optional(),
        // Exclusive tag prefix: `tags` must hold exactly one tag with it, and
        // a mailbox already carrying another one is refused.
        claimPrefix: z.string().regex(CLAIM_PREFIX_PATTERN).optional(),
      })
      .parse(req.body ?? {});
    if (body.provider) {
      const enabled = body.provider === 'google' ? config.googleEnabled : config.microsoftEnabled;
      if (!enabled) {
        return reply.code(409).send({ error: `${body.provider} OAuth is not configured` });
      }
    }
    const hours = body.expiresInHours ?? (body.provider ? config.CONNECT_LINK_TTL_HOURS : 0);
    const tags = normalizeTags(body.tags ?? []);
    const opts = { tags, returnUrl: body.returnUrl, ref: body.ref, claimPrefix: body.claimPrefix };
    const invalid = checkConnectLinkOptions(orgOf(req), body.provider ?? null, opts);
    if (invalid) return reply.code(invalid.status).send({ error: invalid.error });
    return {
      provider: body.provider ?? 'any',
      url: body.provider
        ? createConnectLink(body.provider, orgOf(req), hours, opts)
        : createConnectHubLink(orgOf(req), hours, opts),
      tags,
      returnUrl: body.returnUrl ?? null,
      ref: body.ref ?? null,
      claimPrefix: body.claimPrefix ?? null,
      reusable: true,
      expiresAt: hours > 0 ? Date.now() + hours * 3600_000 : null,
    };
  });

  // The secret that signs connect results sent to a link's returnUrl. It is
  // one per org and every holder of an `accounts` key may read it: several
  // deployments of the same product (production, staging) can share the org
  // without one replacing the others' secret. POST returns the current secret,
  // creating it when missing; `{"rotate":true}` replaces it (results still in
  // flight then fail, and every holder must fetch it again). GET only says
  // whether one exists.
  app.get('/connect-links/return-secret', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    return { configured: hasConnectReturnSecret(orgOf(req)) };
  });

  app.post('/connect-links/return-secret', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const body = z.object({ rotate: z.boolean().optional() }).strict().parse(req.body ?? {});
    const current = body.rotate ? null : connectReturnSecret(orgOf(req));
    if (current) return { secret: current, configured: true, created: false };
    const secret = rotateConnectReturnSecret(orgOf(req));
    logActivity({
      category: 'api',
      action: 'connect-return-secret',
      status: 'ok',
      orgId: orgOf(req),
      detail: body.rotate ? 'connect-return secret rotated' : 'connect-return secret created',
    });
    return { secret, configured: true, created: true };
  });

  // Revoke every connect link issued for this workspace so far.
  app.delete('/connect-links', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    revokeConnectLinks(orgOf(req));
    return { revoked: true, url: createConnectHubLink(orgOf(req)) };
  });

  app.get<{ Params: { accountId: string } }>('/accounts/:accountId', async (req, reply) => {
    if (!requireScope(req, reply, 'read')) return;
    const account = loadAccount(req.params.accountId, req, 'use');
    if (!account) return reply.code(404).send({ error: 'Unknown account' });
    return accountView(account, orgOf(req));
  });

  // Transaction log: every operation with pass/fail, filterable.
  app.get<{
    Querystring: { status?: string; category?: string; accountId?: string; limit?: string };
  }>('/activity', async (req, reply) => {
    if (!requireScope(req, reply, 'read')) return;
    const conditions = [eq(schema.activityLog.orgId, orgOf(req))];
    if (req.query.status === 'ok' || req.query.status === 'failed') {
      conditions.push(eq(schema.activityLog.status, req.query.status));
    }
    if (req.query.category) conditions.push(eq(schema.activityLog.category, req.query.category));
    if (req.query.accountId) conditions.push(eq(schema.activityLog.accountId, req.query.accountId));
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    return db
      .select()
      .from(schema.activityLog)
      .where(and(...conditions))
      .orderBy(desc(schema.activityLog.createdAt))
      .limit(limit)
      .all();
  });

  app.delete<{ Params: { accountId: string } }>('/accounts/:accountId', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const account = loadAccount(req.params.accountId, req);
    if (!account) return reply.code(404).send({ error: 'Unknown account' });
    deleteAccount(account.id);
    return { deleted: account.id };
  });
}
