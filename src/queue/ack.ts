/**
 * Delivery-before-acknowledgement for submissions whose client counts a
 * positive reply as "sent" (SMTP: a sequencer marks the step done on 250).
 *
 * The submission is queued as usual (the leader's worker sends it, on
 * whichever replica holds the lease) and the session waits here until the
 * provider has accepted it. Every way out is truthful:
 *
 *   sent       the provider took it                      -> 250
 *   failed     the provider refused it for good          -> 5xx
 *   not-sent   we stopped it before it left: the mailbox
 *              lost its grant, or it did not go out in
 *              time (the job is cancelled, atomically,
 *              while still queued, so it can never go
 *              out later behind the client's back)       -> 4xx, client retries
 *   unknown    a send was in flight past the hard limit  -> 4xx; a resubmission
 *              with the same Message-ID is matched to
 *              this job instead of sending twice
 */

import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { db, sqlite, schema } from '../db/index.js';
import { inactiveMessage } from '../smtp/credentials.js';

export type DeliveryOutcome =
  | { kind: 'sent'; jobId: string; providerMessageId: string | null }
  | { kind: 'failed'; jobId: string; error: string }
  | { kind: 'not-sent'; jobId: string; error: string }
  | { kind: 'unknown'; jobId: string };

export interface AwaitOptions {
  /** Stop waiting for a job that has not started sending by then (it is cancelled). */
  timeoutMs: number;
  /** Stop waiting for a job that is mid-send by then. */
  hardTimeoutMs: number;
  pollMs?: number;
}

/**
 * Cancel a job that has not been picked up yet. False when a worker already
 * claimed it (it is sending or done): then it must be waited for, not
 * abandoned.
 */
export function cancelQueuedJob(jobId: string, reason: string): boolean {
  const row = sqlite
    .prepare(
      `UPDATE send_jobs SET status = 'cancelled', last_error = ?, locked_at = NULL, locked_by = NULL
       WHERE id = ? AND status = 'queued' RETURNING raw_path`,
    )
    .get(reason.slice(0, 1000), jobId) as { raw_path: string | null } | undefined;
  if (!row) return false;
  if (row.raw_path) {
    try {
      fs.unlinkSync(row.raw_path);
    } catch {
      /* already gone */
    }
    sqlite.prepare(`UPDATE send_jobs SET raw_path = NULL WHERE id = ?`).run(jobId);
  }
  return true;
}

export async function awaitDelivery(jobId: string, opts: AwaitOptions): Promise<DeliveryOutcome> {
  const started = Date.now();
  const pollMs = opts.pollMs ?? 200;
  for (;;) {
    const job = db.select().from(schema.sendJobs).where(eq(schema.sendJobs.id, jobId)).get();
    if (!job) return { kind: 'not-sent', jobId, error: 'The submission disappeared before it was sent' };
    const elapsed = Date.now() - started;
    switch (job.status) {
      case 'sent':
        return { kind: 'sent', jobId, providerMessageId: job.providerMessageId };
      case 'failed':
        return { kind: 'failed', jobId, error: job.lastError ?? 'The provider refused the message' };
      case 'cancelled':
        return { kind: 'not-sent', jobId, error: job.lastError ?? 'The submission was cancelled before it was sent' };
      case 'queued': {
        const account = db.select().from(schema.accounts).where(eq(schema.accounts.id, job.accountId)).get();
        if (!account || account.status !== 'active') {
          const error = account ? inactiveMessage(account) : 'The mailbox no longer exists';
          if (cancelQueuedJob(jobId, `Not sent: ${error}`)) return { kind: 'not-sent', jobId, error };
          break; // claimed in the meantime: wait for the result
        }
        if (elapsed >= opts.timeoutMs) {
          const why = job.lastError ? ` (last error: ${job.lastError.slice(0, 200)})` : '';
          const error = `Not sent within ${Math.round(opts.timeoutMs / 1000)}s${why}`;
          if (cancelQueuedJob(jobId, `Not sent: ${error}`)) return { kind: 'not-sent', jobId, error };
        }
        break;
      }
      case 'sending':
        if (elapsed >= opts.hardTimeoutMs) return { kind: 'unknown', jobId };
        break;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * Submissions whose client is no longer waiting: an SMTP job still queued
 * long after the session's wait would have ended was left behind by a crash
 * or a dropped connection, and its client never heard "sent". Sending it now
 * would be mail the sequencer does not know about. Also clears the backlog
 * from before acknowledgement waited for delivery.
 */
export function cancelAbandonedSubmissions(olderThanMs: number, now = Date.now()): number {
  const rows = sqlite
    .prepare(`SELECT id FROM send_jobs WHERE status = 'queued' AND source = 'smtp' AND created_at < ?`)
    .all(now - olderThanMs) as { id: string }[];
  let n = 0;
  for (const r of rows) {
    if (cancelQueuedJob(r.id, 'Cancelled: no SMTP client was waiting for this submission any more')) n++;
  }
  return n;
}
