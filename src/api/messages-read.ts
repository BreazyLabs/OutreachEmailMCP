import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { simpleParser } from 'mailparser';
import { messageDetailOf } from './message-detail.js';
import { providerFor } from '../providers/index.js';
import { loadAccount, requireScope } from './plugin.js';
import { filterSummaries, isWarmupMessage } from '../warmup/identity.js';
import type { ListMessagesOptions, ListMessagesResult, MessageMeta } from '../providers/types.js';
import type { Account } from '../db/schema.js';

/** Whether a parsed message is warmup traffic (registry, header or tag). */
function parsedIsWarmup(parsed: Awaited<ReturnType<typeof simpleParser>>): boolean {
  return isWarmupMessage({
    messageId: parsed.messageId ?? null,
    header: (name) => {
      const v = parsed.headers.get(name.toLowerCase());
      return typeof v === 'string' ? v : v ? String((v as { text?: string }).text ?? v) : null;
    },
    subject: parsed.subject ?? null,
    text: parsed.text ?? null,
  }).warmup;
}

/**
 * The structured detail of one message: the raw source parsed, plus its
 * thread and folder from the provider. A failing metadata call costs only
 * those two fields, never the message. `knownThreadId` skips nothing but
 * fills the thread when the caller already has it (a search result).
 */
export async function loadMessageDetail(
  account: Pick<Account, 'id' | 'provider'>,
  messageId: string,
  knownThreadId: string | null = null,
): Promise<Record<string, unknown>> {
  const provider = providerFor(account.provider);
  const [raw, meta] = await Promise.all([
    provider.getMessageRaw(account.id, messageId),
    provider.getMessageMeta(account.id, messageId).catch((): MessageMeta | null => null),
  ]);
  // cid: links stay as they are: the client shows inline images from their attachment (contentId),
  // instead of every image inlined into the HTML as a data: URL.
  const parsed = await simpleParser(raw, { keepCidLinks: true });
  const merged: MessageMeta = {
    threadId: meta?.threadId ?? knownThreadId,
    folder: meta?.folder ?? null,
  };
  return messageDetailOf(messageId, parsed, parsedIsWarmup(parsed), merged);
}

const listQuery = z.object({
  folder: z.string().optional(),
  pageToken: z.string().optional(),
  q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  includeWarmup: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
});

/**
 * List messages with warmup traffic removed. A page that was all warmup is
 * refilled from the next page (up to three) so callers do not see an empty
 * page in a mailbox that has mail.
 */
export async function listMessagesFiltered(
  account: Pick<Account, 'id' | 'provider'>,
  opts: ListMessagesOptions,
  includeWarmup = false,
): Promise<ListMessagesResult> {
  const provider = providerFor(account.provider);
  if (includeWarmup) return provider.listMessages(account.id, opts);
  let page = await provider.listMessages(account.id, opts);
  let messages = filterSummaries(page.messages);
  let extra = 0;
  while (messages.length === 0 && page.messages.length > 0 && page.nextPageToken && extra < 3) {
    page = await provider.listMessages(account.id, { ...opts, pageToken: page.nextPageToken });
    messages = filterSummaries(page.messages);
    extra++;
  }
  return { messages, nextPageToken: page.nextPageToken };
}

export function registerReadRoutes(app: FastifyInstance) {
  app.get<{ Params: { accountId: string } }>(
    '/accounts/:accountId/folders',
    async (req, reply) => {
      if (!requireScope(req, reply, 'read')) return;
      const account = loadAccount(req.params.accountId, req, 'use');
      if (!account) return reply.code(404).send({ error: 'Unknown account' });
      return providerFor(account.provider).listFolders(account.id);
    },
  );

  app.get<{ Params: { accountId: string }; Querystring: Record<string, string> }>(
    '/accounts/:accountId/messages',
    async (req, reply) => {
      if (!requireScope(req, reply, 'read')) return;
      const account = loadAccount(req.params.accountId, req, 'use');
      if (!account) return reply.code(404).send({ error: 'Unknown account' });
      const query = listQuery.parse(req.query);
      return listMessagesFiltered(
        account,
        { folder: query.folder, pageToken: query.pageToken, query: query.q, limit: query.limit },
        query.includeWarmup,
      );
    },
  );

  // Find any message of the mailbox by its RFC822 Message-ID (every folder,
  // sent mail included) and return its structured detail. Static segment, so
  // it wins over /messages/:messageId.
  app.get<{ Params: { accountId: string }; Querystring: { messageId?: string } }>(
    '/accounts/:accountId/messages/by-rfc-id',
    async (req, reply) => {
      if (!requireScope(req, reply, 'read')) return;
      const account = loadAccount(req.params.accountId, req, 'use');
      if (!account) return reply.code(404).send({ error: 'Unknown account' });
      const rfcId = req.query.messageId?.trim();
      if (!rfcId) return reply.code(400).send({ error: 'messageId query parameter is required' });
      const ref = await providerFor(account.provider).findMessageByRfcId(account.id, rfcId);
      if (!ref) return reply.code(404).send({ error: 'No message with that Message-ID' });
      return loadMessageDetail(account, ref.id, ref.threadId);
    },
  );

  app.get<{
    Params: { accountId: string; messageId: string };
    Querystring: { format?: string };
  }>('/accounts/:accountId/messages/:messageId', async (req, reply) => {
      if (!requireScope(req, reply, 'read')) return;
    const account = loadAccount(req.params.accountId, req, 'use');
    if (!account) return reply.code(404).send({ error: 'Unknown account' });
    if (req.query.format === 'raw') {
      const raw = await providerFor(account.provider).getMessageRaw(
        account.id,
        req.params.messageId,
      );
      return reply.type('message/rfc822').send(raw);
    }
    return loadMessageDetail(account, req.params.messageId);
  });

  app.get<{ Params: { accountId: string; messageId: string; attachmentId: string } }>(
    '/accounts/:accountId/messages/:messageId/attachments/:attachmentId',
    async (req, reply) => {
      if (!requireScope(req, reply, 'read')) return;
      const account = loadAccount(req.params.accountId, req, 'use');
      if (!account) return reply.code(404).send({ error: 'Unknown account' });
      const raw = await providerFor(account.provider).getMessageRaw(
        account.id,
        req.params.messageId,
      );
      const parsed = await simpleParser(raw);
      const index = Number(req.params.attachmentId);
      const attachment = Number.isInteger(index) ? parsed.attachments[index] : undefined;
      if (!attachment) return reply.code(404).send({ error: 'Unknown attachment' });
      return reply
        .type(attachment.contentType || 'application/octet-stream')
        .header(
          'Content-Disposition',
          `attachment; filename="${(attachment.filename ?? 'attachment').replaceAll('"', '')}"`,
        )
        .send(attachment.content);
    },
  );
}
