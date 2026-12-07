/**
 * A mailbox address that moves to the other provider (the vendor rebuilt
 * the domain on Microsoft instead of Google, or the reverse) comes back as a
 * second account: accounts are unique per (provider, email). Sequencers
 * still hold the SMTP/IMAP login of the old account, which can no longer
 * reach anything. The new account succeeds the old one:
 *
 *   - the old account's live proxy logins move to the new account, so the
 *     sequencer keeps working with the credentials it already has (its
 *     IMAP sees a new UIDVALIDITY and resyncs, as it should: different
 *     mailbox);
 *   - the old account's tags are merged into the new one;
 *   - the old account is disabled, its warmup enrollment switched off, so
 *     nothing (exports, pool, sweeps) keeps treating it as a mailbox.
 *
 * Only an old account that is not active is succeeded: two working
 * accounts for one address are left alone.
 */

import { and, eq, isNull, ne } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { logActivity } from '../observability/activity.js';
import { logger } from '../logger.js';
import { parseTags } from './tags.js';
import type { Account } from '../db/schema.js';
import { disableWarmup, getWarmupAccount } from '../warmup/state.js';

export interface Succession {
  fromAccountId: string;
  toAccountId: string;
  email: string;
  movedCredentials: number;
}

/** Succeed every inactive same-address account in the new account's workspace. */
export function succeedPredecessors(newAccountId: string, now = Date.now()): Succession[] {
  const fresh = db.select().from(schema.accounts).where(eq(schema.accounts.id, newAccountId)).get();
  if (!fresh || fresh.status !== 'active') return [];
  const olds = db
    .select()
    .from(schema.accounts)
    .where(and(eq(schema.accounts.orgId, fresh.orgId), ne(schema.accounts.id, fresh.id)))
    .all()
    .filter((a) => a.email.toLowerCase() === fresh.email.toLowerCase() && a.provider !== fresh.provider)
    // A broken account, or a disabled one still holding logins; one already
    // handed over (disabled, no live logins) is done.
    .filter((a) => a.status === 'auth_error' || (a.status === 'disabled' && hasLiveCredential(a.id)));
  return olds.map((old) => succeed(old, fresh, now));
}

function hasLiveCredential(accountId: string): boolean {
  return !!db
    .select({ id: schema.smtpCredentials.id })
    .from(schema.smtpCredentials)
    .where(and(eq(schema.smtpCredentials.accountId, accountId), isNull(schema.smtpCredentials.revokedAt)))
    .get();
}

function succeed(old: Account, fresh: Account, now: number): Succession {
  let moved = 0;
  db.transaction((tx) => {
    moved = tx
      .update(schema.smtpCredentials)
      .set({ accountId: fresh.id })
      .where(and(eq(schema.smtpCredentials.accountId, old.id), isNull(schema.smtpCredentials.revokedAt)))
      .run().changes;
    const tags = [...new Set([...parseTags(fresh.tagsJson), ...parseTags(old.tagsJson)])];
    tx.update(schema.accounts)
      .set({ tagsJson: tags.length ? JSON.stringify(tags) : fresh.tagsJson, updatedAt: now })
      .where(eq(schema.accounts.id, fresh.id))
      .run();
    tx.update(schema.accounts)
      .set({
        status: 'disabled',
        lastError: `Replaced by the ${fresh.provider} account for this address (${new Date(now).toISOString().slice(0, 10)})`,
        updatedAt: now,
      })
      .where(eq(schema.accounts.id, old.id))
      .run();
  });
  if (getWarmupAccount(old.id)?.enabled) disableWarmup(old.id);
  logger.info({ from: old.id, to: fresh.id, email: fresh.email, moved }, 'account succeeded by a reconnect on the other provider');
  logActivity({
    category: 'oauth',
    action: 'succeed',
    status: 'ok',
    orgId: fresh.orgId,
    accountId: fresh.id,
    accountEmail: fresh.email,
    detail: `took over ${moved} login(s) and tags from the ${old.provider} account ${old.id}, which is now disabled`,
  });
  return { fromAccountId: old.id, toAccountId: fresh.id, email: fresh.email, movedCredentials: moved };
}

/** Instance-wide pass for pairs that already exist (run on election). */
export function succeedAllPredecessors(now = Date.now()): Succession[] {
  const active = db.select({ id: schema.accounts.id }).from(schema.accounts).where(eq(schema.accounts.status, 'active')).all();
  const out: Succession[] = [];
  for (const a of active) out.push(...succeedPredecessors(a.id, now));
  return out;
}
