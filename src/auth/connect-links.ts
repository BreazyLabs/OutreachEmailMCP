import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import type { ProviderName } from '../providers/oauth.js';
import {
  MAX_TAGS_PER_ACCOUNT,
  normalizeTags,
  parseTags,
  setAccountTags,
  tagsWithPrefix,
} from '../accounts/tags.js';
import { hasConnectReturnSecret, isAllowedReturnUrl } from './connect-return.js';

// Stateless signed links that let someone open the OAuth consent screen for
// adding an account WITHOUT an admin UI session. Nothing is consumed when a
// link is used: the same URL is meant to be opened once per mailbox, by a
// person or an automation, for as long as it stays valid.
//
// Token = <scope>.<orgId>.<version>.<expiryMs>.<hmac>, where scope is a
// provider name or 'any' (a hub link that offers every configured provider),
// expiryMs 0 means "no expiry", and version is the org's connect-link
// generation — bumping it revokes every link already handed out.
//
// A link may also carry mailbox tags (v3 form, six parts):
// <scope>.<orgId>.<version>.<expiryMs>.<tags>.<hmac>, where tags is the
// base64url JSON list. Every mailbox connected through the link gets them, so
// an embedding product can partition one workspace's mailboxes (Breazy tags
// each with `bz:<workspace>`). The tags are inside the signature.
//
// v4 (also six parts) replaces the tag list with an options object:
// <scope>.<orgId>.<version>.<expiryMs>.<ext>.<hmac>, ext = base64url JSON
// {tags, returnUrl, ref, claimPrefix}, HMAC over
// connect-link:v4:<scope>:<orgId>:<version>:<expiryMs>:<ext>. A decoded array
// is a v3 tag list, an object is v4.
//   returnUrl   — the browser goes there with a signed result (connect-return.ts)
//                 instead of to /connect, success or failure.
//   ref         — opaque caller reference, echoed in that result.
//   claimPrefix — exclusive tag prefix (e.g. "bz:"): a mailbox already
//                 carrying a different tag with that prefix belongs to someone
//                 else and is refused (`other_workspace`).

export type LinkScope = ProviderName | 'any';

function hmac(payload: string): string {
  return crypto.createHmac('sha256', config.masterKey).update(payload).digest('hex');
}

function sameSig(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isScope(v: string): v is LinkScope {
  return v === 'google' || v === 'microsoft' || v === 'any';
}

function sign(scope: LinkScope, orgId: string, version: number, expiresAtMs: number): string {
  return hmac(`connect-link:v2:${scope}:${orgId}:${version}:${expiresAtMs}`);
}

function signTagged(scope: LinkScope, orgId: string, version: number, expiresAtMs: number, tags: string): string {
  return hmac(`connect-link:v3:${scope}:${orgId}:${version}:${expiresAtMs}:${tags}`);
}

function signExt(scope: LinkScope, orgId: string, version: number, expiresAtMs: number, ext: string): string {
  return hmac(`connect-link:v4:${scope}:${orgId}:${version}:${expiresAtMs}:${ext}`);
}

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decodeJson(encoded: string): unknown {
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export interface ConnectLinkOptions {
  tags?: string[];
  returnUrl?: string | null;
  ref?: string | null;
  claimPrefix?: string | null;
}

export const CONNECT_REF_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
export const CLAIM_PREFIX_PATTERN = /^[A-Za-z0-9_.:-]{1,16}$/;

interface LinkExt {
  tags: string[];
  returnUrl: string | null;
  ref: string | null;
  claimPrefix: string | null;
}

function decodeExt(encoded: string): LinkExt | null {
  const value = decodeJson(encoded);
  if (Array.isArray(value)) {
    return { tags: normalizeTags(value.map(String)), returnUrl: null, ref: null, claimPrefix: null };
  }
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return {
    tags: Array.isArray(o.tags) ? normalizeTags(o.tags.map(String)) : [],
    returnUrl: str(o.returnUrl),
    ref: str(o.ref),
    claimPrefix: str(o.claimPrefix),
  };
}

export type LinkOptionsError = { status: 400 | 409; error: string };

/**
 * Checks the v4 options before a link is minted. Returns null when they are
 * fine. Shared by the REST route and the MCP tool so both refuse the same way.
 */
export function checkConnectLinkOptions(
  orgId: string,
  provider: ProviderName | null,
  opts: ConnectLinkOptions,
): LinkOptionsError | null {
  const tags = normalizeTags(opts.tags ?? []);
  if (opts.ref != null && !CONNECT_REF_PATTERN.test(opts.ref)) {
    return { status: 400, error: 'ref must match [A-Za-z0-9_.:-]{1,64}' };
  }
  if (opts.claimPrefix != null) {
    if (!CLAIM_PREFIX_PATTERN.test(opts.claimPrefix)) {
      return { status: 400, error: 'claimPrefix must match [A-Za-z0-9_.:-]{1,16}' };
    }
    if (tagsWithPrefix(tags, opts.claimPrefix).length !== 1) {
      return { status: 400, error: 'tags must contain exactly one tag starting with claimPrefix' };
    }
  }
  if (opts.returnUrl != null) {
    if (!provider) return { status: 400, error: 'returnUrl requires provider' };
    if (!isAllowedReturnUrl(opts.returnUrl)) {
      return { status: 400, error: 'returnUrl origin is not listed in CONNECT_RETURN_ORIGINS' };
    }
    if (!hasConnectReturnSecret(orgId)) {
      return {
        status: 409,
        error: 'no connect-return secret: create one with POST /api/v1/connect-links/return-secret',
      };
    }
  }
  return null;
}

// Pre-v2 links were provider-scoped, always expiring, and unversioned. Kept so
// links already in circulation keep working after an upgrade.
function signLegacy(provider: ProviderName, orgId: string, expiresAtMs: number): string {
  return hmac(`connect-link:${provider}:${orgId}:${expiresAtMs}`);
}

export function connectLinkVersion(orgId: string): number {
  const row = db
    .select({ v: schema.orgs.connectLinkVersion })
    .from(schema.orgs)
    .where(eq(schema.orgs.id, orgId))
    .get();
  return row?.v ?? 0;
}

// Invalidates every connect link issued for this org so far.
export function revokeConnectLinks(orgId: string): void {
  db.update(schema.orgs)
    .set({ connectLinkVersion: sql`${schema.orgs.connectLinkVersion} + 1` })
    .where(eq(schema.orgs.id, orgId))
    .run();
}

function toOptions(tagsOrOptions: string[] | ConnectLinkOptions): ConnectLinkOptions {
  return Array.isArray(tagsOrOptions) ? { tags: tagsOrOptions } : tagsOrOptions;
}

function mintToken(
  scope: LinkScope,
  orgId: string,
  expiresInHours: number,
  tagsOrOptions: string[] | ConnectLinkOptions = [],
): string {
  const expiresAtMs = expiresInHours > 0 ? Date.now() + expiresInHours * 3600_000 : 0;
  const version = connectLinkVersion(orgId);
  const opts = toOptions(tagsOrOptions);
  const clean = normalizeTags(opts.tags ?? []);
  if (opts.returnUrl || opts.ref || opts.claimPrefix) {
    const ext = encodeJson({
      tags: clean,
      returnUrl: opts.returnUrl ?? null,
      ref: opts.ref ?? null,
      claimPrefix: opts.claimPrefix ?? null,
    });
    return `${scope}.${orgId}.${version}.${expiresAtMs}.${ext}.${signExt(scope, orgId, version, expiresAtMs, ext)}`;
  }
  if (clean.length > 0) {
    const enc = encodeJson(clean);
    return `${scope}.${orgId}.${version}.${expiresAtMs}.${enc}.${signTagged(scope, orgId, version, expiresAtMs, enc)}`;
  }
  return `${scope}.${orgId}.${version}.${expiresAtMs}.${sign(scope, orgId, version, expiresAtMs)}`;
}

function baseUrl(): string {
  return config.BASE_URL.replace(/\/$/, '');
}

// Provider-specific link: opens that provider's consent screen directly.
export function createConnectLink(
  provider: ProviderName,
  orgId: string,
  expiresInHours = config.CONNECT_LINK_TTL_HOURS,
  tagsOrOptions: string[] | ConnectLinkOptions = [],
): string {
  return `${baseUrl()}/auth/${provider}/start?token=${mintToken(provider, orgId, expiresInHours, tagsOrOptions)}`;
}

// Hub link: a durable onboarding page listing what's connected and offering
// every configured provider. Non-expiring by default and deterministic, so the
// dashboard shows the same URL every time until it is revoked.
export function createConnectHubLink(
  orgId: string,
  expiresInHours = 0,
  tagsOrOptions: string[] | ConnectLinkOptions = [],
): string {
  return `${baseUrl()}/connect?token=${mintToken('any', orgId, expiresInHours, tagsOrOptions)}`;
}

export type TokenFailure = 'malformed' | 'expired' | 'revoked' | 'wrong_provider';

/** What a correctly signed link says, whether or not it is still valid. */
export interface SignedLink {
  orgId: string;
  scope: LinkScope;
  token: string;
  tags: string[];
  returnUrl: string | null;
  ref: string | null;
  claimPrefix: string | null;
}

export type TokenResult =
  | ({ ok: true } & SignedLink)
  // `link` is set for a v4 link (return URL or claim prefix) whose signature
  // was good but which is no longer usable (expired, revoked, wrong provider): it still sends
  // that outcome back to its caller.
  | { ok: false; reason: TokenFailure; link?: SignedLink };

// Verifies a connect token. `provider` restricts the result to links that may
// open that provider's flow; omit it when only the workspace matters.
// `graceMs` extends the expiry: the OAuth callback accepts a link that expired
// while its (signed, 30-minute) consent screen was open.
export function verifyConnectToken(
  token: string,
  provider?: ProviderName,
  opts: { graceMs?: number } = {},
): TokenResult {
  const parts = token.split('.');

  // Pre-v2 form: <orgId>.<expiryMs>.<hmac>, only ever minted per-provider.
  // The provider is inside the signature and not in the token, so when the
  // caller has no provider in hand (the connect page, which any link may
  // return to) each one is tried and the match decides the scope.
  if (parts.length === 3) {
    const orgId = parts[0] ?? '';
    const expiresAtMs = Number(parts[1]);
    const sig = parts[2] ?? '';
    if (!orgId || !sig || !Number.isFinite(expiresAtMs)) return { ok: false, reason: 'malformed' };
    const candidates: ProviderName[] = provider ? [provider] : ['google', 'microsoft'];
    const matched = candidates.find((p) => sameSig(sig, signLegacy(p, orgId, expiresAtMs)));
    if (!matched) return { ok: false, reason: 'malformed' };
    provider = matched;
    if (expiresAtMs < Date.now()) return { ok: false, reason: 'expired' };
    // Legacy tokens carry no version, so revocation would slip past them.
    // Any revocation at all retires the whole pre-v2 generation.
    if (connectLinkVersion(orgId) !== 0) return { ok: false, reason: 'revoked' };
    return { ok: true, orgId, scope: provider, token, tags: [], returnUrl: null, ref: null, claimPrefix: null };
  }

  if (parts.length !== 5 && parts.length !== 6) return { ok: false, reason: 'malformed' };
  const scope = parts[0] ?? '';
  const orgId = parts[1] ?? '';
  const version = Number(parts[2]);
  const expiresAtMs = Number(parts[3]);
  const enc = parts.length === 6 ? (parts[4] ?? '') : null;
  const sig = parts[parts.length - 1] ?? '';
  if (!isScope(scope) || !orgId || !sig) return { ok: false, reason: 'malformed' };
  if (!Number.isFinite(version) || !Number.isFinite(expiresAtMs)) {
    return { ok: false, reason: 'malformed' };
  }
  // The extension decides the signing scheme: an array is v3, an object v4.
  const ext = enc === null ? null : decodeExt(enc);
  if (enc !== null && ext === null) return { ok: false, reason: 'malformed' };
  const isV4 = enc !== null && !Array.isArray(decodeJson(enc));
  const expected =
    enc === null
      ? sign(scope, orgId, version, expiresAtMs)
      : isV4
        ? signExt(scope, orgId, version, expiresAtMs, enc)
        : signTagged(scope, orgId, version, expiresAtMs, enc);
  if (!sameSig(sig, expected)) return { ok: false, reason: 'malformed' };
  const link: SignedLink = {
    orgId,
    scope,
    token,
    tags: ext?.tags ?? [],
    returnUrl: ext?.returnUrl ?? null,
    ref: ext?.ref ?? null,
    claimPrefix: ext?.claimPrefix ?? null,
  };
  // Only a v4 link needs its contents after it died (to send the failure
  // back, or to refuse a claim); other links answer as before.
  const dead = link.returnUrl || link.claimPrefix ? { link } : {};
  // Signature is good from here on, so the remaining failures are specific
  // enough to explain to whoever opened the link.
  if (expiresAtMs !== 0 && expiresAtMs + (opts.graceMs ?? 0) < Date.now()) {
    return { ok: false, reason: 'expired', ...dead };
  }
  if (version !== connectLinkVersion(orgId)) return { ok: false, reason: 'revoked', ...dead };
  if (provider && scope !== 'any' && scope !== provider) {
    return { ok: false, reason: 'wrong_provider', ...dead };
  }
  return { ok: true, ...link };
}

/**
 * The claim check for links with a `claimPrefix`: a mailbox whose tags
 * already hold a different tag with that prefix belongs to someone else.
 * A mailbox without one (new, or released) may be claimed.
 */
export function claimConflict(existingTags: string[], link: Pick<SignedLink, 'tags' | 'claimPrefix'>): boolean {
  if (!link.claimPrefix) return false;
  const own = new Set(tagsWithPrefix(link.tags, link.claimPrefix).map((t) => t.toLowerCase()));
  return tagsWithPrefix(existingTags, link.claimPrefix).some((t) => !own.has(t.toLowerCase()));
}

/**
 * Give a freshly connected (or re-authorised) mailbox the tags its connect
 * link carries. Tags are only ever added: a reconnect through an untagged
 * link must not strip tags set since. Returns the tags applied.
 */
export function applyConnectLinkTags(
  accountId: string,
  returnToken: string | null,
  opts: { graceMs?: number } = {},
): string[] {
  if (!returnToken) return [];
  const verified = verifyConnectToken(returnToken, undefined, opts);
  if (!verified.ok || verified.tags.length === 0) return [];
  addLinkTags(accountId, verified.tags);
  return verified.tags;
}

// The link's tags always land, even on a mailbox at the tag limit: the
// mailbox's other tags are trimmed instead, so the partition tag can never be
// the one cut.
function addLinkTags(accountId: string, linkTags: string[]): void {
  const row = db
    .select({ tagsJson: schema.accounts.tagsJson })
    .from(schema.accounts)
    .where(eq(schema.accounts.id, accountId))
    .get();
  if (!row) return;
  const incoming = new Set(linkTags.map((t) => t.toLowerCase()));
  const kept = parseTags(row.tagsJson).filter((t) => !incoming.has(t.toLowerCase()));
  const room = Math.max(0, MAX_TAGS_PER_ACCOUNT - linkTags.length);
  setAccountTags(accountId, [...linkTags, ...kept.slice(0, room)]);
}

// OAuth `state` is signed the same way rather than mirrored into a cookie: one
// connect link is routinely opened several times (and in several tabs at once)
// to add several mailboxes, and a single-slot state cookie makes every flow but
// the newest fail. The signature carries the org, the connect token to return
// to (so the next mailbox is one click away), and its own expiry, so
// concurrent and slow consent screens both work.
const STATE_TTL_MS = 30 * 60_000;
export const CONNECT_STATE_TTL_MS = STATE_TTL_MS;
// Connect tokens contain '.', so state fields are joined with a character that
// cannot appear in a nanoid, a hex digest, or a scope name.
const STATE_SEP = '~';

function signState(
  provider: ProviderName,
  nonce: string,
  orgId: string,
  returnToken: string,
  expiresAtMs: number,
): string {
  return hmac(`oauth-state:${provider}:${nonce}:${orgId}:${returnToken}:${expiresAtMs}`);
}

export function createOauthState(
  provider: ProviderName,
  orgId: string,
  returnToken: string | null,
): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const expiresAtMs = Date.now() + STATE_TTL_MS;
  const ret = returnToken ?? '';
  return [
    nonce,
    orgId,
    ret,
    String(expiresAtMs),
    signState(provider, nonce, orgId, ret, expiresAtMs),
  ].join(STATE_SEP);
}

export function verifyOauthState(
  provider: ProviderName,
  state: string,
  opts: { allowExpired?: boolean } = {},
): { orgId: string; returnToken: string | null } | null {
  const parts = state.split(STATE_SEP);
  if (parts.length !== 5) return null;
  const nonce = parts[0] ?? '';
  const orgId = parts[1] ?? '';
  const ret = parts[2] ?? '';
  const sig = parts[4] ?? '';
  if (!nonce || !orgId || !sig) return null;
  const expiresAtMs = Number(parts[3]);
  if (!Number.isFinite(expiresAtMs)) return null;
  if (expiresAtMs < Date.now() && !opts.allowExpired) return null;
  if (!sameSig(sig, signState(provider, nonce, orgId, ret, expiresAtMs))) return null;
  return { orgId, returnToken: ret || null };
}

/**
 * The return URL a link names, read WITHOUT checking its signature, and only
 * when that URL's origin is allowed. For one purpose: a link that does not
 * verify (mangled in a chat client, signed with a rotated key) still sends the
 * browser back to the product's own page with an unsigned outcome instead of
 * showing this server's page. Never use it to trust anything else.
 */
export function unverifiedReturnUrl(token: string | null | undefined): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 6) return null;
  const ext = decodeExt(parts[4] ?? '');
  const url = ext?.returnUrl ?? null;
  return url && isAllowedReturnUrl(url) ? url : null;
}
