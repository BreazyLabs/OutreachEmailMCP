import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { nanoid } from 'nanoid';
import { and, asc, eq } from 'drizzle-orm';
import { simpleParser, type ParsedMail, type AddressObject } from 'mailparser';
import { db, sqlite, schema } from '../db/index.js';
import { providerFor } from '../providers/index.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { logActivity } from '../observability/activity.js';
import { isWarmupMessage } from '../warmup/identity.js';
import { isMailboxRecreated } from '../providers/errors.js';
import type { CanonicalFolder } from '../providers/types.js';
import type { Account, ImapMessage } from '../db/schema.js';

// Emits ('indexed', accountId) whenever new messages land — IMAP IDLE hooks this.
export const imapIndexEvents = new EventEmitter();
// One listener per open IMAP session; sequencers keep dozens of connections.
imapIndexEvents.setMaxListeners(0);

export interface EnvelopeAddress {
  name: string | null;
  address: string | null;
}

export interface CachedEnvelope {
  date: string | null;
  subject: string | null;
  from: EnvelopeAddress[];
  to: EnvelopeAddress[];
  cc: EnvelopeAddress[];
  messageId: string | null;
  inReplyTo: string | null;
}

function addresses(obj: AddressObject | AddressObject[] | undefined): EnvelopeAddress[] {
  const list = Array.isArray(obj) ? obj : obj ? [obj] : [];
  return list.flatMap((o) =>
    o.value.map((v) => ({ name: v.name || null, address: v.address ?? null })),
  );
}

export function envelopeFromParsed(parsed: ParsedMail): CachedEnvelope {
  return {
    date: parsed.date?.toISOString() ?? null,
    subject: parsed.subject ?? null,
    from: addresses(parsed.from),
    to: addresses(parsed.to),
    cc: addresses(parsed.cc),
    messageId: parsed.messageId ?? null,
    inReplyTo: parsed.inReplyTo ?? null,
  };
}

function nextUid(accountId: string, folder: string): number {
  const row = sqlite
    .prepare(
      `SELECT COALESCE(MAX(uid), 0) + 1 AS next FROM imap_messages WHERE account_id = ? AND folder = ?`,
    )
    .get(accountId, folder) as { next: number };
  return row.next;
}

function headerText(parsed: ParsedMail, name: string): string | null {
  const v = parsed.headers.get(name.toLowerCase());
  if (!v) return null;
  if (typeof v === 'string') return v;
  const asAny = v as { text?: string };
  return typeof asAny.text === 'string' ? asAny.text : String(v);
}

export function isIndexed(accountId: string, providerMessageId: string): boolean {
  return !!db
    .select({ id: schema.imapMessages.id })
    .from(schema.imapMessages)
    .where(
      and(
        eq(schema.imapMessages.accountId, accountId),
        eq(schema.imapMessages.providerMessageId, providerMessageId),
      ),
    )
    .get();
}

// Idempotent: returns the new row id, or null if already indexed. Warmup
// traffic is flagged at index time (decided here unless the caller already
// knows) so IMAP listings never show it.
export function indexMessage(
  accountId: string,
  providerMessageId: string,
  raw: Buffer,
  parsed: ParsedMail,
  folder = 'INBOX',
  localPath: string | null = null,
  warmup?: boolean,
): string | null {
  const isWarmup =
    warmup ??
    (localPath === null &&
      isWarmupMessage({
        messageId: parsed.messageId ?? null,
        header: (name) => headerText(parsed, name),
        subject: parsed.subject ?? null,
        text: parsed.text ?? null,
      }).warmup);
  const existing = db
    .select({ id: schema.imapMessages.id })
    .from(schema.imapMessages)
    .where(
      and(
        eq(schema.imapMessages.accountId, accountId),
        eq(schema.imapMessages.providerMessageId, providerMessageId),
      ),
    )
    .get();
  if (existing) return null;
  const id = nanoid();
  db.insert(schema.imapMessages)
    .values({
      id,
      accountId,
      folder,
      uid: nextUid(accountId, folder),
      providerMessageId,
      internalDate: parsed.date?.getTime() ?? Date.now(),
      size: raw.length,
      envelopeJson: JSON.stringify(envelopeFromParsed(parsed)),
      localPath,
      warmup: isWarmup ? 1 : 0,
      createdAt: Date.now(),
    })
    .run();
  if (!isWarmup) imapIndexEvents.emit('indexed', accountId);
  return id;
}

// One-time seed of recent INBOX messages so a freshly connected account isn't
// empty over IMAP until new mail arrives.
export async function backfillAccount(account: Account): Promise<void> {
  const state = db
    .select()
    .from(schema.syncState)
    .where(eq(schema.syncState.accountId, account.id))
    .get();
  if (state?.imapBackfilled) return;
  if (config.IMAP_BACKFILL_COUNT > 0) {
    const provider = providerFor(account.provider);
    let indexed = 0;
    let failures = 0;
    try {
      const { messages } = await provider.listMessages(account.id, {
        limit: config.IMAP_BACKFILL_COUNT,
      });
      // Oldest first so UIDs ascend with message age
      for (const summary of [...messages].reverse()) {
        try {
          const raw = await provider.getMessageRaw(account.id, summary.id);
          const parsed = await simpleParser(raw);
          if (indexMessage(account.id, summary.id, raw, parsed)) indexed++;
        } catch (err) {
          failures++;
          logger.warn(
            { account: account.email, messageId: summary.id, err: String(err) },
            'imap backfill: failed to index message',
          );
        }
      }
      logger.info({ account: account.email, count: messages.length }, 'imap backfill complete');
      logActivity({
        category: 'imap',
        action: 'backfill',
        status: failures > 0 ? 'failed' : 'ok',
        accountId: account.id,
        detail: `indexed=${indexed} of ${messages.length}${failures ? `, ${failures} message(s) skipped` : ''}`,
        error: failures > 0 ? `${failures} message(s) could not be fetched` : undefined,
      });
    } catch (err) {
      // The whole listing failed (e.g. rate-limited) — do NOT mark backfilled;
      // the next SELECT retries. Surface it on the activity page.
      logger.warn({ account: account.email, err: String(err) }, 'imap backfill failed');
      logActivity({
        category: 'imap',
        action: 'backfill',
        status: 'failed',
        accountId: account.id,
        detail: 'will retry on next mailbox open',
        error: String(err),
      });
      return; // retry on next SELECT
    }
  }
  db.insert(schema.syncState)
    .values({ accountId: account.id, cursor: null, imapBackfilled: 1 })
    .onConflictDoUpdate({ target: schema.syncState.accountId, set: { imapBackfilled: 1 } })
    .run();
}

// Warmup rows are never listed: a sequencer watching this mailbox must not
// see pool chatter as replies, and its own warmup tool must not "rescue" ours.
export function messagesFor(accountId: string, folder = 'INBOX'): ImapMessage[] {
  return db
    .select()
    .from(schema.imapMessages)
    .where(
      and(
        eq(schema.imapMessages.accountId, accountId),
        eq(schema.imapMessages.folder, folder),
        eq(schema.imapMessages.warmup, 0),
      ),
    )
    .orderBy(asc(schema.imapMessages.uid))
    .all();
}

export type FlagName = 'Seen' | 'Answered' | 'Flagged' | 'Deleted';
const FLAG_COLUMNS: Record<FlagName, 'seen' | 'answered' | 'flagged' | 'deleted'> = {
  Seen: 'seen',
  Answered: 'answered',
  Flagged: 'flagged',
  Deleted: 'deleted',
};

export function flagsOf(msg: ImapMessage): string[] {
  const flags: string[] = [];
  if (msg.seen) flags.push('\\Seen');
  if (msg.answered) flags.push('\\Answered');
  if (msg.flagged) flags.push('\\Flagged');
  if (msg.deleted) flags.push('\\Deleted');
  return flags;
}

// mode: 'set' replaces, 'add'/'remove' adjust. Flags are proxy-local only —
// the upstream mailbox is never modified (Gmail scope is read-only).
export function applyFlags(
  messageRowId: string,
  flagNames: FlagName[],
  mode: 'set' | 'add' | 'remove',
): void {
  const updates: Record<string, number> = {};
  if (mode === 'set') {
    for (const col of Object.values(FLAG_COLUMNS)) updates[col] = 0;
  }
  for (const name of flagNames) {
    updates[FLAG_COLUMNS[name]] = mode === 'remove' ? 0 : 1;
  }
  db.update(schema.imapMessages)
    .set(updates)
    .where(eq(schema.imapMessages.id, messageRowId))
    .run();
}

// Local-only expunge: drops \Deleted rows from the index (upstream untouched).
export function expunge(accountId: string, folder = 'INBOX'): number[] {
  const doomed = db
    .select()
    .from(schema.imapMessages)
    .where(
      and(
        eq(schema.imapMessages.accountId, accountId),
        eq(schema.imapMessages.folder, folder),
        eq(schema.imapMessages.deleted, 1),
      ),
    )
    .all();
  for (const msg of doomed) {
    if (msg.localPath) fs.rmSync(msg.localPath, { force: true });
    db.delete(schema.imapMessages).where(eq(schema.imapMessages.id, msg.id)).run();
  }
  return doomed.map((m) => m.uid);
}

export function distinctFolders(accountId: string): string[] {
  const rows = sqlite
    .prepare(`SELECT DISTINCT folder FROM imap_messages WHERE account_id = ?`)
    .all(accountId) as { folder: string }[];
  const folders = new Set(['INBOX', 'Spam', 'Sent', ...rows.map((r) => r.folder)]);
  return [...folders];
}

export function accountGrantedScopes(accountId: string): string {
  const row = db
    .select({ scopes: schema.oauthTokens.scopes })
    .from(schema.oauthTokens)
    .where(eq(schema.oauthTokens.accountId, accountId))
    .get();
  return row?.scopes ?? '';
}

// Sync a provider-backed folder's index against upstream: index messages we
// haven't seen, and (when we fetched the complete folder) drop rows for
// messages that left it. Locally-stored (APPENDed) rows are never dropped.
export async function syncProviderFolder(
  account: Account,
  folder: 'INBOX' | 'Spam' | 'Sent',
  limit: number,
): Promise<{ added: number; removed: number }> {
  const provider = providerFor(account.provider);
  const ids = await provider.listMessageIds(account.id, folder, limit);
  const idSet = new Set(ids);
  const existing = db
    .select()
    .from(schema.imapMessages)
    .where(
      and(eq(schema.imapMessages.accountId, account.id), eq(schema.imapMessages.folder, folder)),
    )
    .all();
  const known = new Set(existing.map((m) => m.providerMessageId));

  let added = 0;
  // Oldest-first so UIDs ascend with age
  for (const id of [...ids].reverse()) {
    if (known.has(id)) continue;
    try {
      const raw = await provider.getMessageRaw(account.id, id);
      const parsed = await simpleParser(raw);
      if (indexMessage(account.id, id, raw, parsed, folder)) added++;
    } catch (err) {
      if (isMailboxRecreated(err)) {
        resetMailboxIndex(account, String(err));
        return { added, removed: 0 };
      }
      logger.warn(
        { account: account.email, folder, messageId: id, err: String(err) },
        'folder sync: failed to index message',
      );
    }
  }

  let removed = 0;
  // Only reconcile removals when we saw the whole folder (partial listings
  // would falsely evict older messages beyond the window)
  if (ids.length < limit) {
    for (const row of existing) {
      if (row.localPath || idSet.has(row.providerMessageId)) continue;
      db.delete(schema.imapMessages).where(eq(schema.imapMessages.id, row.id)).run();
      removed++;
    }
  }
  return { added, removed };
}

// Drop a row whose upstream copy is gone (deleted, or moved and re-id'd behind
// our back). Keeping it would make every later command against that UID fail
// the same way, forever.
// --- The provider replaced the mailbox ---------------------------------------
//
// Premium Inboxes (or any admin) can re-provision a mailbox under the same
// address: new mailbox GUID, empty folders, same sign-in. Nothing fails loudly
// — tokens refresh, the poller re-anchors, new mail arrives — but every row we
// indexed before points at messages that no longer exist, so a sequencer's
// FETCH of its own history errors forever and it may stop using the mailbox.
// The fix is to forget the old mailbox and continue from the new one.

const RESET_DEBOUNCE_MS = 10 * 60_000;
const lastReset = new Map<string, number>();

/** Drops every provider-backed row for the account and rewinds its sync
 *  state, so the next SELECT backfills the new mailbox and the poller anchors
 *  there. Locally stored (APPENDed) rows survive. Returns how many rows went;
 *  0 when a reset already ran in the last ten minutes. */
export function resetMailboxIndex(account: Account, reason: string, now = Date.now()): number {
  if (now - (lastReset.get(account.id) ?? 0) < RESET_DEBOUNCE_MS) return 0;
  lastReset.set(account.id, now);
  const rows = db
    .select()
    .from(schema.imapMessages)
    .where(eq(schema.imapMessages.accountId, account.id))
    .all();
  let dropped = 0;
  for (const row of rows) {
    if (row.localPath) continue;
    db.delete(schema.imapMessages).where(eq(schema.imapMessages.id, row.id)).run();
    dropped++;
  }
  // UIDs restart from the surviving rows; clients must not map them onto
  // what they cached from the old mailbox.
  db.update(schema.accounts)
    .set({ uidValidity: nextUidValidity(account, now) })
    .where(eq(schema.accounts.id, account.id))
    .run();
  db.insert(schema.syncState)
    .values({ accountId: account.id, cursor: null, imapBackfilled: 0, lastPolledAt: null, lastError: null })
    .onConflictDoUpdate({
      target: schema.syncState.accountId,
      set: { cursor: null, imapBackfilled: 0, lastError: null },
    })
    .run();
  logger.warn({ account: account.email, dropped, reason }, 'mailbox re-created upstream; index reset');
  logActivity({
    category: 'imap',
    action: 'mailbox-reset',
    status: 'ok',
    accountId: account.id,
    detail: `The provider replaced the mailbox behind this address; ${dropped} stale message(s) forgotten, re-indexing from the new mailbox. Mail from before the switch is gone upstream.`,
  });
  return dropped;
}

export const PRUNE_INTERVAL_MS = 10 * 60_000;
const lastPrune = new Map<string, number>();

/** Drops index rows for messages that are no longer in the upstream folder,
 *  without indexing anything new (the poller owns that for INBOX). Only acts
 *  when the listing covered the whole folder, so a big mailbox is never
 *  trimmed to its newest page, and never on an empty listing, which is more
 *  likely a bad answer than an emptied mailbox. Rate-limited per folder. */
export async function pruneVanished(
  account: Account,
  folder: CanonicalFolder,
  limit: number,
  now = Date.now(),
): Promise<number> {
  const key = `${account.id}:${folder}`;
  if (limit <= 0 || now - (lastPrune.get(key) ?? 0) < PRUNE_INTERVAL_MS) return 0;
  lastPrune.set(key, now);
  const ids = await providerFor(account.provider).listMessageIds(account.id, folder, limit);
  if (ids.length === 0 || ids.length >= limit) return 0;
  const idSet = new Set(ids);
  const existing = db
    .select()
    .from(schema.imapMessages)
    .where(and(eq(schema.imapMessages.accountId, account.id), eq(schema.imapMessages.folder, folder)))
    .all();
  let removed = 0;
  for (const row of existing) {
    if (row.localPath || idSet.has(row.providerMessageId)) continue;
    db.delete(schema.imapMessages).where(eq(schema.imapMessages.id, row.id)).run();
    removed++;
  }
  if (removed > 0) {
    logger.info({ account: account.email, folder, removed }, 'pruned messages that left the folder upstream');
    logActivity({
      category: 'imap',
      action: 'folder-sync',
      status: 'ok',
      accountId: account.id,
      detail: `${folder}: -${removed} (no longer in the mailbox)`,
    });
  }
  return removed;
}

export function forgetMessage(row: ImapMessage): void {
  if (row.localPath) fs.rmSync(row.localPath, { force: true });
  db.delete(schema.imapMessages).where(eq(schema.imapMessages.id, row.id)).run();
}

// Reflect an upstream move in the index: new folder, fresh UID there, and the
// provider's replacement id when it reassigns ids (Graph does).
export function recordMove(
  row: ImapMessage,
  toFolder: string,
  newProviderMessageId: string | null,
): void {
  db.update(schema.imapMessages)
    .set({
      folder: toFolder,
      uid: nextUid(row.accountId, toFolder),
      providerMessageId: newProviderMessageId ?? row.providerMessageId,
    })
    .where(eq(schema.imapMessages.id, row.id))
    .run();
}

export function uidValidity(account: Pick<Account, 'createdAt' | 'uidValidity'>): number {
  return account.uidValidity ?? Math.max(1, Math.floor(account.createdAt / 1000));
}

/** A UIDVALIDITY strictly above the current one: the mailbox behind the
 *  address changed, so every UID a client cached is meaningless. */
export function nextUidValidity(account: Pick<Account, 'createdAt' | 'uidValidity'>, now = Date.now()): number {
  return Math.max(uidValidity(account) + 1, Math.floor(now / 1000));
}
