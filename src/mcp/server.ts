import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { eq, desc, and, ne } from 'drizzle-orm';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { db, schema } from '../db/index.js';
import { hashApiKey } from '../crypto/credentials.js';
import { providerFor } from '../providers/index.js';
import { enqueueSend } from '../queue/sendQueue.js';
import { buildMime } from '../api/messages-send.js';
import { publicJob } from '../api/send-log.js';
import {
  checkConnectLinkOptions,
  CLAIM_PREFIX_PATTERN,
  CONNECT_REF_PATTERN,
  createConnectHubLink,
  createConnectLink,
  revokeConnectLinks,
} from '../auth/connect-links.js';
import { MAX_TAG_LENGTH, MAX_TAGS_PER_ACCOUNT, normalizeTags } from '../accounts/tags.js';
import { buildAccountsCsv, SEQUENCER_FORMATS } from '../export/accounts-csv.js';
import { hasScope, type ApiScope } from '../api/plugin.js';
import { listMessagesFiltered } from '../api/messages-read.js';
import { orgWarmupOverview, accountWarmupDetail, recentWarmupMessages } from '../warmup/stats.js';
import { applyAccountSettings, runBulk } from '../warmup/api.js';
import { enableWarmup, disableWarmup, pauseWarmup, resumeWarmup, setPersona } from '../warmup/state.js';
import { getOrg } from '../tenancy/orgs.js';
import { accountAccess, accountsSharedWith, tagsFor } from '../accounts/shares.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { logActivity } from '../observability/activity.js';
import { simpleParser } from 'mailparser';

// MCP endpoint: POST /mcp with Authorization: Bearer <api key>. Stateless
// Streamable HTTP — a fresh server+transport per request, tools filtered by
// the key's permissions, everything scoped to the key's org.

interface McpAuth {
  orgId: string;
  scopes: string[];
}

function authenticate(req: FastifyRequest): McpAuth | null {
  const header = req.headers.authorization;
  const key = header?.startsWith('Bearer ') ? header.slice(7) : null;
  if (!key) return null;
  const row = db
    .select()
    .from(schema.apiKeys)
    .where(eq(schema.apiKeys.keyHash, hashApiKey(key)))
    .get();
  if (!row || row.revokedAt) return null;
  db.update(schema.apiKeys)
    .set({ lastUsedAt: Date.now() })
    .where(eq(schema.apiKeys.id, row.id))
    .run();
  return { orgId: row.orgId, scopes: JSON.parse(row.scopes) as string[] };
}

function text(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

// `need` as for the REST loadAccount: 'own' = owner only, 'use' = the owner
// or a workspace the mailbox is shared with (accounts/shares.ts).
function accountFor(orgId: string, accountId: string, need: 'own' | 'use' = 'own') {
  const account = db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).get();
  const access = account ? accountAccess(account, orgId) : null;
  if (!account || !access) throw new Error(`Unknown account: ${accountId}`);
  if (access === 'shared' && need === 'own') {
    throw new Error(`Account ${accountId} is shared with this workspace; only the workspace that owns it can do this`);
  }
  return account;
}

const toArray = (v: string | string[] | undefined): string[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

export function buildMcpServer(auth: McpAuth): McpServer {
  const server = new McpServer({ name: 'OutreachEmailMCP', version: '1.0.0' });
  const can = (scope: ApiScope) => hasScope(auth.scopes, scope);

  if (can('read')) {
    server.tool(
      'list_accounts',
      'List all connected email accounts (Gmail / Microsoft 365) in this workspace with their status, including those another workspace shares with it (shared: true; those can be read and sent from, not managed).',
      {},
      async () => {
        const rows = [
          ...db
            .select()
            .from(schema.accounts)
            .where(eq(schema.accounts.orgId, auth.orgId))
            .orderBy(desc(schema.accounts.createdAt))
            .all(),
          ...accountsSharedWith(auth.orgId),
        ];
        return text(
          rows.map((a) => ({
            id: a.id,
            provider: a.provider,
            email: a.email,
            displayName: a.displayName,
            status: a.status,
            shared: a.orgId !== auth.orgId,
          })),
        );
      },
    );

    server.tool(
      'list_folders',
      'List the mail folders/labels of a connected account.',
      { accountId: z.string() },
      async ({ accountId }) => {
        const account = accountFor(auth.orgId, accountId, 'use');
        return text(await providerFor(account.provider).listFolders(account.id));
      },
    );

    server.tool(
      'list_messages',
      'List messages in a folder of a connected account. Returns summaries (from, subject, date, snippet) plus a nextPageToken for pagination. Warmup-pool traffic is excluded unless includeWarmup is set.',
      {
        accountId: z.string(),
        folder: z.string().optional().describe('Folder/label id; defaults to INBOX'),
        query: z.string().optional().describe('Provider search query (e.g. "from:alice")'),
        limit: z.number().int().min(1).max(100).optional(),
        pageToken: z.string().optional(),
        includeWarmup: z.boolean().optional().describe('Include warmup-pool messages (default false)'),
      },
      async ({ accountId, folder, query, limit, pageToken, includeWarmup }) => {
        const account = accountFor(auth.orgId, accountId, 'use');
        return text(
          await listMessagesFiltered(account, { folder, query, limit, pageToken }, includeWarmup ?? false),
        );
      },
    );

    server.tool(
      'get_message',
      'Fetch a full message (headers, text and html body, attachment list) by id.',
      { accountId: z.string(), messageId: z.string() },
      async ({ accountId, messageId }) => {
        const account = accountFor(auth.orgId, accountId, 'use');
        const raw = await providerFor(account.provider).getMessageRaw(account.id, messageId);
        const parsed = await simpleParser(raw);
        return text({
          id: messageId,
          from: parsed.from?.text ?? null,
          to: Array.isArray(parsed.to)
            ? parsed.to.map((t) => t.text).join(', ')
            : parsed.to?.text ?? null,
          subject: parsed.subject ?? null,
          date: parsed.date?.toISOString() ?? null,
          messageId: parsed.messageId ?? null,
          inReplyTo: parsed.inReplyTo ?? null,
          text: parsed.text ?? null,
          html: parsed.html || null,
          attachments: parsed.attachments.map((a, i) => ({
            id: String(i),
            filename: a.filename ?? `attachment-${i}`,
            contentType: a.contentType,
            size: a.size,
          })),
        });
      },
    );

    server.tool(
      'list_send_jobs',
      'List recent send jobs (the send log) for an account, including status and errors.',
      {
        accountId: z.string(),
        status: z.enum(['queued', 'sending', 'sent', 'failed', 'cancelled']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        includeWarmup: z.boolean().optional().describe('Include warmup-engine sends (default false)'),
      },
      async ({ accountId, status, limit, includeWarmup }) => {
        const account = accountFor(auth.orgId, accountId, 'use');
        const conditions = [eq(schema.sendJobs.accountId, account.id)];
        if (status) conditions.push(eq(schema.sendJobs.status, status));
        if (!includeWarmup) conditions.push(ne(schema.sendJobs.source, 'warmup'));
        const where = and(...conditions);
        const rows = db
          .select()
          .from(schema.sendJobs)
          .where(where)
          .orderBy(desc(schema.sendJobs.createdAt))
          .limit(limit ?? 25)
          .all();
        return text(rows.map(publicJob));
      },
    );

    server.tool(
      'get_send_status',
      'Get the delivery status of a previously queued send job.',
      { accountId: z.string(), jobId: z.string() },
      async ({ accountId, jobId }) => {
        const account = accountFor(auth.orgId, accountId, 'use');
        const job = db
          .select()
          .from(schema.sendJobs)
          .where(
            and(eq(schema.sendJobs.id, jobId), eq(schema.sendJobs.accountId, account.id)),
          )
          .get();
        if (!job) throw new Error(`Unknown job: ${jobId}`);
        return text(publicJob(job));
      },
    );
  }

  if (can('send')) {
    server.tool(
      'send_email',
      'Send an email through a connected account. The message is queued and delivered via the provider API with automatic retries; returns a job id to check status with get_send_status.',
      {
        accountId: z.string(),
        to: z.array(z.string()).min(1),
        cc: z.array(z.string()).optional(),
        bcc: z.array(z.string()).optional(),
        replyTo: z.string().optional(),
        subject: z.string(),
        text: z.string().optional().describe('Plain-text body'),
        html: z.string().optional().describe('HTML body'),
        inReplyTo: z
          .string()
          .optional()
          .describe('Message-ID being replied to (sets In-Reply-To/References headers)'),
      },
      async (input) => {
        if (input.text === undefined && input.html === undefined) {
          throw new Error('Provide at least one of "text" or "html"');
        }
        const account = accountFor(auth.orgId, input.accountId, 'use');
        if (account.status === 'disabled') throw new Error('Account is disabled');
        const from = account.displayName
          ? `"${account.displayName.replaceAll('"', '')}" <${account.email}>`
          : account.email;
        const raw = await buildMime({
          from,
          to: input.to,
          cc: input.cc,
          bcc: input.bcc,
          replyTo: input.replyTo,
          subject: input.subject,
          text: input.text,
          html: input.html,
          inReplyTo: input.inReplyTo,
          references: input.inReplyTo,
        });
        const providerLimit = providerFor(account.provider).maxRawSize;
        if (raw.length > providerLimit) {
          throw new Error(
            `Message is ${raw.length} bytes; the ${account.provider} limit is ${providerLimit}`,
          );
        }
        const job = enqueueSend({
          accountId: account.id,
          orgId: auth.orgId,
          source: 'api',
          raw,
          envelope: {
            from: account.email,
            to: [...toArray(input.to), ...toArray(input.cc), ...toArray(input.bcc)],
          },
          subject: input.subject || null,
        });
        logActivity({
          category: 'mcp',
          action: 'send',
          status: 'ok',
          accountId: account.id,
          detail: `job=${job.id} to=${input.to.join(',')} subject=${input.subject}`.slice(0, 400),
        });
        return text({ jobId: job.id, status: job.status });
      },
    );
  }

  if (can('accounts')) {
    server.tool(
      'create_connect_link',
      'Create a signed OAuth link that lets someone connect Gmail or Microsoft mailboxes to this workspace without logging in. The link is REUSABLE: hand it over once and open it again for every further mailbox — it is not consumed. Omit provider for a link that offers both providers, lists what is already connected, and never expires (revoke it with revoke_connect_links). Optional: tags every connected mailbox gets; returnUrl (needs provider, an origin in CONNECT_RETURN_ORIGINS and a connect-return secret) to send the browser back with a signed result; ref echoed in that result; claimPrefix to keep a mailbox in one tag partition.',
      {
        provider: z.enum(['google', 'microsoft']).optional(),
        expiresInHours: z.number().int().min(0).max(8760).optional(),
        tags: z.array(z.string().max(MAX_TAG_LENGTH)).max(MAX_TAGS_PER_ACCOUNT).optional(),
        returnUrl: z.string().url().max(512).optional(),
        ref: z.string().regex(CONNECT_REF_PATTERN).optional(),
        claimPrefix: z.string().regex(CLAIM_PREFIX_PATTERN).optional(),
      },
      async ({ provider, expiresInHours, tags, returnUrl, ref, claimPrefix }) => {
        const opts = { tags: normalizeTags(tags ?? []), returnUrl, ref, claimPrefix };
        if (provider) {
          const enabled = provider === 'google' ? config.googleEnabled : config.microsoftEnabled;
          if (!enabled) throw new Error(`${provider} OAuth is not configured on this instance`);
        }
        const invalid = checkConnectLinkOptions(auth.orgId, provider ?? null, opts);
        if (invalid) throw new Error(invalid.error);
        if (provider) {
          return text({
            url: createConnectLink(
              provider,
              auth.orgId,
              expiresInHours ?? config.CONNECT_LINK_TTL_HOURS,
              opts,
            ),
            reusable: true,
          });
        }
        return text({
          url: createConnectHubLink(auth.orgId, expiresInHours ?? 0, opts),
          reusable: true,
        });
      },
    );
    server.tool(
      'revoke_connect_links',
      'Invalidate every connect link ever issued for this workspace and return a fresh one. Use if a link leaked.',
      {},
      async () => {
        revokeConnectLinks(auth.orgId);
        return text({ revoked: true, url: createConnectHubLink(auth.orgId) });
      },
    );
  }

  if (can('read')) {
    server.tool(
      'get_warmup_status',
      'Warmup pool status for the workspace, or one mailbox in detail (state, ramp day, today\'s sends, 7-day inbox/spam placement, resolved settings, recent warmup messages).',
      { accountId: z.string().optional() },
      async ({ accountId }) => {
        const org = getOrg(auth.orgId);
        if (!org) throw new Error('Unknown organization');
        if (accountId) {
          const account = accountFor(auth.orgId, accountId, 'use');
          const detail = accountWarmupDetail(account, getOrg(account.orgId) ?? org);
          return text({ ...detail, summary: { ...detail.summary, tags: tagsFor(account, auth.orgId) } });
        }
        const overview = orgWarmupOverview(org);
        return text({
          pool: overview.pool,
          totals: overview.totals,
          content: overview.content,
          org: { poolScope: overview.org.poolScope, filterTag: overview.org.filterTag, dailyCap: overview.org.dailyCap },
          accounts: overview.accounts.map((a) => ({
            accountId: a.accountId,
            email: a.email,
            enabled: a.enabled,
            state: a.state,
            rampDay: a.rampDay,
            todaySent: a.todaySent,
            todayTarget: a.todayTarget,
            inboxRate7d: a.inboxRate7d,
            spamRate7d: a.spamRate7d,
            throttlePercent: a.throttlePercent,
            pauseReason: a.pauseReason,
          })),
        });
      },
    );
    server.tool(
      'list_warmup_messages',
      'Warmup mail sent and received by a mailbox, with where each landed (inbox/spam/category/missing) and what happened to it (read, starred, replied, forwarded, rescued).',
      { accountId: z.string(), limit: z.number().int().min(1).max(500).optional() },
      async ({ accountId, limit }) => {
        const account = accountFor(auth.orgId, accountId, 'use');
        return text(recentWarmupMessages(account.id, limit ?? 50));
      },
    );
  }

  if (can('accounts')) {
    server.tool(
      'set_warmup',
      'Enable, pause, resume or disable warmup for one mailbox, and/or change its warmup settings (partial; null clears an override) or persona.',
      {
        accountId: z.string(),
        action: z.enum(['enable', 'pause', 'resume', 'disable']).optional(),
        settings: z.record(z.unknown()).optional().describe('Partial WarmupSettings, e.g. {"dailyLimit": 40, "replyRate": 30}'),
        persona: z
          .object({
            firstName: z.string().optional(),
            lastName: z.string().nullable().optional(),
            role: z.string().nullable().optional(),
            company: z.string().nullable().optional(),
            signOff: z.string().nullable().optional(),
          })
          .optional(),
      },
      async ({ accountId, action, settings, persona }) => {
        const account = accountFor(auth.orgId, accountId);
        if (settings) applyAccountSettings(account.id, settings);
        if (persona) setPersona(account.id, persona);
        if (action === 'enable') enableWarmup(account.id);
        else if (action === 'pause') pauseWarmup(account.id);
        else if (action === 'resume') resumeWarmup(account.id);
        else if (action === 'disable') disableWarmup(account.id);
        const org = getOrg(auth.orgId)!;
        const detail = accountWarmupDetail(account, org);
        return text({ summary: detail.summary, settings: detail.settings.settings });
      },
    );
    server.tool(
      'bulk_warmup',
      'Apply one action (enable/pause/resume/disable/clear_overrides) and/or a settings patch to many mailboxes at once.',
      {
        accountIds: z.array(z.string()).min(1),
        action: z.enum(['enable', 'disable', 'pause', 'resume', 'clear_overrides']).optional(),
        settings: z.record(z.unknown()).optional(),
      },
      async ({ accountIds, action, settings }) => text(runBulk(auth.orgId, { accountIds, action, settings })),
    );
  }

  if (can('export')) {
    server.tool(
      'export_sequencer_csv',
      `Export connected accounts as a CSV with proxy SMTP+IMAP credentials, formatted for a sequencer's bulk-import. Formats: ${SEQUENCER_FORMATS.join(', ')}. Optionally limit to a tag or a list of account ids.`,
      {
        format: z.enum(SEQUENCER_FORMATS as [string, ...string[]]).optional(),
        tag: z.string().optional(),
        accountIds: z.array(z.string()).optional(),
      },
      async ({ format, tag, accountIds }) => text(buildAccountsCsv(auth.orgId, format ?? 'generic', { tag, accountIds })),
    );
  }

  return server;
}

export function registerMcpRoutes(app: FastifyInstance): void {
  app.post('/mcp', async (req, reply) => {
    const auth = authenticate(req);
    if (!auth) {
      return reply
        .code(401)
        .send({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Unauthorized: pass an API key as Bearer token' },
          id: null,
        });
    }
    const server = buildMcpServer(auth);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
      reply.raw.on('close', () => {
        void transport.close();
        void server.close();
      });
    } catch (err) {
      logger.warn({ err: String(err) }, 'mcp request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'Content-Type': 'application/json' });
        reply.raw.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal error' },
            id: null,
          }),
        );
      }
    }
  });

  // Stateless server: session-oriented GET/DELETE are not applicable
  for (const method of ['GET', 'DELETE'] as const) {
    app.route({
      method,
      url: '/mcp',
      handler: async (_req, reply) =>
        reply.code(405).send({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Stateless server: use POST' },
          id: null,
        }),
    });
  }
}
