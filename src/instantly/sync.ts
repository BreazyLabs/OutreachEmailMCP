/**
 * Keeps a workspace's Instantly account in step with the gateway.
 *
 * Instantly is matched to gateway mailboxes by address; only accounts that
 * Instantly reaches over custom IMAP/SMTP (provider_code 1, i.e. through
 * the gateway) are steered. Each pass:
 *
 *   gateway side broken (mailbox needs reconnecting, disabled, or its last
 *   sends all failed)      -> pause in Instantly, remember we did
 *   gateway side healthy   -> resume what we paused; when Instantly reports
 *                             a connection/sending error, mark it fixed
 *                             (backing off: 0, 15 min, 1 h, 4 h, then ask a
 *                             person)
 *                          -> warmup on/off as on the gateway
 *                          -> daily limit / sending gap as set on the gateway
 *
 * A mailbox a person paused in Instantly is never resumed by the sync.
 */

import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { db, schema } from '../db/index.js';
import { deleteIntegration, getIntegrationRow, getOwnIntegration, markIntegration, mask, orgsWithIntegration, setIntegration, type InstantlyConfig } from '../domains/integrations.js';
import { logActivity } from '../observability/activity.js';
import { logger } from '../logger.js';
import { namesFor } from '../accounts/profile.js';
import { proxyLoginFor } from '../export/accounts-csv.js';
import { advertisedPorts, inactiveMessage, smtpAdvertisedHost } from '../smtp/credentials.js';
import { InstantlyClient, INSTANTLY_STATUS, PROVIDER_CUSTOM, type InstantlyAccountView } from './client.js';
import type { Account, InstantlyAccount } from '../db/schema.js';

/** Waits before each successive mark-fixed while Instantly keeps reporting an error. */
export const FIX_BACKOFF_MS = [0, 15 * 60_000, 60 * 60_000, 4 * 3600_000];
/** Recent sends looked at for "the gateway → provider path is failing". */
const FAILURE_WINDOW_MS = 6 * 3600_000;
const FAILURE_RUN = 3;
/** A banned/suspended Instantly warmup is switched back on at most this often. */
export const WARMUP_RETRY_MS = 24 * 3600_000;

export type ClientFactory = (apiKey: string) => InstantlyClient;
let clientFactory: ClientFactory = (key) => new InstantlyClient(key);
/** Tests swap the HTTP client. */
export function setInstantlyClientFactory(f: ClientFactory | null): void {
  clientFactory = f ?? ((key) => new InstantlyClient(key));
}

export function instantlyClientFor(orgId: string): { client: InstantlyClient; cfg: InstantlyConfig } | null {
  const cfg = getOwnIntegration(orgId, 'instantly');
  return cfg ? { client: clientFactory(cfg.apiKey), cfg } : null;
}

// ---------------------------------------------------------------------------
// Gateway side

export type GatewayHealth = { ok: true } | { ok: false; reason: string };

/** Can the gateway send for this mailbox right now? */
export function gatewayHealth(account: Account, now = Date.now()): GatewayHealth {
  if (account.status !== 'active') return { ok: false, reason: inactiveMessage(account) };
  const recent = db
    .select({ status: schema.sendJobs.status, lastError: schema.sendJobs.lastError, createdAt: schema.sendJobs.createdAt })
    .from(schema.sendJobs)
    .where(
      and(
        eq(schema.sendJobs.accountId, account.id),
        ne(schema.sendJobs.source, 'warmup'),
        inArray(schema.sendJobs.status, ['sent', 'failed', 'cancelled']),
      ),
    )
    .orderBy(desc(schema.sendJobs.createdAt))
    .limit(FAILURE_RUN)
    .all()
    .filter((j) => j.createdAt > now - FAILURE_WINDOW_MS);
  const failedSend = (j: (typeof recent)[number]) => j.status === 'failed' || (j.status === 'cancelled' && (j.lastError ?? '').startsWith('Not sent'));
  if (recent.length === FAILURE_RUN && recent.every(failedSend)) {
    return { ok: false, reason: `Last ${FAILURE_RUN} sends failed: ${(recent[0]!.lastError ?? '').slice(0, 200)}` };
  }
  return { ok: true };
}

/** The gateway account an address resolves to: the active one, else the most recently touched. */
function accountsByEmail(orgId: string): Map<string, Account> {
  const map = new Map<string, Account>();
  for (const a of db.select().from(schema.accounts).where(eq(schema.accounts.orgId, orgId)).all()) {
    const key = a.email.toLowerCase();
    const cur = map.get(key);
    const rank = (x: Account) => (x.status === 'active' ? 1 : 0);
    if (!cur || rank(a) > rank(cur) || (rank(a) === rank(cur) && a.updatedAt > cur.updatedAt)) map.set(key, a);
  }
  return map;
}

// ---------------------------------------------------------------------------
// The pass

export interface SyncSummary {
  listed: number;
  matched: number;
  /** In Instantly over its own Google/Microsoft connection, not through the gateway. */
  direct: number;
  actions: string[];
  errors: string[];
}

const running = new Set<string>();

export async function syncInstantly(orgId: string, now = Date.now()): Promise<SyncSummary | null> {
  const ctx = instantlyClientFor(orgId);
  if (!ctx) return null;
  if (running.has(orgId)) return null;
  running.add(orgId);
  try {
    return await runPass(orgId, ctx.client, ctx.cfg, now);
  } finally {
    running.delete(orgId);
  }
}

async function runPass(orgId: string, client: InstantlyClient, cfg: InstantlyConfig, now: number): Promise<SyncSummary> {
  const summary: SyncSummary = { listed: 0, matched: 0, direct: 0, actions: [], errors: [] };
  let listed: InstantlyAccountView[];
  try {
    listed = await client.listAccounts();
  } catch (err) {
    markIntegration(orgId, 'instantly', { ok: false, error: String(err) });
    throw err;
  }
  summary.listed = listed.length;
  const ours = accountsByEmail(orgId);
  const seen = new Set<string>();
  const warmupOn: string[] = [];
  const warmupOff: string[] = [];
  const warmupRestart: string[] = [];

  for (const view of listed) {
    const email = view.email.toLowerCase();
    const account = ours.get(email);
    if (!account) continue;
    seen.add(email);
    summary.matched++;
    const row = upsertRow(orgId, email, account.id, view, now);
    if (view.provider_code !== PROVIDER_CUSTOM) {
      summary.direct++;
      continue;
    }
    const act = (action: string, detail: string) => {
      summary.actions.push(`${email}: ${detail}`);
      recordAction(row.id, action, now);
      logActivity({ category: 'instantly', action, status: 'ok', orgId, accountId: account.id, accountEmail: account.email, detail });
    };
    const fail = (action: string, err: unknown) => {
      const msg = String(err instanceof Error ? err.message : err).slice(0, 400);
      summary.errors.push(`${email}: ${action}: ${msg}`);
      setRow(row.id, { lastError: msg, updatedAt: now });
      logActivity({ category: 'instantly', action, status: 'failed', orgId, accountId: account.id, accountEmail: account.email, error: msg });
    };

    const health = gatewayHealth(account, now);
    let status = view.status;

    if (!health.ok) {
      if (cfg.autoPause && status !== 2) {
        try {
          await client.pause(email);
          setRow(row.id, { pausedByUs: 1, pauseReason: health.reason, status: 2, lastError: null });
          act('pause', `paused in Instantly: ${health.reason}`);
        } catch (err) {
          fail('pause', err);
        }
      } else if (row.pausedByUs) {
        setRow(row.id, { pauseReason: health.reason });
      }
      continue; // nothing else is worth changing on a mailbox that cannot send
    }

    if (status === 2 && row.pausedByUs) {
      try {
        const after = await client.resume(email);
        status = after.status ?? 1;
        setRow(row.id, { pausedByUs: 0, pauseReason: null, status, lastError: null });
        act('resume', 'resumed in Instantly: the gateway can send again');
      } catch (err) {
        fail('resume', err);
      }
    }

    if (status !== undefined && status < 0 && cfg.autoReconnect) {
      const attempts = row.fixAttempts;
      if (attempts >= FIX_BACKOFF_MS.length) {
        if (!row.needsAttention) {
          setRow(row.id, {
            needsAttention: `Instantly still reports "${INSTANTLY_STATUS[status] ?? status}" after ${attempts} automatic reconnects while the gateway works. Check the login stored in Instantly (it may predate the gateway's), or re-add the mailbox there.`,
          });
        }
      } else if (now - (row.lastFixAt ?? 0) >= FIX_BACKOFF_MS[attempts]!) {
        try {
          const after = await client.markFixed(email);
          setRow(row.id, { fixAttempts: attempts + 1, lastFixAt: now, status: after.status ?? 1, lastError: null });
          act('mark-fixed', `reconnected in Instantly (was "${INSTANTLY_STATUS[status] ?? status}"; attempt ${attempts + 1})`);
        } catch (err) {
          setRow(row.id, { fixAttempts: attempts + 1, lastFixAt: now });
          fail('mark-fixed', err);
        }
      }
    } else if (status === 1 && (row.fixAttempts > 0 || row.needsAttention) && now - (row.lastFixAt ?? 0) > 30 * 60_000) {
      // Stayed healthy for a while after a fix: start the backoff over next time.
      setRow(row.id, { fixAttempts: 0, needsAttention: null });
    }

    if (cfg.manageWarmup) {
      const warm = db.select().from(schema.warmupAccounts).where(eq(schema.warmupAccounts.accountId, account.id)).get();
      if (warm) {
        if (warm.enabled === 1 && view.warmup_status === 0) warmupOn.push(email);
        if (warm.enabled !== 1 && view.warmup_status === 1) warmupOff.push(email);
        // Banned / suspended in Instantly (typically because its warmup mail
        // bounced while the mailbox was dead): switch it back on now that the
        // gateway can send, at most once a day.
        if (warm.enabled === 1 && view.warmup_status < 0 && now - (row.warmupFixAt ?? 0) >= WARMUP_RETRY_MS) warmupRestart.push(email);
      }
    }

    if (cfg.manageLimits) {
      const fields: { daily_limit?: number; sending_gap?: number } = {};
      if (row.desiredDailyLimit !== null && row.desiredDailyLimit !== (view.daily_limit ?? null)) fields.daily_limit = row.desiredDailyLimit;
      if (row.desiredSendingGap !== null && row.desiredSendingGap !== (view.sending_gap ?? null)) fields.sending_gap = row.desiredSendingGap;
      if (Object.keys(fields).length) {
        try {
          const after = await client.patch(email, fields);
          setRow(row.id, { dailyLimit: after.daily_limit ?? fields.daily_limit ?? row.dailyLimit, sendingGap: after.sending_gap ?? fields.sending_gap ?? row.sendingGap, lastError: null });
          act('limits', describeLimits(fields));
        } catch (err) {
          fail('limits', err);
        }
      }
    }
  }

  for (const [list, on] of [[warmupOn, true], [warmupOff, false]] as const) {
    if (!list.length) continue;
    try {
      await client.setWarmup(list, on);
      for (const email of list) {
        const a = ours.get(email)!;
        summary.actions.push(`${email}: warmup ${on ? 'on' : 'off'} in Instantly`);
        db.update(schema.instantlyAccounts).set({ warmupStatus: on ? 1 : 0, lastAction: on ? 'warmup-on' : 'warmup-off', lastActionAt: now, updatedAt: now }).where(and(eq(schema.instantlyAccounts.orgId, orgId), eq(schema.instantlyAccounts.email, email))).run();
        logActivity({ category: 'instantly', action: on ? 'warmup-on' : 'warmup-off', status: 'ok', orgId, accountId: a.id, accountEmail: a.email, detail: `warmup ${on ? 'enabled' : 'disabled'} in Instantly to match the gateway` });
      }
    } catch (err) {
      summary.errors.push(`warmup ${on ? 'on' : 'off'} for ${list.length}: ${String(err)}`);
    }
  }

  if (warmupRestart.length) {
    try {
      await client.setWarmup(warmupRestart, true);
      for (const email of warmupRestart) {
        const a = ours.get(email)!;
        summary.actions.push(`${email}: warmup restarted in Instantly`);
        db.update(schema.instantlyAccounts).set({ warmupFixAt: now, lastAction: 'warmup-restart', lastActionAt: now, updatedAt: now }).where(and(eq(schema.instantlyAccounts.orgId, orgId), eq(schema.instantlyAccounts.email, email))).run();
        logActivity({ category: 'instantly', action: 'warmup-restart', status: 'ok', orgId, accountId: a.id, accountEmail: a.email, detail: 'Instantly showed the warmup as banned/suspended while the gateway can send; switched it back on' });
      }
    } catch (err) {
      db.update(schema.instantlyAccounts).set({ warmupFixAt: now }).where(and(eq(schema.instantlyAccounts.orgId, orgId), inArray(schema.instantlyAccounts.email, warmupRestart))).run();
      summary.errors.push(`warmup restart for ${warmupRestart.length}: ${String(err)}`);
    }
  }

  // Addresses no longer in Instantly (or no longer on the gateway) drop out.
  const stale = db.select({ id: schema.instantlyAccounts.id, email: schema.instantlyAccounts.email }).from(schema.instantlyAccounts).where(eq(schema.instantlyAccounts.orgId, orgId)).all().filter((r) => !seen.has(r.email));
  if (stale.length) db.delete(schema.instantlyAccounts).where(inArray(schema.instantlyAccounts.id, stale.map((r) => r.id))).run();

  markIntegration(orgId, 'instantly', summary.errors.length ? { ok: false, error: summary.errors.slice(0, 3).join(' | ') } : { ok: true });
  if (summary.actions.length || summary.errors.length) logger.info({ orgId, actions: summary.actions.length, errors: summary.errors.length }, 'instantly sync');
  return summary;
}

function describeLimits(f: { daily_limit?: number; sending_gap?: number }): string {
  const parts = [];
  if (f.daily_limit !== undefined) parts.push(`daily limit ${f.daily_limit}`);
  if (f.sending_gap !== undefined) parts.push(`sending gap ${f.sending_gap} min`);
  return `set in Instantly: ${parts.join(', ')}`;
}

function upsertRow(orgId: string, email: string, accountId: string, v: InstantlyAccountView, now: number): InstantlyAccount {
  const snapshot = {
    accountId,
    providerCode: v.provider_code,
    status: v.status ?? null,
    warmupStatus: v.warmup_status,
    dailyLimit: v.daily_limit ?? null,
    sendingGap: v.sending_gap ?? null,
    warmupScore: v.stat_warmup_score == null ? null : Math.round(v.stat_warmup_score),
    statusMessage: describeStatusMessage(v.status_message),
    seenAt: now,
    updatedAt: now,
  };
  return db
    .insert(schema.instantlyAccounts)
    .values({ id: nanoid(), orgId, email, createdAt: now, ...snapshot })
    .onConflictDoUpdate({ target: [schema.instantlyAccounts.orgId, schema.instantlyAccounts.email], set: snapshot })
    .returning()
    .get();
}

function describeStatusMessage(m: Record<string, unknown> | null | undefined): string | null {
  if (!m || typeof m !== 'object') return null;
  const text = [m.e_message, m.response, m.code].find((x) => typeof x === 'string' && x.trim());
  return text ? String(text).slice(0, 500) : JSON.stringify(m).slice(0, 500);
}

function setRow(id: string, fields: Partial<InstantlyAccount>): void {
  db.update(schema.instantlyAccounts).set(fields).where(eq(schema.instantlyAccounts.id, id)).run();
}

function recordAction(id: string, action: string, now: number): void {
  setRow(id, { lastAction: action, lastActionAt: now, updatedAt: now });
}

// ---------------------------------------------------------------------------
// Things a person (or the API) asks for

export const DEFAULT_OPTIONS = { autoPause: true, autoReconnect: true, manageWarmup: true, manageLimits: true };

/**
 * Connect or update the workspace's Instantly settings. A new key is
 * checked against Instantly before it is stored; omitted options keep their
 * current value (defaults on first connect).
 */
export async function saveInstantlySettings(
  orgId: string,
  input: Partial<InstantlyConfig>,
): Promise<InstantlyConfig> {
  const current = getOwnIntegration(orgId, 'instantly');
  const apiKey = input.apiKey?.trim() || current?.apiKey;
  if (!apiKey) throw new Error('An Instantly API key is required');
  if (apiKey !== current?.apiKey) await clientFactory(apiKey).ping();
  const next: InstantlyConfig = {
    apiKey,
    autoPause: input.autoPause ?? current?.autoPause ?? DEFAULT_OPTIONS.autoPause,
    autoReconnect: input.autoReconnect ?? current?.autoReconnect ?? DEFAULT_OPTIONS.autoReconnect,
    manageWarmup: input.manageWarmup ?? current?.manageWarmup ?? DEFAULT_OPTIONS.manageWarmup,
    manageLimits: input.manageLimits ?? current?.manageLimits ?? DEFAULT_OPTIONS.manageLimits,
  };
  setIntegration(orgId, 'instantly', next);
  markIntegration(orgId, 'instantly', { ok: true });
  return next;
}

/** Disconnect: forget the key and the mirrored state. Instantly itself is left as it is. */
export function removeInstantly(orgId: string): void {
  deleteIntegration(orgId, 'instantly');
  db.delete(schema.instantlyAccounts).where(eq(schema.instantlyAccounts.orgId, orgId)).run();
}

/** Addresses of the workspace's Instantly rows carrying a gateway tag. */
export function emailsWithTag(orgId: string, tag: string): string[] {
  const t = tag.trim().toLowerCase();
  return instantlyOverview(orgId)
    .filter((r) => r.tags.some((x) => x.toLowerCase() === t))
    .map((r) => r.email);
}

export interface LimitsInput {
  /** undefined = leave as is; null = stop managing it. */
  dailyLimit?: number | null;
  sendingGap?: number | null;
}

/**
 * Set the sending volume the gateway wants in Instantly for these
 * addresses, and push it right away. Returns per-address results.
 */
export async function setLimits(orgId: string, emails: string[], input: LimitsInput): Promise<{ email: string; ok: boolean; error?: string }[]> {
  const ctx = instantlyClientFor(orgId);
  if (!ctx) throw new Error('Instantly is not connected for this workspace');
  const now = Date.now();
  const out: { email: string; ok: boolean; error?: string }[] = [];
  for (const raw of emails) {
    const email = raw.trim().toLowerCase();
    const row = db.select().from(schema.instantlyAccounts).where(and(eq(schema.instantlyAccounts.orgId, orgId), eq(schema.instantlyAccounts.email, email))).get();
    if (!row) {
      out.push({ email, ok: false, error: 'Not in Instantly (run a sync first)' });
      continue;
    }
    const set: Partial<InstantlyAccount> = { updatedAt: now };
    if (input.dailyLimit !== undefined) set.desiredDailyLimit = input.dailyLimit;
    if (input.sendingGap !== undefined) set.desiredSendingGap = input.sendingGap;
    setRow(row.id, set);
    const fields: { daily_limit?: number; sending_gap?: number } = {};
    if (typeof input.dailyLimit === 'number') fields.daily_limit = input.dailyLimit;
    if (typeof input.sendingGap === 'number') fields.sending_gap = input.sendingGap;
    if (!Object.keys(fields).length) {
      out.push({ email, ok: true });
      continue;
    }
    try {
      const after = await ctx.client.patch(email, fields);
      setRow(row.id, { dailyLimit: after.daily_limit ?? fields.daily_limit ?? row.dailyLimit, sendingGap: after.sending_gap ?? fields.sending_gap ?? row.sendingGap, lastAction: 'limits', lastActionAt: now, lastError: null });
      logActivity({ category: 'instantly', action: 'limits', status: 'ok', orgId, accountId: row.accountId ?? undefined, accountEmail: email, detail: describeLimits(fields) });
      out.push({ email, ok: true });
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err).slice(0, 300);
      setRow(row.id, { lastError: msg });
      out.push({ email, ok: false, error: msg });
    }
  }
  return out;
}

/** Gateway mailboxes Instantly does not have yet (active only). */
export function missingFromInstantly(orgId: string): Account[] {
  const inInstantly = new Set(db.select({ email: schema.instantlyAccounts.email }).from(schema.instantlyAccounts).where(eq(schema.instantlyAccounts.orgId, orgId)).all().map((r) => r.email));
  return [...accountsByEmail(orgId).values()].filter((a) => a.status === 'active' && !inInstantly.has(a.email.toLowerCase())).sort((a, b) => a.email.localeCompare(b.email));
}

/** Add gateway mailboxes to Instantly with their gateway login. */
export async function addToInstantly(
  orgId: string,
  accountIds: string[],
  opts: { dailyLimit?: number; sendingGap?: number } = {},
): Promise<{ email: string; ok: boolean; error?: string }[]> {
  const ctx = instantlyClientFor(orgId);
  if (!ctx) throw new Error('Instantly is not connected for this workspace');
  const host = smtpAdvertisedHost();
  const ports = advertisedPorts();
  const out: { email: string; ok: boolean; error?: string }[] = [];
  for (const id of accountIds) {
    const account = db.select().from(schema.accounts).where(and(eq(schema.accounts.id, id), eq(schema.accounts.orgId, orgId))).get();
    if (!account) continue;
    if (account.status !== 'active') {
      out.push({ email: account.email, ok: false, error: 'Mailbox is not active on the gateway' });
      continue;
    }
    const login = proxyLoginFor(account);
    const names = namesFor(account);
    try {
      await ctx.client.create({
        email: account.email,
        first_name: names.firstName || account.email.split('@')[0]!,
        last_name: names.lastName || '-',
        provider_code: 1,
        imap_host: host,
        imap_port: ports.imap,
        imap_username: login.username,
        imap_password: login.password,
        smtp_host: host,
        smtp_port: ports.smtp,
        smtp_username: login.username,
        smtp_password: login.password,
        ...(opts.dailyLimit ? { daily_limit: opts.dailyLimit } : {}),
        ...(opts.sendingGap !== undefined ? { sending_gap: opts.sendingGap } : {}),
      });
      logActivity({ category: 'instantly', action: 'add', status: 'ok', orgId, accountId: account.id, accountEmail: account.email, detail: 'added to Instantly with its gateway login' });
      out.push({ email: account.email, ok: true });
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err).slice(0, 300);
      logActivity({ category: 'instantly', action: 'add', status: 'failed', orgId, accountId: account.id, accountEmail: account.email, error: msg });
      out.push({ email: account.email, ok: false, error: msg });
    }
  }
  return out;
}

/** Rows for the page and the API, joined with the gateway state. */
export function instantlyOverview(orgId: string) {
  const rows = db.select().from(schema.instantlyAccounts).where(eq(schema.instantlyAccounts.orgId, orgId)).all();
  const accounts = new Map(db.select().from(schema.accounts).where(eq(schema.accounts.orgId, orgId)).all().map((a) => [a.id, a]));
  const warm = new Map(db.select().from(schema.warmupAccounts).all().map((w) => [w.accountId, w]));
  return rows
    .map((r) => {
      const a = r.accountId ? accounts.get(r.accountId) : undefined;
      const health = a ? gatewayHealth(a) : ({ ok: false, reason: 'No gateway mailbox' } as const);
      return {
        ...r,
        gatewayStatus: a?.status ?? null,
        gatewayProvider: a?.provider ?? null,
        gatewayHealthy: health.ok,
        gatewayProblem: health.ok ? null : health.reason,
        gatewayWarmup: a ? (warm.get(a.id)?.enabled === 1 ? true : warm.has(a.id) ? false : null) : null,
        tags: a?.tagsJson ? (JSON.parse(a.tagsJson) as string[]) : [],
        throughGateway: r.providerCode === PROVIDER_CUSTOM,
      };
    })
    .sort((x, y) => Number(x.gatewayHealthy) - Number(y.gatewayHealthy) || (x.status ?? 0) - (y.status ?? 0) || x.email.localeCompare(y.email));
}

/** Every workspace with Instantly connected, one after the other. */
export async function syncAllInstantly(): Promise<void> {
  for (const orgId of orgsWithIntegration('instantly')) {
    try {
      await syncInstantly(orgId);
    } catch (err) {
      logger.warn({ orgId, err: String(err) }, 'instantly sync failed');
    }
  }
}

export function startInstantlySync(): () => void {
  const run = () => void syncAllInstantly();
  const first = setTimeout(run, 30_000);
  first.unref();
  const timer = setInterval(run, 5 * 60_000);
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

/** The settings as shown to a browser or API caller: the key masked. */
export function instantlySettingsView(orgId: string) {
  const cfg = getOwnIntegration(orgId, 'instantly');
  const row = getIntegrationRow(orgId, 'instantly');
  if (!cfg) return { connected: false as const, options: DEFAULT_OPTIONS };
  return {
    connected: true as const,
    apiKeyMasked: mask(cfg.apiKey),
    verifiedAt: row?.verifiedAt ?? null,
    lastError: row?.lastError ?? null,
    options: { autoPause: cfg.autoPause, autoReconnect: cfg.autoReconnect, manageWarmup: cfg.manageWarmup, manageLimits: cfg.manageLimits },
  };
}

// ---------------------------------------------------------------------------
// Actions on a selection of gateway mailboxes (the Mailboxes page and the API)

export type InstantlyAction = 'add' | 'reconnect' | 'pause' | 'resume' | 'limits';
export interface ActionResult {
  email: string;
  ok: boolean;
  error?: string;
  /** What was done, when something was. */
  did?: string;
}

/**
 * Run one Instantly action on these gateway mailboxes.
 * - reconnect: clear Instantly's error (mark fixed), resume what the gateway
 *   paused, switch a banned warmup back on. Refused while the gateway itself
 *   cannot send: that has to be fixed on the gateway first.
 * - pause / resume: by hand. A hand pause is never lifted by the sync; a
 *   resume is refused while the gateway cannot send (the sync would pause it
 *   again within minutes).
 * - add: create the mailbox in Instantly with its gateway login.
 * - limits: as setLimits.
 */
export async function instantlyAction(
  orgId: string,
  accountIds: string[],
  action: InstantlyAction,
  opts: LimitsInput = {},
): Promise<ActionResult[]> {
  const ctx = instantlyClientFor(orgId);
  if (!ctx) throw new Error('Instantly is not connected for this workspace');
  const accounts = db
    .select()
    .from(schema.accounts)
    .where(and(eq(schema.accounts.orgId, orgId), inArray(schema.accounts.id, accountIds.length ? accountIds : ['-'])))
    .all();
  const rows = new Map(
    db.select().from(schema.instantlyAccounts).where(eq(schema.instantlyAccounts.orgId, orgId)).all().map((r) => [r.email, r]),
  );

  if (action === 'add') {
    const missing = accounts.filter((a) => !rows.has(a.email.toLowerCase()));
    const already: ActionResult[] = accounts.filter((a) => rows.has(a.email.toLowerCase())).map((a) => ({ email: a.email, ok: true, did: 'already in Instantly' }));
    const added = await addToInstantly(orgId, missing.map((a) => a.id), { dailyLimit: opts.dailyLimit ?? undefined, sendingGap: opts.sendingGap ?? undefined });
    await syncInstantly(orgId).catch(() => null);
    return [...added.map((r) => ({ ...r, did: r.ok ? 'added' : undefined })), ...already];
  }

  const emails = [...new Set(accounts.map((a) => a.email.toLowerCase()))];
  if (action === 'limits') return setLimits(orgId, emails.filter((e) => rows.has(e)), opts).then((r) => [
    ...r.map((x) => ({ ...x, did: x.ok ? 'sending volume set' : undefined })),
    ...emails.filter((e) => !rows.has(e)).map((email) => ({ email, ok: false, error: 'Not in Instantly' })),
  ]);

  const ours = accountsByEmail(orgId);
  const now = Date.now();
  const out: ActionResult[] = [];
  for (const email of emails) {
    const row = rows.get(email);
    const account = ours.get(email)!;
    if (!row) {
      out.push({ email, ok: false, error: 'Not in Instantly' });
      continue;
    }
    if (row.providerCode !== PROVIDER_CUSTOM) {
      out.push({ email, ok: false, error: 'Connected in Instantly with its own login, not through the gateway' });
      continue;
    }
    const log = (act: string, detail: string) =>
      logActivity({ category: 'instantly', action: act, status: 'ok', orgId, accountId: account.id, accountEmail: account.email, detail: `${detail} (by hand)` });
    const health = gatewayHealth(account, now);
    try {
      if (action === 'pause') {
        if (row.status === 2) {
          setRow(row.id, { pausedByUs: 0, pauseReason: null });
          out.push({ email, ok: true, did: 'already paused; now left paused until resumed by hand' });
          continue;
        }
        await ctx.client.pause(email);
        setRow(row.id, { status: 2, pausedByUs: 0, pauseReason: null, lastAction: 'pause', lastActionAt: now, lastError: null, updatedAt: now });
        log('pause', 'paused in Instantly');
        out.push({ email, ok: true, did: 'paused' });
        continue;
      }
      if (!health.ok && ctx.cfg.autoPause) {
        out.push({ email, ok: false, error: `the gateway cannot send for it: ${health.reason}` });
        continue;
      }
      const done: string[] = [];
      if (action === 'resume' || action === 'reconnect') {
        if (row.status === 2 && (action === 'resume' || row.pausedByUs)) {
          const after = await ctx.client.resume(email);
          setRow(row.id, { status: after.status ?? 1, pausedByUs: 0, pauseReason: null, lastError: null });
          done.push('resumed');
        }
      }
      if (action === 'reconnect') {
        if (row.status !== null && row.status < 0) {
          const after = await ctx.client.markFixed(email);
          setRow(row.id, { status: after.status ?? 1, lastError: null });
          done.push(`error "${INSTANTLY_STATUS[row.status] ?? row.status}" cleared`);
        }
        setRow(row.id, { fixAttempts: 0, needsAttention: null, lastFixAt: now });
        if ((row.warmupStatus ?? 0) < 0) {
          await ctx.client.setWarmup([email], true);
          setRow(row.id, { warmupFixAt: now });
          done.push('warmup switched back on');
        }
      }
      if (done.length) {
        setRow(row.id, { lastAction: action, lastActionAt: now, updatedAt: now });
        log(action, done.join(', '));
      }
      out.push({ email, ok: true, did: done.length ? done.join(', ') : 'nothing to fix' });
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err).slice(0, 300);
      setRow(row.id, { lastError: msg, updatedAt: now });
      out.push({ email, ok: false, error: msg });
    }
  }
  return out;
}

/** Instantly's view of each gateway mailbox, keyed by gateway account id. */
export function instantlyByAccount(orgId: string): Map<string, ReturnType<typeof instantlyOverview>[number]> {
  return new Map(instantlyOverview(orgId).filter((r) => r.accountId).map((r) => [r.accountId!, r]));
}
