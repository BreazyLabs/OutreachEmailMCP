/**
 * Instantly sync over the API: connect the workspace's Instantly account,
 * see how each mailbox stands on both sides, set sending volume, add
 * mailboxes, run a sync. Everything the Instantly page does.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { orgOf, requireScope } from './plugin.js';
import {
  addToInstantly,
  emailsWithTag,
  instantlyAction,
  instantlyOverview,
  instantlySettingsView,
  missingFromInstantly,
  removeInstantly,
  saveInstantlySettings,
  setLimits,
  syncInstantly,
} from '../instantly/sync.js';

const settingsSchema = z
  .object({
    apiKey: z.string().min(10).max(300).optional(),
    autoPause: z.boolean().optional(),
    autoReconnect: z.boolean().optional(),
    manageWarmup: z.boolean().optional(),
    manageLimits: z.boolean().optional(),
  })
  .strict();

const limitsSchema = z
  .object({
    emails: z.array(z.string().email()).max(1000).optional(),
    tag: z.string().max(60).optional(),
    dailyLimit: z.number().int().min(0).max(10_000).nullable().optional(),
    sendingGap: z.number().int().min(0).max(1440).nullable().optional(),
  })
  .strict()
  .refine((b) => !!b.emails?.length !== !!b.tag, { message: 'Give either emails or tag' })
  .refine((b) => b.dailyLimit !== undefined || b.sendingGap !== undefined, { message: 'Give dailyLimit and/or sendingGap' });

const addSchema = z
  .object({
    accountIds: z.array(z.string()).min(1).max(500),
    dailyLimit: z.number().int().min(1).max(10_000).optional(),
    sendingGap: z.number().int().min(0).max(1440).optional(),
  })
  .strict();

const actionSchema = z
  .object({
    action: z.enum(['reconnect', 'pause', 'resume', 'add', 'limits']),
    accountIds: z.array(z.string()).min(1).max(1000),
    dailyLimit: z.number().int().min(0).max(10_000).nullable().optional(),
    sendingGap: z.number().int().min(0).max(1440).nullable().optional(),
  })
  .strict();

function publicRow(r: ReturnType<typeof instantlyOverview>[number]) {
  return {
    email: r.email,
    accountId: r.accountId,
    throughGateway: r.throughGateway,
    gateway: { status: r.gatewayStatus, provider: r.gatewayProvider, healthy: r.gatewayHealthy, problem: r.gatewayProblem, warmup: r.gatewayWarmup, tags: r.tags },
    instantly: { status: r.status, warmupStatus: r.warmupStatus, dailyLimit: r.dailyLimit, sendingGap: r.sendingGap, warmupScore: r.warmupScore, statusMessage: r.statusMessage, seenAt: r.seenAt },
    managed: { dailyLimit: r.desiredDailyLimit, sendingGap: r.desiredSendingGap, pausedByGateway: r.pausedByUs === 1, pauseReason: r.pauseReason },
    needsAttention: r.needsAttention,
    lastAction: r.lastAction,
    lastActionAt: r.lastActionAt,
    lastError: r.lastError,
  };
}

export function registerInstantlyRoutes(app: FastifyInstance): void {
  app.get('/instantly', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const orgId = orgOf(req);
    const settings = instantlySettingsView(orgId);
    return {
      ...settings,
      accounts: settings.connected ? instantlyOverview(orgId).map(publicRow) : [],
      notInInstantly: settings.connected ? missingFromInstantly(orgId).map((a) => ({ accountId: a.id, email: a.email, provider: a.provider })) : [],
    };
  });

  app.put('/instantly', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const body = settingsSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid body' });
    try {
      await saveInstantlySettings(orgOf(req), body.data);
    } catch (err) {
      return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
    }
    return instantlySettingsView(orgOf(req));
  });

  app.delete('/instantly', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    removeInstantly(orgOf(req));
    return reply.code(204).send();
  });

  app.post('/instantly/sync', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    try {
      const summary = await syncInstantly(orgOf(req));
      if (!summary) return reply.code(409).send({ error: 'Instantly is not connected, or a sync is already running' });
      return summary;
    } catch (err) {
      return reply.code(502).send({ error: String(err instanceof Error ? err.message : err) });
    }
  });

  app.put('/instantly/limits', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const body = limitsSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid body' });
    const orgId = orgOf(req);
    const emails = body.data.emails ?? emailsWithTag(orgId, body.data.tag!);
    try {
      return { results: await setLimits(orgId, emails, { dailyLimit: body.data.dailyLimit, sendingGap: body.data.sendingGap }) };
    } catch (err) {
      return reply.code(409).send({ error: String(err instanceof Error ? err.message : err) });
    }
  });

  app.post('/instantly/accounts', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const body = addSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid body' });
    const orgId = orgOf(req);
    try {
      const results = await addToInstantly(orgId, body.data.accountIds, body.data);
      await syncInstantly(orgId).catch(() => null);
      return { results };
    } catch (err) {
      return reply.code(409).send({ error: String(err instanceof Error ? err.message : err) });
    }
  });

  // One action on a selection of gateway mailboxes, as the Mailboxes page's Instantly menu.
  app.post('/instantly/actions', async (req, reply) => {
    if (!requireScope(req, reply, 'accounts')) return;
    const body = actionSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid body' });
    try {
      return { results: await instantlyAction(orgOf(req), body.data.accountIds, body.data.action, body.data) };
    } catch (err) {
      return reply.code(409).send({ error: String(err instanceof Error ? err.message : err) });
    }
  });
}
