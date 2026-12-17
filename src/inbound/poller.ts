import { eq } from 'drizzle-orm';
import { simpleParser } from 'mailparser';
import { db, schema } from '../db/index.js';
import { providerFor } from '../providers/index.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { accountV2, dispatchEvent, hasSubscriber, type MessageV2 } from './webhooks.js';
import { messageV2 } from './payload-v2.js';
import { findRecentJobByMessageId } from '../queue/sendQueue.js';
import { isWarmupMessage } from '../warmup/identity.js';
import type { ParsedMail } from 'mailparser';
import { classifyInbound } from './classify.js';
import { findSendJobByMessageId, recordBounce, recordReply } from './correlate.js';
import { indexMessage, isIndexed, resetMailboxIndex } from '../imap/index-store.js';
import { logActivity } from '../observability/activity.js';
import { isMailboxUnavailable, isMailboxRecreated } from '../providers/errors.js';
import { onInboundMessage } from '../warmup/detector.js';
import { onWarmupBounce } from '../warmup/ledger.js';
import type { Account } from '../db/schema.js';

async function pollAccount(account: Account): Promise<void> {
  await pollInbox(account);
  await pollSpamFolder(account);
  await pollSentFolder(account);
}

/** Thread id for a v2 payload; a failed lookup costs only that field. */
async function threadIdOf(account: Account, messageId: string): Promise<string | null> {
  try {
    return (await providerFor(account.provider).getMessageMeta(account.id, messageId)).threadId;
  } catch (err) {
    logger.debug({ account: account.email, messageId, err: String(err) }, 'thread lookup failed');
    return null;
  }
}

function parsedIsWarmup(parsed: ParsedMail): boolean {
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

async function pollInbox(account: Account): Promise<void> {
  const provider = providerFor(account.provider);
  const state = db
    .select()
    .from(schema.syncState)
    .where(eq(schema.syncState.accountId, account.id))
    .get();

  let cursor = state?.cursor ?? null;
  if (!cursor) {
    cursor = await provider.initCursor(account.id);
    db.insert(schema.syncState)
      .values({ accountId: account.id, cursor, lastPolledAt: Date.now(), lastError: null })
      .onConflictDoUpdate({
        target: schema.syncState.accountId,
        set: { cursor, lastPolledAt: Date.now(), lastError: null },
      })
      .run();
    return; // first poll only anchors; new mail picked up next tick
  }

  const { newMessageIds, nextCursor } = await provider.pollChanges(account.id, cursor);
  // Cap per tick so a burst (or a re-anchor glitch) can't flood webhook targets
  const ids = newMessageIds.slice(0, 50);
  for (const messageId of ids) {
    // Graph's delta feed re-emits an item whenever it changes (we mark it
    // read, star it, move it); Gmail's history can repeat an id across a
    // re-anchor. An id already in the index has been fully handled: fetching
    // it again would fire webhooks twice and re-run the warmup detector on
    // mail it has already accounted for.
    if (isIndexed(account.id, messageId)) continue;
    try {
      const raw = await provider.getMessageRaw(account.id, messageId);
      const parsed = await simpleParser(raw);

      // Warmup traffic is recognised before anything else sees it: it is
      // indexed hidden for IMAP, never fires webhooks, and never counts as a
      // reply to a campaign. A person replying on a warmup thread is real
      // mail and stays visible, but closes that thread.
      const verdict = await onInboundMessage(account, messageId, parsed, raw);
      indexMessage(account.id, messageId, raw, parsed, 'INBOX', null, verdict.warmup);
      if (verdict.warmup) {
        logger.debug({ account: account.email, messageId }, 'warmup message indexed (hidden)');
        continue;
      }

      await deliverReceived(account, messageId, raw, parsed, 'INBOX', verdict.humanOnWarmupThread);
    } catch (err) {
      logger.warn(
        { account: account.email, messageId, err: String(err) },
        'failed to process inbound message',
      );
    }
  }

  db.update(schema.syncState)
    .set({ cursor: nextCursor, lastPolledAt: Date.now(), lastError: null })
    .where(eq(schema.syncState.accountId, account.id))
    .run();
}

/**
 * Classify one received message (bounce / reply correlation) and fire
 * message.received. Shared by the inbox and the spam-folder poll; the caller
 * has already indexed it and ruled out warmup traffic.
 */
async function deliverReceived(
  account: Account,
  messageId: string,
  raw: Buffer,
  parsed: ParsedMail,
  folder: 'INBOX' | 'Spam',
  humanOnWarmupThread: boolean,
): Promise<void> {
  // Delivery outcomes ride in on ordinary inbound mail: a DSN is the only
  // notice a bounce ever gets, and a reply is just mail that references
  // what we sent. Both still fire message.received as well — consumers
  // that only care about the mailbox should not have to know about this.
  const classified = classifyInbound(parsed, raw.toString());
  let classifiedV2: MessageV2['classified'] = { kind: 'normal', correlatedJobId: null, bouncedMessageId: null };
  if (classified.kind === 'bounce') {
    const job = findSendJobByMessageId(account.id, classified.originalMessageId);
    classifiedV2 = {
      kind: 'bounce',
      correlatedJobId: job?.id ?? null,
      bouncedMessageId: classified.originalMessageId,
    };
    if (job && job.source === 'warmup') {
      onWarmupBounce(job, classified.recipient, classified.diagnostic);
      indexMessage(account.id, messageId, raw, parsed, folder, null, true);
      return;
    }
    if (job) recordBounce(account, job, classified);
    else
      logger.info(
        { account: account.email, messageId, code: classified.code },
        'bounce received for an unknown send (not sent through this proxy)',
      );
  } else if (classified.kind === 'reply' && !humanOnWarmupThread) {
    const job = findSendJobByMessageId(account.id, classified.inReplyTo);
    classifiedV2 = {
      kind: 'reply',
      correlatedJobId: job && job.source !== 'warmup' ? job.id : null,
      bouncedMessageId: null,
    };
    if (job && job.source !== 'warmup')
      recordReply(account, job, {
        messageId,
        from: parsed.from?.text ?? null,
        snippet: (parsed.text ?? '').trim().slice(0, 200) || null,
      });
  }

  // v2 receivers get the whole message; the thread id costs one more
  // provider call, so it is only looked up when someone will read it.
  const v2 = hasSubscriber(account.orgId, account.id, 'message.received', 2)
    ? {
        event: 'message.received' as const,
        account: accountV2(account),
        message: messageV2({
          providerId: messageId,
          parsed,
          direction: 'in',
          folder: folder === 'Spam' ? 'spam' : 'inbox',
          threadId: await threadIdOf(account, messageId),
          classified: classifiedV2,
        }),
      }
    : undefined;
  const count = dispatchEvent(
    {
      event: 'message.received',
      account: { id: account.id, email: account.email, provider: account.provider },
      message: {
        id: messageId,
        from: parsed.from?.text ?? null,
        to: Array.isArray(parsed.to)
          ? parsed.to.map((t) => t.text).join(', ')
          : parsed.to?.text ?? null,
        subject: parsed.subject ?? null,
        date: parsed.date?.toISOString() ?? null,
        snippet: (parsed.text ?? '').trim().slice(0, 200) || null,
        hasAttachments: parsed.attachments.length > 0,
      },
    },
    account.orgId,
    v2,
  );
  logger.info(
    { account: account.email, messageId, webhooks: count },
    folder === 'Spam' ? 'new inbound message (spam folder)' : 'new inbound message',
  );
}

/**
 * Junk / Spam: a filter files many automated answers there (Outlook.com puts
 * contact-form auto-replies in Junk), and a consumer that only sees the inbox
 * never learns of them. When someone listens for message.received, follow the
 * spam folder with its own cursor and deliver what lands there as folder
 * 'spam'. Warmup traffic is left to the warmup spam sweep (it rescues and
 * accounts for it); our own sends are skipped. A failure here is logged and
 * retried next tick; it never stops the inbox poll.
 */
async function pollSpamFolder(account: Account): Promise<void> {
  if (!hasSubscriber(account.orgId, account.id, 'message.received')) return;
  const provider = providerFor(account.provider);
  try {
    const state = db
      .select()
      .from(schema.syncState)
      .where(eq(schema.syncState.accountId, account.id))
      .get();
    if (!state) return; // the inbox poll creates the row first
    if (!state.spamCursor) {
      const spamCursor = await provider.initCursor(account.id, 'Spam');
      db.update(schema.syncState)
        .set({ spamCursor })
        .where(eq(schema.syncState.accountId, account.id))
        .run();
      return; // anchors at "now"
    }
    const { newMessageIds, nextCursor } = await provider.pollChanges(account.id, state.spamCursor, 'Spam');
    for (const messageId of newMessageIds.slice(0, 50)) {
      if (isIndexed(account.id, messageId)) continue;
      try {
        const raw = await provider.getMessageRaw(account.id, messageId);
        const parsed = await simpleParser(raw);
        if (parsedIsWarmup(parsed) || isOwnSend(account.id, parsed)) continue;
        indexMessage(account.id, messageId, raw, parsed, 'Spam', null, false);
        await deliverReceived(account, messageId, raw, parsed, 'Spam', false);
      } catch (err) {
        logger.warn({ account: account.email, messageId, err: String(err) }, 'failed to process spam-folder message');
      }
    }
    db.update(schema.syncState)
      .set({ spamCursor: nextCursor })
      .where(eq(schema.syncState.accountId, account.id))
      .run();
  } catch (err) {
    logger.warn({ account: account.email, err: String(err) }, 'spam-folder poll failed');
  }
}

/**
 * Mail sent from the mailbox itself (the Gmail / Outlook UI, a phone) is
 * invisible to a consumer that only sees our send jobs. When the workspace
 * has a `message.outbound` webhook, follow the Sent folder with its own
 * cursor and report every message that is not one of our send jobs (warmup
 * included). A failure here is logged and retried next tick; it never stops
 * the inbox poll.
 */
async function pollSentFolder(account: Account): Promise<void> {
  if (!hasSubscriber(account.orgId, account.id, 'message.outbound', 2)) return;
  const provider = providerFor(account.provider);
  try {
    const state = db
      .select()
      .from(schema.syncState)
      .where(eq(schema.syncState.accountId, account.id))
      .get();
    if (!state) return; // the inbox poll creates the row first
    if (!state.sentCursor) {
      const sentCursor = await provider.initCursor(account.id, 'Sent');
      db.update(schema.syncState)
        .set({ sentCursor })
        .where(eq(schema.syncState.accountId, account.id))
        .run();
      return; // anchors at "now": mail sent before the webhook existed is not replayed
    }
    const { newMessageIds, nextCursor } = await provider.pollChanges(account.id, state.sentCursor, 'Sent');
    for (const messageId of newMessageIds.slice(0, 50)) {
      try {
        const raw = await provider.getMessageRaw(account.id, messageId);
        const parsed = await simpleParser(raw);
        if (isOwnSend(account.id, parsed) || parsedIsWarmup(parsed)) continue;
        const message = messageV2({
          providerId: messageId,
          parsed,
          direction: 'out',
          folder: 'sent',
          threadId: await threadIdOf(account, messageId),
          classified: null,
        });
        const payload = { event: 'message.outbound' as const, account: accountV2(account), message };
        const count = dispatchEvent(payload, account.orgId, payload);
        logger.info({ account: account.email, messageId, webhooks: count }, 'mailbox-sent message');
      } catch (err) {
        logger.warn({ account: account.email, messageId, err: String(err) }, 'failed to process sent message');
      }
    }
    db.update(schema.syncState)
      .set({ sentCursor: nextCursor })
      .where(eq(schema.syncState.accountId, account.id))
      .run();
  } catch (err) {
    logger.warn({ account: account.email, err: String(err) }, 'sent-folder poll failed');
  }
}

/** Our own send (API, SMTP or warmup) seen again in the Sent folder. */
export function isOwnSend(accountId: string, parsed: Pick<ParsedMail, 'messageId'>): boolean {
  return !!parsed.messageId && !!findRecentJobByMessageId(accountId, parsed.messageId, null);
}

// On-demand refresh for IMAP SELECT/NOOP so mailbox state is fresher than the
// poll interval; rate-limited per account.
const lastRefresh = new Map<string, number>();
export async function refreshAccountMailbox(account: Account, minIntervalMs = 15_000): Promise<void> {
  const last = lastRefresh.get(account.id) ?? 0;
  if (Date.now() - last < minIntervalMs) return;
  lastRefresh.set(account.id, Date.now());
  await pollAccount(account);
}

let running = false;

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const accounts = db
      .select()
      .from(schema.accounts)
      .where(eq(schema.accounts.status, 'active'))
      .all();
    for (const account of accounts) {
      try {
        await pollAccount(account);
      } catch (err) {
        db.update(schema.syncState)
          .set({ lastPolledAt: Date.now(), lastError: String(err).slice(0, 500) })
          .where(eq(schema.syncState.accountId, account.id))
          .run();
        // The provider swapped the mailbox under us: start over from the new one.
        if (isMailboxRecreated(err)) resetMailboxIndex(account, String(err));
        // An account with no mailbox behind it can never recover on its own,
        // so park it with the reason instead of failing every minute forever.
        if (isMailboxUnavailable(err)) {
          db.update(schema.accounts)
            .set({
              status: 'disabled',
              lastError:
                'No mailbox behind this account (unlicensed, on-premise, or mail not enabled). Reconnect once the provider side is fixed.',
              updatedAt: Date.now(),
            })
            .where(eq(schema.accounts.id, account.id))
            .run();
          logger.warn({ account: account.email }, 'account has no mailbox; polling disabled');
        }
        logger.warn({ account: account.email, err: String(err) }, 'inbound poll failed');
        logActivity({
          category: 'poll',
          action: 'inbox-poll',
          status: 'failed',
          accountId: account.id,
          error: String(err),
        });
      }
    }
  } finally {
    running = false;
  }
}

export function startInboundPoller(): () => void {
  const interval = setInterval(tick, config.POLL_INTERVAL * 1000);
  interval.unref();
  logger.info({ intervalSeconds: config.POLL_INTERVAL }, 'inbound poller started');
  return () => clearInterval(interval);
}
