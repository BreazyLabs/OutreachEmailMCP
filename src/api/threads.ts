import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { providerFor } from '../providers/index.js';
import { loadAccount, requireScope } from './plugin.js';
import { loadMessageDetail } from './messages-read.js';

/** Most messages one thread request returns. */
export const MAX_THREAD_MESSAGES = 100;
// Raw fetches run a few at a time: providers cap concurrent requests per user.
const CONCURRENCY = 5;

const threadQuery = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_THREAD_MESSAGES).optional(),
});

/**
 * One conversation in full (Gmail thread, Graph conversation), oldest first,
 * each message in the same structured shape as GET /messages/:id. Meant for
 * backfilling a conversation's history, not for the hot path: every message
 * costs a raw fetch.
 */
export function registerThreadRoutes(app: FastifyInstance) {
  app.get<{ Params: { accountId: string; threadId: string }; Querystring: Record<string, string> }>(
    '/accounts/:accountId/threads/:threadId',
    async (req, reply) => {
      if (!requireScope(req, reply, 'read')) return;
      const account = loadAccount(req.params.accountId, req, 'use');
      if (!account) return reply.code(404).send({ error: 'Unknown account' });
      const { limit } = threadQuery.parse(req.query);
      const ids = await providerFor(account.provider).listThreadMessageIds(
        account.id,
        req.params.threadId,
        limit ?? MAX_THREAD_MESSAGES,
      );
      if (ids.length === 0) return reply.code(404).send({ error: 'Unknown thread' });
      const messages: Record<string, unknown>[] = [];
      for (let i = 0; i < ids.length; i += CONCURRENCY) {
        const chunk = await Promise.all(
          ids.slice(i, i + CONCURRENCY).map((id) => loadMessageDetail(account, id, req.params.threadId)),
        );
        messages.push(...chunk);
      }
      return { threadId: req.params.threadId, messages };
    },
  );
}
