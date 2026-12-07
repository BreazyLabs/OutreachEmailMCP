import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { nanoid } from 'nanoid';
import { eq } from 'drizzle-orm';
import { db, sqlite, schema } from '../db/index.js';
import { decryptSecret } from '../crypto/secrets.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { backoffMs } from '../queue/sendQueue.js';
import { logActivity } from '../observability/activity.js';
import { parseTags } from '../accounts/tags.js';
import { sharedOrgIds, tagsFor } from '../accounts/shares.js';
import type { Account, WebhookDelivery } from '../db/schema.js';

const MAX_DELIVERY_ATTEMPTS = 6;
const deliveryEvents = new EventEmitter();

export interface MessageReceivedPayload {
  event: 'message.received';
  account: { id: string; email: string; provider: string };
  message: {
    id: string;
    from: string | null;
    to: string | null;
    subject: string | null;
    date: string | null;
    snippet: string | null;
    hasAttachments: boolean;
  };
}

/** Outcome events for mail WE sent. `message.sent`/`message.failed` fire from
 *  the send queue; `message.bounced`/`message.replied` fire from the inbound
 *  poller once a DSN or reply correlates back to the original send job. */
export interface SendOutcomePayload {
  event: 'message.sent' | 'message.failed' | 'message.bounced' | 'message.replied';
  account: { id: string; email: string; provider: string };
  send: {
    jobId: string;
    messageId: string | null;
    providerMessageId: string | null;
    subject: string | null;
    to: string[];
    /** message.failed only — why the provider rejected it. */
    error?: string | null;
    /** message.bounced only. */
    bounce?: {
      type: 'hard' | 'soft';
      code: string | null;
      recipient: string | null;
      diagnostic: string | null;
    };
    /** message.replied only — the inbound message that replied. */
    reply?: { messageId: string; from: string | null; snippet: string | null };
  };
}

/** Warmup engine events; only delivered when the org opted in. */
export interface WarmupPayload {
  event:
    | 'warmup.enabled'
    | 'warmup.disabled'
    | 'warmup.paused'
    | 'warmup.resumed'
    | 'warmup.throttled'
    | 'warmup.spam_detected'
    | 'warmup.rescued';
  account: { id: string; email: string; provider: string };
  warmup: Record<string, unknown>;
}

/** Account block of a v2 payload: tags let a consumer partition mailboxes
 *  (Breazy tags each with `bz:<workspace>`). */
export interface AccountV2 {
  id: string;
  email: string;
  provider: string;
  tags: string[];
}

/** One message in full, as v2 `message.received` / `message.outbound` carry it. */
export interface MessageV2 {
  id: string;
  threadId: string | null;
  folder: string | null;
  direction: 'in' | 'out';
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: { address: string; name: string | null } | null;
  to: { address: string; name: string | null }[];
  cc: { address: string; name: string | null }[];
  replyTo: { address: string; name: string | null }[];
  subject: string | null;
  date: string | null;
  receivedAt: string;
  text: string | null;
  html: string | null;
  /** text or html was cut at its cap; fetch the message for the rest. */
  truncated: boolean;
  snippet: string | null;
  headers: Record<string, string>;
  /** `contentId` / `inline`: an image the HTML shows itself (`<img src="cid:…">`), not a file to download. */
  attachments: { index: number; filename: string; contentType: string; size: number; contentId?: string; inline?: boolean }[];
  /** How the proxy read it: a reply or bounce correlated to one of its sends. */
  classified: {
    kind: 'reply' | 'bounce' | 'normal';
    correlatedJobId: string | null;
    bouncedMessageId: string | null;
  } | null;
}

export interface MessageReceivedPayloadV2 {
  event: 'message.received';
  account: AccountV2;
  message: MessageV2;
}

/** Mail sent from the mailbox itself (Gmail / Outlook UI, another client),
 *  seen in its Sent folder; never one of this proxy's own send jobs. v2 only. */
export interface MessageOutboundPayload {
  event: 'message.outbound';
  account: AccountV2;
  message: MessageV2;
}

export interface SendOutcomePayloadV2 {
  event: SendOutcomePayload['event'];
  account: AccountV2;
  send: SendOutcomePayload['send'] & {
    threadId: string | null;
    bounce?: NonNullable<SendOutcomePayload['send']['bounce']> & { originalMessageId: string | null };
  };
}

/** The body of a v2 delivery before the per-delivery `id` / `createdAt`. */
export type WebhookBodyV2 = MessageReceivedPayloadV2 | MessageOutboundPayload | SendOutcomePayloadV2;

export type WebhookPayload =
  | MessageReceivedPayload
  | SendOutcomePayload
  | WarmupPayload
  | MessageOutboundPayload;

/** Events only a v2 webhook can subscribe to. */
export const V2_ONLY_EVENTS = ['message.outbound'] as const;

/** Every event a webhook can subscribe to. */
export const WEBHOOK_EVENTS = [
  'message.received',
  'message.sent',
  'message.failed',
  'message.bounced',
  'message.replied',
  'message.outbound',
  'warmup.enabled',
  'warmup.disabled',
  'warmup.paused',
  'warmup.resumed',
  'warmup.throttled',
  'warmup.spam_detected',
  'warmup.rescued',
] as const;

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('::ffff:')) return isPrivateIp(lower.slice(7));
  return (
    lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe8') ||
    lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')
  );
}

export async function isPrivateWebhookTarget(url: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return true;
  }
  if (net.isIP(host)) return isPrivateIp(host);
  try {
    const results = await dns.lookup(host, { all: true });
    return results.length === 0 || results.some((r) => isPrivateIp(r.address));
  } catch {
    return true;
  }
}

// The owner's webhooks and those of every workspace the mailbox is shared
// with, org-wide or pinned to it.
function subscribedHooks(orgId: string, accountId: string, event: string, version?: 1 | 2) {
  const orgs = new Set([orgId, ...sharedOrgIds(accountId)]);
  return db
    .select()
    .from(schema.webhooks)
    .where(eq(schema.webhooks.active, 1))
    .all()
    .filter((w) => orgs.has(w.orgId))
    .filter((w) => w.accountId === null || w.accountId === accountId)
    .filter((w) => (JSON.parse(w.events) as string[]).includes(event))
    .filter((w) => version === undefined || w.payloadVersion === version);
}

/** Whether any active webhook of the org, or of a workspace the account is
 *  shared with, would receive this event for this account (optionally: at
 *  this payload version). Lets callers skip work that only feeds a webhook —
 *  the Sent-folder poll, the v2 thread lookup. */
export function hasSubscriber(orgId: string, accountId: string, event: string, version?: 1 | 2): boolean {
  return subscribedHooks(orgId, accountId, event, version).length > 0;
}

/** The serialised body one delivery carries. v2 bodies get the delivery id
 *  (stable across retries) and the creation time; events with no dedicated
 *  v2 shape (warmup) are the v1 shape plus those two and the account tags.
 *  `tags` are the receiving workspace's view of the account's tags and
 *  replace those in `v2` (a sharee has its own, accounts/shares.ts). */
export function deliveryBody(
  version: number,
  deliveryId: string,
  createdAt: number,
  payload: WebhookPayload,
  v2: WebhookBodyV2 | undefined,
  tags: string[],
): string {
  if (version !== 2) return JSON.stringify(payload);
  const { event, ...rest } = v2
    ? { ...v2, account: { ...v2.account, tags } }
    : { ...payload, account: { ...payload.account, tags } };
  return JSON.stringify({ id: deliveryId, event, createdAt: new Date(createdAt).toISOString(), ...rest });
}

// Fan an event out to every matching webhook (the account's org and the
// workspaces it is shared with)
// as a persisted delivery row. `v2` is the richer body v2 webhooks receive;
// v1 webhooks keep the original `payload` (and never get v2-only events).
export function dispatchEvent(payload: WebhookPayload, orgId: string, v2?: WebhookBodyV2): number {
  const hooks = subscribedHooks(orgId, payload.account.id, payload.event).filter(
    (w) => w.payloadVersion === 2 || !(V2_ONLY_EVENTS as readonly string[]).includes(payload.event),
  );
  if (hooks.length === 0) return 0;
  const account = hooks.some((w) => w.payloadVersion === 2) ? accountRow(payload.account.id) : undefined;
  const tagsByOrg = new Map<string, string[]>();
  const tagsOf = (hookOrgId: string): string[] => {
    if (!account) return [];
    if (!tagsByOrg.has(hookOrgId)) tagsByOrg.set(hookOrgId, tagsFor(account, hookOrgId));
    return tagsByOrg.get(hookOrgId)!;
  };
  const now = Date.now();
  for (const hook of hooks) {
    const id = nanoid();
    const tags = hook.payloadVersion === 2 ? tagsOf(hook.orgId) : [];
    db.insert(schema.webhookDeliveries)
      .values({
        id,
        webhookId: hook.id,
        event: payload.event,
        payloadJson: deliveryBody(hook.payloadVersion, id, now, payload, v2, tags),
        status: 'pending',
        nextAttemptAt: now,
        createdAt: now,
      })
      .run();
  }
  deliveryEvents.emit('enqueued');
  return hooks.length;
}

function accountRow(accountId: string) {
  return db
    .select({ id: schema.accounts.id, orgId: schema.accounts.orgId, tagsJson: schema.accounts.tagsJson })
    .from(schema.accounts)
    .where(eq(schema.accounts.id, accountId))
    .get();
}

/** The v2 account block for a payload. */
export function accountV2(account: Pick<Account, 'id' | 'email' | 'provider' | 'tagsJson'>): AccountV2 {
  return { id: account.id, email: account.email, provider: account.provider, tags: parseTags(account.tagsJson) };
}

/** The v2 body of a send outcome: the v1 `send` block plus the provider
 *  thread, the account tags and (bounces) the Message-ID that bounced. */
export function sendOutcomeV2(
  account: Pick<Account, 'id' | 'email' | 'provider' | 'tagsJson'>,
  payload: SendOutcomePayload,
  job: { providerThreadId: string | null; messageId: string | null },
): SendOutcomePayloadV2 {
  const { bounce, ...send } = payload.send;
  return {
    event: payload.event,
    account: accountV2(account),
    send: {
      ...send,
      threadId: job.providerThreadId,
      ...(bounce ? { bounce: { ...bounce, originalMessageId: job.messageId } } : {}),
    },
  };
}

/**
 * v2 signature header value: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret,
 * "<t>.<raw body>")>`. The timestamp is inside the signed string, so a
 * receiver that rejects stale `t` values is safe against replays.
 */
export function signatureV2(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  const mac = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${mac}`;
}

/** Reference verifier for v2 signatures (what a receiver should do). */
export function verifySignatureV2(
  header: string | null | undefined,
  secret: string,
  body: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!header) return false;
  const parts = new Map(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as [string, string];
    }),
  );
  const t = Number(parts.get('t'));
  const given = parts.get('v1');
  if (!Number.isInteger(t) || !given || Math.abs(nowSeconds - t) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** v1 signature header value: `sha256=<hex HMAC-SHA256(secret, raw body)>`. */
export function signatureV1(secret: string, body: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

function claimDeliveries(limit = 10): WebhookDelivery[] {
  const rows = sqlite
    .prepare(
      `UPDATE webhook_deliveries SET status = 'delivering', locked_at = @now
       WHERE id IN (
         SELECT id FROM webhook_deliveries
         WHERE status = 'pending' AND next_attempt_at <= @now
         ORDER BY next_attempt_at LIMIT @limit
       )
       RETURNING *`,
    )
    .all({ now: Date.now(), limit }) as Record<string, unknown>[];
  return rows.map(
    (r) =>
      ({
        id: r.id,
        webhookId: r.webhook_id,
        event: r.event,
        payloadJson: r.payload_json,
        status: r.status,
        attempts: r.attempts,
        nextAttemptAt: r.next_attempt_at,
        lockedAt: r.locked_at,
        responseStatus: r.response_status,
        lastError: r.last_error,
        createdAt: r.created_at,
        deliveredAt: r.delivered_at,
      }) as WebhookDelivery,
  );
}

export async function deliverOne(delivery: WebhookDelivery): Promise<void> {
  const hook = db
    .select()
    .from(schema.webhooks)
    .where(eq(schema.webhooks.id, delivery.webhookId))
    .get();
  const fail = (error: string, responseStatus: number | null) => {
    const attempts = delivery.attempts + 1;
    const exhausted = attempts >= MAX_DELIVERY_ATTEMPTS;
    logActivity({
      category: 'webhook',
      action: exhausted ? 'delivery-exhausted' : 'delivery-retry',
      status: 'failed',
      orgId: hook?.orgId,
      detail: `webhook=${delivery.webhookId} url=${hook?.url ?? '?'} attempt=${attempts}`,
      error,
    });
    db.update(schema.webhookDeliveries)
      .set({
        status: exhausted ? 'failed' : 'pending',
        attempts,
        nextAttemptAt: Date.now() + backoffMs(attempts),
        lockedAt: null,
        responseStatus,
        lastError: error.slice(0, 500),
      })
      .where(eq(schema.webhookDeliveries.id, delivery.id))
      .run();
  };
  if (!hook || !hook.active) {
    db.update(schema.webhookDeliveries)
      .set({ status: 'failed', lastError: 'Webhook removed or inactive', lockedAt: null })
      .where(eq(schema.webhookDeliveries.id, delivery.id))
      .run();
    return;
  }
  if (!config.WEBHOOKS_ALLOW_PRIVATE && (await isPrivateWebhookTarget(hook.url))) {
    fail('Target resolves to a private address', null);
    return;
  }
  const body = delivery.payloadJson;
  // Signed per attempt: the v2 timestamp must be fresh on every retry.
  const secret = decryptSecret(hook.secretEnc);
  const signature = hook.payloadVersion === 2 ? signatureV2(secret, body) : signatureV1(secret, body);
  try {
    const res = await fetch(hook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'OutreachEmailMCP-Webhooks/1.0',
        'X-OutreachEmailMCP-Event': delivery.event,
        'X-OutreachEmailMCP-Delivery': delivery.id,
        'X-OutreachEmailMCP-Signature': signature,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      logActivity({
        category: 'webhook',
        action: 'delivered',
        status: 'ok',
        orgId: hook.orgId,
        detail: `webhook=${delivery.webhookId} url=${hook.url} status=${res.status}`,
      });
      db.update(schema.webhookDeliveries)
        .set({
          status: 'delivered',
          attempts: delivery.attempts + 1,
          responseStatus: res.status,
          lockedAt: null,
          deliveredAt: Date.now(),
          lastError: null,
        })
        .where(eq(schema.webhookDeliveries.id, delivery.id))
        .run();
    } else {
      fail(`HTTP ${res.status}`, res.status);
    }
  } catch (err) {
    fail(String(err), null);
  }
}

let running = false;

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const claimed = claimDeliveries();
      if (claimed.length === 0) break;
      await Promise.allSettled(claimed.map(deliverOne));
    }
  } catch (err) {
    logger.error({ err: String(err) }, 'webhook delivery tick failed');
  } finally {
    running = false;
  }
}

export function startWebhookWorker(): () => void {
  // Recover deliveries stuck in 'delivering' from a previous crash
  sqlite
    .prepare(`UPDATE webhook_deliveries SET status = 'pending', locked_at = NULL WHERE status = 'delivering'`)
    .run();
  const interval = setInterval(tick, 2000);
  interval.unref();
  deliveryEvents.on('enqueued', tick);
  return () => {
    clearInterval(interval);
    deliveryEvents.off('enqueued', tick);
  };
}
