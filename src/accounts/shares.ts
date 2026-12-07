/**
 * Sharing a mailbox with another workspace without moving it.
 *
 * A mailbox has one owner (accounts.org_id) and may be shared with any number
 * of other workspaces (account_shares). A sharee can use the mailbox: read it
 * (detail, messages, threads, send log, warmup status), send through it,
 * receive its webhooks (org-wide and pinned) and pin webhooks to it. It can
 * also tag it, but only tags with a share prefix (`bz:`, `bzl:`): those are
 * how an embedding product assigns a mailbox. A sharee's share tags live on
 * its share row, not on the mailbox, so each workspace has its own: the
 * owner's tags (and its connect-link claims) never see them, and a sharee
 * sees the owner's tags minus the owner's share-prefixed ones. Deleting, pausing/resuming, names, SMTP credentials, OAuth
 * reconnect, warmup control and stats stay with the owner.
 */

import { and, desc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { getOrg } from '../tenancy/orgs.js';
import { logActivity } from '../observability/activity.js';
import { normalizeTags, parseTags } from './tags.js';
import type { Account } from '../db/schema.js';

export type AccountAccess = 'owner' | 'shared';

/** Tag prefixes a sharee may add and remove; matched case-insensitively. */
export const SHARE_TAG_PREFIXES = ['bz:', 'bzl:'] as const;

export class ShareError extends Error {
  constructor(message: string, readonly status: 404) {
    super(message);
  }
}

export function isShareTag(tag: string): boolean {
  const t = tag.toLowerCase();
  return SHARE_TAG_PREFIXES.some((p) => t.startsWith(p));
}

export function isSharedWith(accountId: string, orgId: string): boolean {
  return !!db
    .select({ accountId: schema.accountShares.accountId })
    .from(schema.accountShares)
    .where(and(eq(schema.accountShares.accountId, accountId), eq(schema.accountShares.orgId, orgId)))
    .get();
}

/** How `orgId` may reach this mailbox; null = not at all. */
export function accountAccess(account: Pick<Account, 'id' | 'orgId'>, orgId: string): AccountAccess | null {
  if (account.orgId === orgId) return 'owner';
  return isSharedWith(account.id, orgId) ? 'shared' : null;
}

/** The workspaces a mailbox is shared with (its owner not included). */
export function sharedOrgIds(accountId: string): string[] {
  return db
    .select({ orgId: schema.accountShares.orgId })
    .from(schema.accountShares)
    .where(eq(schema.accountShares.accountId, accountId))
    .all()
    .map((r) => r.orgId);
}

/** The mailboxes shared with a workspace (not the ones it owns), newest first. */
export function accountsSharedWith(orgId: string): Account[] {
  return db
    .select({ account: schema.accounts })
    .from(schema.accountShares)
    .innerJoin(schema.accounts, eq(schema.accounts.id, schema.accountShares.accountId))
    .where(eq(schema.accountShares.orgId, orgId))
    .orderBy(desc(schema.accounts.createdAt))
    .all()
    .map((r) => r.account);
}

/** accountId → the workspaces it is shared with, for every shared mailbox. */
export function allShares(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of db.select().from(schema.accountShares).all()) {
    out.set(r.accountId, [...(out.get(r.accountId) ?? []), r.orgId]);
  }
  return out;
}

/**
 * The mailbox's tags as `orgId` sees them. The owner: the mailbox's own
 * tags. A sharee: the owner's tags without the share-prefixed ones, plus its
 * own share tags.
 */
export function tagsFor(account: Pick<Account, 'id' | 'orgId' | 'tagsJson'>, orgId: string): string[] {
  const own = parseTags(account.tagsJson);
  if (account.orgId === orgId) return own;
  const row = db
    .select({ tagsJson: schema.accountShares.tagsJson })
    .from(schema.accountShares)
    .where(and(eq(schema.accountShares.accountId, account.id), eq(schema.accountShares.orgId, orgId)))
    .get();
  return normalizeTags([...own.filter((t) => !isShareTag(t)), ...parseTags(row?.tagsJson)], Infinity);
}

/**
 * Set a sharee's share tags to exactly the share-prefixed ones in
 * `requested`. Anything else is ignored, so it can send back the full list
 * it read. Returns the tags as the sharee now sees them.
 */
export function setSharedTags(account: Account, orgId: string, requested: string[]): string[] {
  const list = normalizeTags(requested.filter(isShareTag));
  db.update(schema.accountShares)
    .set({ tagsJson: list.length ? JSON.stringify(list) : null })
    .where(and(eq(schema.accountShares.accountId, account.id), eq(schema.accountShares.orgId, orgId)))
    .run();
  return tagsFor(account, orgId);
}

/**
 * Share a mailbox with a workspace. Idempotent; sharing with the owner is a
 * no-op. `changed` says whether a row was added.
 */
export function shareAccount(orgId: string, accountId: string): { account: Account; changed: boolean } {
  if (!getOrg(orgId)) throw new ShareError('Workspace not found', 404);
  const account = db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).get();
  if (!account) throw new ShareError('Unknown account', 404);
  if (account.orgId === orgId) return { account, changed: false };
  const res = db
    .insert(schema.accountShares)
    .values({ accountId, orgId, createdAt: Date.now() })
    .onConflictDoNothing()
    .run();
  const changed = res.changes > 0;
  if (changed) {
    logActivity({
      category: 'api',
      action: 'share',
      status: 'ok',
      orgId: account.orgId,
      accountId,
      accountEmail: account.email,
      detail: `shared with workspace ${orgId}`,
    });
  }
  return { account, changed };
}

/**
 * Stop sharing a mailbox with a workspace. Idempotent. Its share tags go
 * with the share row, and webhooks that workspace pinned to the mailbox go
 * too: they would otherwise come back to
 * life on a later share, aimed at whatever the subscriber has become.
 */
export function unshareAccount(orgId: string, accountId: string): { account: Account; changed: boolean } {
  if (!getOrg(orgId)) throw new ShareError('Workspace not found', 404);
  const account = db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).get();
  if (!account) throw new ShareError('Unknown account', 404);
  const res = db
    .delete(schema.accountShares)
    .where(and(eq(schema.accountShares.accountId, accountId), eq(schema.accountShares.orgId, orgId)))
    .run();
  const changed = res.changes > 0;
  if (changed) {
    db.delete(schema.webhooks)
      .where(and(eq(schema.webhooks.accountId, accountId), eq(schema.webhooks.orgId, orgId)))
      .run();
    logActivity({
      category: 'api',
      action: 'unshare',
      status: 'ok',
      orgId: account.orgId,
      accountId,
      accountEmail: account.email,
      detail: `no longer shared with workspace ${orgId}`,
    });
  }
  return { account, changed };
}
