/**
 * One connection per address. When an address is reconnected on the other
 * provider (the vendor rebuilt the domain on Microsoft instead of Google, or
 * the reverse), the existing account row is switched in place instead of a
 * second account being created. Its id stays, so everything that hangs off
 * it stays: proxy SMTP/IMAP logins (sequencers keep the credentials they
 * have), tags, shares, webhooks, warmup settings, the Instantly link, send
 * history and activity.
 *
 * What belonged to the old mailbox is dropped: its OAuth tokens, the inbound
 * cursor, provider-backed IMAP index rows (their ids point into the old
 * mailbox) and pending warmup tasks. UIDVALIDITY is bumped so IMAP clients
 * throw away their cached UIDs and resync.
 */

import { and, eq, isNull } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import type { Account } from '../db/schema.js';
import { logActivity } from '../observability/activity.js';
import { logger } from '../logger.js';
import { purgeAccountTasks } from '../warmup/tasks.js';
import { nextUidValidity } from '../imap/index-store.js';

export function switchAccountProvider(
  account: Account,
  provider: Account['provider'],
  now = Date.now(),
): void {
  if (account.provider === provider) return;
  const from = account.provider;
  let dropped = 0;
  db.transaction((tx) => {
    tx.delete(schema.oauthTokens).where(eq(schema.oauthTokens.accountId, account.id)).run();
    tx.delete(schema.syncState).where(eq(schema.syncState.accountId, account.id)).run();
    dropped = tx
      .delete(schema.imapMessages)
      .where(and(eq(schema.imapMessages.accountId, account.id), isNull(schema.imapMessages.localPath)))
      .run().changes;
    tx.update(schema.accounts)
      .set({ provider, uidValidity: nextUidValidity(account, now), updatedAt: now })
      .where(eq(schema.accounts.id, account.id))
      .run();
  });
  purgeAccountTasks(account.id);
  logger.info({ accountId: account.id, email: account.email, from, to: provider, dropped }, 'mailbox moved to the other provider');
  logActivity({
    category: 'oauth',
    action: 'provider-switch',
    status: 'ok',
    orgId: account.orgId,
    accountId: account.id,
    accountEmail: account.email,
    detail: `moved from ${from} to ${provider}; logins, tags and settings kept, ${dropped} message(s) of the old mailbox forgotten`,
  });
}
