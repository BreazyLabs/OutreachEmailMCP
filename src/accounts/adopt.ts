/**
 * Move a connected mailbox from one workspace into another.
 *
 * Everything that hangs off the account (tokens, SMTP credentials, send jobs,
 * sync state, warmup state) is keyed on the account id and follows it
 * untouched. The one thing that is org-scoped AND account-scoped is a
 * webhook pinned to this account: after the move it would fire for a
 * workspace the subscriber no longer belongs to, so such webhooks in the
 * OLD workspace are deleted rather than left dangling (a nulled account_id
 * would silently widen them to every mailbox in that workspace instead).
 * Workspaces the mailbox is shared with keep their share and webhooks; a
 * share with the workspace it moves into is dropped (it owns it now).
 */

import { and, eq, notInArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { assertOrgActive, getOrg } from '../tenancy/orgs.js';
import { allShares, sharedOrgIds } from './shares.js';
import { parseTags, setAccountTags } from './tags.js';
import { logActivity } from '../observability/activity.js';
import type { Account } from '../db/schema.js';

export class AdoptError extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
  }
}

export function adoptAccount(targetOrgId: string, accountId: string): { account: Account; fromOrgId: string } {
  if (!getOrg(targetOrgId)) throw new AdoptError('Workspace not found', 404);
  const account = db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).get();
  if (!account) throw new AdoptError('Unknown account', 404);
  const fromOrgId = account.orgId;
  if (fromOrgId === targetOrgId) return { account, fromOrgId };
  // Throws OrgSuspendedError when the target is suspended; the caller maps it.
  assertOrgActive(targetOrgId);
  const now = Date.now();
  // Share tags the new owner set while it was a sharee move onto the mailbox.
  const share = db
    .select({ tagsJson: schema.accountShares.tagsJson })
    .from(schema.accountShares)
    .where(and(eq(schema.accountShares.accountId, accountId), eq(schema.accountShares.orgId, targetOrgId)))
    .get();
  const shareTags = parseTags(share?.tagsJson);
  db.update(schema.accounts).set({ orgId: targetOrgId, updatedAt: now }).where(eq(schema.accounts.id, accountId)).run();
  if (shareTags.length) setAccountTags(accountId, [...parseTags(account.tagsJson), ...shareTags]);
  // The new owner no longer needs a share; the other sharees keep theirs.
  db.delete(schema.accountShares)
    .where(and(eq(schema.accountShares.accountId, accountId), eq(schema.accountShares.orgId, targetOrgId)))
    .run();
  const keep = [targetOrgId, ...sharedOrgIds(accountId)];
  db.delete(schema.webhooks)
    .where(and(eq(schema.webhooks.accountId, accountId), notInArray(schema.webhooks.orgId, keep)))
    .run();
  logActivity({
    category: 'api',
    action: 'adopt',
    status: 'ok',
    orgId: targetOrgId,
    accountId,
    accountEmail: account.email,
    detail: `moved from workspace ${fromOrgId}`,
  });
  const fresh = db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).get() ?? account;
  return { account: fresh, fromOrgId };
}

/** Every mailbox on the instance: the workspace that owns it and those it is shared with. */
export function listAllAccounts(): {
  id: string;
  email: string;
  provider: Account['provider'];
  status: Account['status'];
  lastError: string | null;
  createdAt: number;
  orgId: string;
  orgName: string | null;
  sharedWith: string[];
}[] {
  const shares = allShares();
  return db
    .select({
      id: schema.accounts.id,
      email: schema.accounts.email,
      provider: schema.accounts.provider,
      status: schema.accounts.status,
      lastError: schema.accounts.lastError,
      createdAt: schema.accounts.createdAt,
      orgId: schema.accounts.orgId,
      orgName: schema.orgs.name,
    })
    .from(schema.accounts)
    .leftJoin(schema.orgs, eq(schema.orgs.id, schema.accounts.orgId))
    .orderBy(schema.accounts.createdAt)
    .all()
    .map((a) => ({ ...a, sharedWith: shares.get(a.id) ?? [] }));
}
