/**
 * Pausing and resuming a mailbox from the API (an embedding product releasing
 * a mailbox its customer no longer uses, or taking it back). `disabled` stops
 * polling, warmup and sends through the existing status checks; `active` is
 * only reachable from `disabled` — an `auth_error` mailbox needs a reconnect.
 */

import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';

/**
 * lastError of a mailbox paused through the API. Lets readers tell a
 * deliberate pause from a provider-side breakage (no vendor ticket for it).
 */
export const DISABLED_BY_API = 'Paused through the API';

export type StatusChange = 'active' | 'disabled';

export function setAccountStatus(
  account: { id: string; status: string },
  status: StatusChange,
): { ok: true; changed: boolean } | { ok: false; error: string } {
  if (account.status === status) return { ok: true, changed: false };
  if (status === 'active' && account.status !== 'disabled') {
    return { ok: false, error: 'Only a disabled mailbox can be re-enabled; reconnect it instead' };
  }
  db.update(schema.accounts)
    .set({
      status,
      lastError: status === 'disabled' ? DISABLED_BY_API : null,
      updatedAt: Date.now(),
    })
    .where(eq(schema.accounts.id, account.id))
    .run();
  return { ok: true, changed: true };
}
