import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { decryptSecret, encryptSecret } from '../crypto/secrets.js';
import type { OutcomeCode } from './connect-outcomes.js';

// The signed result a connect link with a `returnUrl` hands back to the
// product that minted it. Instead of landing on this server's /connect page,
// the browser goes to
//
//   <returnUrl>?r=<base64url JSON ConnectResult>&s=t=<unix>,v1=<hex HMAC>
//
// where v1 = HMAC-SHA256(<org connect-return secret>, "<t>.<r>") — the same
// shape as v2 webhook signatures. The receiver checks the signature and the
// age of `t`, and should treat `rid` as single-use. The secret is per org,
// stored encrypted, shown once when created or rotated.

export interface ConnectResult {
  v: 1;
  /** Random id of this result; a receiver de-duplicates on it. */
  rid: string;
  /** The caller's opaque reference from the link, echoed back. */
  ref: string | null;
  /**
   * The link's returnUrl (the audience): a receiver refuses a result meant for another URL, so a
   * result cannot be replayed to a second deployment that shares the org and its secret.
   */
  to: string;
  outcome: OutcomeCode;
  provider: 'google' | 'microsoft' | null;
  /** Only when the callback got as far as an account. */
  accountId: string | null;
  email: string | null;
  /** Human-readable specifics (suspension message, missing scopes). Max 300 chars. */
  detail: string | null;
  /** Epoch ms when the result was produced. */
  at: number;
}

const SECRET_PREFIX = 'crs_';

/** Creates (or rotates) the org's connect-return secret; returned once. */
export function rotateConnectReturnSecret(orgId: string): string {
  const secret = `${SECRET_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  db.update(schema.orgs)
    .set({ connectReturnSecretEnc: encryptSecret(secret) })
    .where(eq(schema.orgs.id, orgId))
    .run();
  return secret;
}

export function connectReturnSecret(orgId: string): string | null {
  const row = db
    .select({ enc: schema.orgs.connectReturnSecretEnc })
    .from(schema.orgs)
    .where(eq(schema.orgs.id, orgId))
    .get();
  if (!row?.enc) return null;
  try {
    return decryptSecret(row.enc);
  } catch {
    return null;
  }
}

export function hasConnectReturnSecret(orgId: string): boolean {
  return connectReturnSecret(orgId) !== null;
}

/**
 * True when `url` may receive connect results: an absolute http(s) URL whose
 * origin is in CONNECT_RETURN_ORIGINS, with no credentials or fragment.
 */
export function isAllowedReturnUrl(url: string, origins: string[] = config.connectReturnOrigins): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password || parsed.hash) return false;
  return origins.includes(parsed.origin);
}

export function signConnectResult(
  secret: string,
  encoded: string,
  t = Math.floor(Date.now() / 1000),
): string {
  const mac = crypto.createHmac('sha256', secret).update(`${t}.${encoded}`).digest('hex');
  return `t=${t},v1=${mac}`;
}

/** Reference verifier (what a receiver should do). Returns the result or null. */
export function verifyConnectResult(
  r: string | null | undefined,
  s: string | null | undefined,
  secret: string,
  toleranceSeconds = 600,
  nowSeconds = Math.floor(Date.now() / 1000),
): ConnectResult | null {
  if (!r || !s) return null;
  const parts = new Map(
    s.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as [string, string];
    }),
  );
  const t = Number(parts.get('t'));
  const given = parts.get('v1');
  if (!Number.isInteger(t) || !given || Math.abs(nowSeconds - t) > toleranceSeconds) return null;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${r}`).digest('hex');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const value = JSON.parse(Buffer.from(r, 'base64url').toString('utf8')) as ConnectResult;
    return value && value.v === 1 ? value : null;
  } catch {
    return null;
  }
}

/**
 * The URL to send the browser to with a signed result. Without a secret the
 * unsigned fallback below is used; null only when the origin is no longer
 * allowed (the caller then shows the outcome on its own page instead).
 */
export function connectReturnRedirect(
  orgId: string,
  returnUrl: string,
  result: Omit<ConnectResult, 'v' | 'rid' | 'at' | 'to'>,
): string | null {
  if (!isAllowedReturnUrl(returnUrl)) return null;
  const secret = connectReturnSecret(orgId);
  if (!secret) return connectReturnFallback(returnUrl, result.outcome);
  const payload: ConnectResult = {
    v: 1,
    rid: crypto.randomBytes(16).toString('hex'),
    ref: result.ref,
    to: returnUrl,
    outcome: result.outcome,
    provider: result.provider,
    accountId: result.accountId,
    email: result.email,
    detail: result.detail ? result.detail.slice(0, 300) : null,
    at: Date.now(),
  };
  const r = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const url = new URL(returnUrl);
  url.searchParams.set('r', r);
  url.searchParams.set('s', signConnectResult(secret, r));
  return url.toString();
}

/**
 * The unsigned way back: `<returnUrl>?e=<outcome>`, for when no signed result
 * can be made (the org has no secret, the OAuth state expired or was mangled,
 * the token itself does not verify). It carries nothing but the outcome code,
 * so the product can only show a message; it must never act on it. Null when
 * the origin is not allowed.
 */
export function connectReturnFallback(returnUrl: string, outcome: OutcomeCode): string | null {
  if (!isAllowedReturnUrl(returnUrl)) return null;
  const url = new URL(returnUrl);
  url.searchParams.set('e', outcome);
  return url.toString();
}
