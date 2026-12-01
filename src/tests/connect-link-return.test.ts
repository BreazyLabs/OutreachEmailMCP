import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

process.env.MASTER_KEY = Buffer.alloc(32, 41).toString('base64');
process.env.DATA_DIR = './data-test/connect-link-return';
process.env.BASE_URL = 'http://localhost:3000';
process.env.SAAS_MODE = 'false';
process.env.GOOGLE_CLIENT_ID = 'test-client';
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
process.env.CONNECT_RETURN_ORIGINS = 'https://core.example, http://localhost:4000/';

// The provider side of the consent flow is faked: which mailbox signs in is
// set per test through `nextProfile`.
let nextProfile = { email: 'new@acme.test', displayName: 'New Box' };
vi.mock('../providers/oauth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../providers/oauth.js')>();
  return {
    ...real,
    exchangeCode: async () => ({ accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3600_000, scopes: 'all' }),
    missingScopes: () => [],
    fetchUserProfile: async () => nextProfile,
    mailboxIsReachable: async () => ({ ok: true }),
  };
});
vi.mock('../providers/index.js', () => ({
  providerFor: () => ({ initCursor: async () => 'cursor-1' }),
}));
vi.mock('../accounts/profile.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../accounts/profile.js')>();
  return { ...real, refreshAccountProfile: async () => undefined };
});

const RETURN = 'https://core.example/public/connect/return';
let orgId: string;
let app: import('fastify').FastifyInstance;

beforeAll(async () => {
  const { runMigrations, db, schema } = await import('../db/index.js');
  runMigrations();
  const { createOrgWithOwner } = await import('../tenancy/orgs.js');
  orgId = createOrgWithOwner({ orgName: 'Shared', email: 'o@return.test', password: 'pw-pw-pw-pw-1' }).orgId;
  const now = Date.now();
  const row = (id: string, email: string, tags: string[] | null, status: 'active' | 'auth_error' | 'disabled' = 'active') => ({
    id, orgId, provider: 'google' as const, email, status, tagsJson: tags ? JSON.stringify(tags) : null, createdAt: now, updatedAt: now,
  });
  db.insert(schema.accounts).values([
    row('acc_a', 'a@acme.test', ['bz:ws_a', 'bzl:link_a']),
    row('acc_b', 'b@other.test', ['bz:ws_b']),
    row('acc_free', 'free@acme.test', ['bzl:old']),
    row('acc_plain', 'plain@acme.test', null),
    row('acc_auth', 'auth@acme.test', null, 'auth_error'),
  ]).run();

  const Fastify = (await import('fastify')).default;
  const { registerAccountRoutes } = await import('../api/accounts.js');
  const { registerOauthRoutes } = await import('../auth/oauth-routes.js');
  app = Fastify();
  // The connect page template is not under test: answer with its data.
  app.decorateReply('view', function (this: import('fastify').FastifyReply, tpl: string, data: unknown) {
    return this.send({ tpl, data });
  });
  app.addHook('preHandler', async (req) => { (req as any).orgId = orgId; (req as any).scopes = ['*']; });
  registerOauthRoutes(app);
  await app.register(async (api) => registerAccountRoutes(api as any), { prefix: '/api/v1' });
});

afterAll(async () => { await app?.close(); });
afterEach(() => { vi.restoreAllMocks(); });

const tokenOf = (url: string) => new URL(url).searchParams.get('token')!;

async function account(id: string) {
  const { db, schema } = await import('../db/index.js');
  const { eq } = await import('drizzle-orm');
  return db.select().from(schema.accounts).where(eq(schema.accounts.id, id)).get();
}
async function accountByEmail(email: string) {
  const { db, schema } = await import('../db/index.js');
  const { eq } = await import('drizzle-orm');
  return db.select().from(schema.accounts).where(eq(schema.accounts.email, email)).get();
}
async function tagsOf(id: string) {
  const { parseTags } = await import('../accounts/tags.js');
  return [...parseTags((await account(id))?.tagsJson)].sort();
}

async function secret(): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/connect-links/return-secret' });
  return res.json().secret;
}

async function mint(ws: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/connect-links',
    payload: { provider: 'google', expiresInHours: 1, tags: [`bz:${ws}`, `bzl:link_${ws}`], claimPrefix: 'bz:', returnUrl: RETURN, ref: `cl_link_${ws}`, ...extra },
  });
  expect(res.statusCode).toBe(200);
  return res.json().url;
}

// Opens /start, follows to the (fake) consent screen, comes back to the callback.
async function runFlow(url: string, callbackQuery = 'code=c1') {
  const start = await app.inject({ method: 'GET', url: new URL(url).pathname + new URL(url).search });
  expect(start.statusCode).toBe(302);
  const consent = new URL(start.headers.location as string);
  expect(consent.origin).toBe('https://accounts.google.com');
  const state = consent.searchParams.get('state')!;
  return app.inject({ method: 'GET', url: `/auth/google/callback?${callbackQuery}&state=${encodeURIComponent(state)}` });
}

async function resultOf(location: string, key: string) {
  const { verifyConnectResult } = await import('../auth/connect-return.js');
  const u = new URL(location);
  expect(u.origin + u.pathname).toBe(RETURN);
  return verifyConnectResult(u.searchParams.get('r'), u.searchParams.get('s'), key);
}

describe('v4 connect tokens', () => {
  it('sign the return URL, ref and claim prefix; tampering is refused; v3 tags still read', async () => {
    const { createConnectLink, createConnectHubLink, verifyConnectToken } = await import('../auth/connect-links.js');
    const token = tokenOf(createConnectLink('google', orgId, 1, { tags: ['bz:ws_a', 'bzl:l1'], returnUrl: RETURN, ref: 'cl_l1', claimPrefix: 'bz:' }));
    expect(token.split('.').length).toBe(6);
    expect(verifyConnectToken(token, 'google')).toMatchObject({ ok: true, scope: 'google', tags: ['bz:ws_a', 'bzl:l1'], returnUrl: RETURN, ref: 'cl_l1', claimPrefix: 'bz:' });

    const parts = token.split('.');
    const ext = JSON.parse(Buffer.from(parts[4]!, 'base64url').toString());
    parts[4] = Buffer.from(JSON.stringify({ ...ext, returnUrl: 'https://evil.example/x' })).toString('base64url');
    expect(verifyConnectToken(parts.join('.'))).toEqual({ ok: false, reason: 'malformed' });
    // A v4 extension under a v3 signature (or the reverse) does not verify.
    const v3 = tokenOf(createConnectHubLink(orgId, 0, ['bz:ws_a'])).split('.');
    v3[4] = Buffer.from(JSON.stringify({ tags: ['bz:ws_a'] })).toString('base64url');
    expect(verifyConnectToken(v3.join('.'))).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyConnectToken(tokenOf(createConnectHubLink(orgId, 0, ['q4'])))).toMatchObject({ ok: true, tags: ['q4'], returnUrl: null, ref: null, claimPrefix: null });
  });

  it('a signed but dead link still names its return URL; grace covers a consent that outlived the link', async () => {
    const { createConnectLink, verifyConnectToken } = await import('../auth/connect-links.js');
    const token = tokenOf(createConnectLink('google', orgId, 1, { tags: ['bz:ws_a'], returnUrl: RETURN, ref: 'r1', claimPrefix: 'bz:' }));
    const later = Date.now() + 3600_000 + 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect(verifyConnectToken(token)).toMatchObject({ ok: false, reason: 'expired', link: { returnUrl: RETURN, ref: 'r1' } });
    expect(verifyConnectToken(token, undefined, { graceMs: 30 * 60_000 })).toMatchObject({ ok: true });
    expect(verifyConnectToken(token, 'microsoft', { graceMs: 30 * 60_000 })).toMatchObject({ ok: false, reason: 'wrong_provider' });
  });

  it('claim conflicts only on a different tag with the prefix', async () => {
    const { claimConflict } = await import('../auth/connect-links.js');
    const link = { tags: ['bz:ws_a', 'bzl:l1'], claimPrefix: 'bz:' };
    expect(claimConflict(['bz:ws_b'], link)).toBe(true);
    expect(claimConflict(['BZ:WS_A', 'bzl:other'], link)).toBe(false);
    expect(claimConflict(['bzl:old', 'q4'], link)).toBe(false);
    expect(claimConflict(['bz:ws_b'], { tags: ['bz:ws_a'], claimPrefix: null })).toBe(false);
  });

  it('link tags survive a mailbox at the tag limit', async () => {
    const { applyConnectLinkTags, createConnectHubLink } = await import('../auth/connect-links.js');
    const { setAccountTags } = await import('../accounts/tags.js');
    setAccountTags('acc_plain', Array.from({ length: 25 }, (_, i) => `t${String(i).padStart(2, '0')}`));
    applyConnectLinkTags('acc_plain', tokenOf(createConnectHubLink(orgId, 0, ['zz:keep'])));
    const tags = await tagsOf('acc_plain');
    expect(tags).toHaveLength(25);
    expect(tags).toContain('zz:keep');
    setAccountTags('acc_plain', []);
  });
});

describe('return URL allowlist and signed result', () => {
  it('accepts listed origins only', async () => {
    const { isAllowedReturnUrl } = await import('../auth/connect-return.js');
    expect(isAllowedReturnUrl(RETURN)).toBe(true);
    expect(isAllowedReturnUrl('http://localhost:4000/public/connect/return')).toBe(true);
    expect(isAllowedReturnUrl('https://core.example.evil.test/x')).toBe(false);
    expect(isAllowedReturnUrl('http://core.example/x')).toBe(false);
    expect(isAllowedReturnUrl('https://u:p@core.example/x')).toBe(false);
    expect(isAllowedReturnUrl('https://core.example/x#frag')).toBe(false);
    expect(isAllowedReturnUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedReturnUrl('/relative')).toBe(false);
  });

  it('signs with the org secret; wrong secret, stale time and edited payload fail', async () => {
    const { connectReturnRedirect, verifyConnectResult, signConnectResult } = await import('../auth/connect-return.js');
    const key = await secret();
    expect(key.startsWith('crs_')).toBe(true);
    const url = new URL(connectReturnRedirect(orgId, `${RETURN}?keep=1`, { ref: 'cl_x', outcome: 'denied', provider: 'google', accountId: null, email: null, detail: 'x'.repeat(400) })!);
    expect(url.searchParams.get('keep')).toBe('1');
    const r = url.searchParams.get('r')!;
    const s = url.searchParams.get('s')!;
    const result = verifyConnectResult(r, s, key)!;
    expect(result).toMatchObject({ v: 1, ref: 'cl_x', outcome: 'denied', provider: 'google', accountId: null });
    expect(result.rid).toMatch(/^[0-9a-f]{32}$/);
    expect(result.detail).toHaveLength(300);
    expect(verifyConnectResult(r, s, 'crs_wrong')).toBeNull();
    const now = Math.floor(Date.now() / 1000);
    expect(verifyConnectResult(r, s, key, 600, now + 601)).toBeNull();
    const forged = Buffer.from(JSON.stringify({ ...result, outcome: 'connected' })).toString('base64url');
    expect(verifyConnectResult(forged, s, key)).toBeNull();
    expect(verifyConnectResult(forged, signConnectResult(key, forged), key)).toMatchObject({ outcome: 'connected' });
    // Origin no longer allowed: no redirect at all.
    expect(connectReturnRedirect(orgId, 'https://gone.example/x', { ref: null, outcome: 'denied', provider: null, accountId: null, email: null, detail: null })).toBeNull();
  });
});

describe('POST /connect-links options and the return secret', () => {
  it('refuses bad option combinations and needs a secret for returnUrl', async () => {
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    db.update(schema.orgs).set({ connectReturnSecretEnc: null }).where(eq(schema.orgs.id, orgId)).run();
    expect((await app.inject({ method: 'GET', url: '/api/v1/connect-links/return-secret' })).json()).toEqual({ configured: false });

    const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/v1/connect-links', payload });
    const base = { provider: 'google', tags: ['bz:ws_a'], claimPrefix: 'bz:', returnUrl: RETURN, ref: 'cl_1' };
    expect((await post(base)).statusCode).toBe(409);

    const key = await secret();
    // Idempotent: a second caller (another deployment) gets the same secret; only rotate replaces it.
    const again = (await app.inject({ method: 'POST', url: '/api/v1/connect-links/return-secret' })).json();
    expect(again).toEqual({ secret: key, configured: true, created: false });
    const rotated = (await app.inject({ method: 'POST', url: '/api/v1/connect-links/return-secret', payload: { rotate: true } })).json();
    expect(rotated.created).toBe(true);
    expect(rotated.secret).not.toBe(key);
    expect(await secret()).toBe(rotated.secret);
    const status = await app.inject({ method: 'GET', url: '/api/v1/connect-links/return-secret' });
    expect(status.json()).toEqual({ configured: true });
    expect(status.body).not.toContain(rotated.secret);

    expect((await post({ ...base, provider: undefined })).statusCode).toBe(400);
    expect((await post({ ...base, returnUrl: 'https://evil.example/return' })).statusCode).toBe(400);
    expect((await post({ ...base, tags: ['bzl:x'] })).statusCode).toBe(400);
    expect((await post({ ...base, tags: ['bz:a', 'bz:b'] })).statusCode).toBe(400);
    const ok = await post(base);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ provider: 'google', tags: ['bz:ws_a'], returnUrl: RETURN, ref: 'cl_1', claimPrefix: 'bz:' });
    expect(new URL(ok.json().url).pathname).toBe('/auth/google/start');
  });

  it('checkConnectLinkOptions rejects a bad ref and prefix', async () => {
    const { checkConnectLinkOptions } = await import('../auth/connect-links.js');
    expect(checkConnectLinkOptions(orgId, 'google', { ref: 'has space' })).toMatchObject({ status: 400 });
    expect(checkConnectLinkOptions(orgId, 'google', { claimPrefix: 'way-too-long-prefix:', tags: ['way-too-long-prefix:x'] })).toMatchObject({ status: 400 });
    expect(checkConnectLinkOptions(orgId, null, { ref: 'cl_1', tags: ['bz:a'], claimPrefix: 'bz:' })).toBeNull();
  });
});

describe('the consent flow returns to the caller', () => {
  it('connects a new mailbox, tags it and sends a signed "connected" result', async () => {
    const key = await secret();
    nextProfile = { email: 'new@acme.test', displayName: 'New Box' };
    const done = await runFlow(await mint('ws_a'));
    expect(done.statusCode).toBe(302);
    const result = (await resultOf(done.headers.location as string, key))!;
    const created = (await accountByEmail('new@acme.test'))!;
    expect(result).toMatchObject({ outcome: 'connected', ref: 'cl_link_ws_a', to: RETURN, provider: 'google', accountId: created.id, email: 'new@acme.test', detail: null });
    expect(await tagsOf(created.id)).toEqual(['bz:ws_a', 'bzl:link_ws_a']);
  });

  it('re-authorises a mailbox of the same partition and keeps its older link tag', async () => {
    const key = await secret();
    nextProfile = { email: 'a@acme.test', displayName: 'A' };
    const done = await runFlow(await mint('ws_a'));
    expect(await resultOf(done.headers.location as string, key)).toMatchObject({ outcome: 'reconnected', accountId: 'acc_a' });
    expect(await tagsOf('acc_a')).toEqual(['bz:ws_a', 'bzl:link_a', 'bzl:link_ws_a']);
  });

  it('refuses a mailbox claimed by another partition, changing nothing', async () => {
    const key = await secret();
    nextProfile = { email: 'b@other.test', displayName: 'B' };
    const before = await account('acc_b');
    const done = await runFlow(await mint('ws_a'));
    expect(await resultOf(done.headers.location as string, key)).toMatchObject({ outcome: 'other_workspace', accountId: null, email: 'b@other.test' });
    expect(await account('acc_b')).toEqual(before);
  });

  it('claims a released mailbox (no partition tag)', async () => {
    const key = await secret();
    nextProfile = { email: 'free@acme.test', displayName: 'Free' };
    const done = await runFlow(await mint('ws_c'));
    expect(await resultOf(done.headers.location as string, key)).toMatchObject({ outcome: 'reconnected', accountId: 'acc_free' });
    expect(await tagsOf('acc_free')).toEqual(['bz:ws_c', 'bzl:link_ws_c', 'bzl:old']);
  });

  it('sends a declined consent back as "denied"', async () => {
    const key = await secret();
    const done = await runFlow(await mint('ws_a'), 'error=access_denied&error_description=user%20said%20no');
    expect(await resultOf(done.headers.location as string, key)).toMatchObject({ outcome: 'denied', accountId: null, detail: 'user said no' });
  });

  it('a link revoked during consent connects nothing', async () => {
    const key = await secret();
    const { revokeConnectLinks } = await import('../auth/connect-links.js');
    nextProfile = { email: 'late@acme.test', displayName: 'Late' };
    const url = await mint('ws_a');
    const start = await app.inject({ method: 'GET', url: new URL(url).pathname + new URL(url).search });
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    revokeConnectLinks(orgId);
    const done = await app.inject({ method: 'GET', url: `/auth/google/callback?code=c&state=${encodeURIComponent(state)}` });
    expect(await resultOf(done.headers.location as string, key)).toMatchObject({ outcome: 'link_revoked' });
    expect(await accountByEmail('late@acme.test')).toBeUndefined();
  });

  it('a link that expired while the consent screen was open still connects', async () => {
    const key = await secret();
    nextProfile = { email: 'slow@acme.test', displayName: 'Slow' };
    const url = await mint('ws_a', { expiresInHours: 0.01 });
    const start = await app.inject({ method: 'GET', url: new URL(url).pathname + new URL(url).search });
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    const real = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(real + 10 * 60_000);
    const done = await app.inject({ method: 'GET', url: `/auth/google/callback?code=c&state=${encodeURIComponent(state)}` });
    vi.restoreAllMocks();
    expect(await resultOf(done.headers.location as string, key)).toMatchObject({ outcome: 'connected', email: 'slow@acme.test' });
  });

  it('/start failures go back to the caller too', async () => {
    const key = await secret();
    const { createConnectLink, revokeConnectLinks } = await import('../auth/connect-links.js');
    const opts = { tags: ['bz:ws_a'], returnUrl: RETURN, ref: 'cl_ms', claimPrefix: 'bz:' };
    // Microsoft switched off for this case.
    const { config } = await import('../config.js');
    const was = config.microsoftEnabled;
    (config as { microsoftEnabled: boolean }).microsoftEnabled = false;
    const ms = new URL(createConnectLink('microsoft', orgId, 1, opts));
    const bail = await app.inject({ method: 'GET', url: ms.pathname + ms.search });
    (config as { microsoftEnabled: boolean }).microsoftEnabled = was;
    expect(await resultOf(bail.headers.location as string, key)).toMatchObject({ outcome: 'provider_disabled', ref: 'cl_ms', provider: 'microsoft' });
    const g = new URL(createConnectLink('google', orgId, 1, opts));
    revokeConnectLinks(orgId);
    const dead = await app.inject({ method: 'GET', url: g.pathname + g.search });
    expect(await resultOf(dead.headers.location as string, key)).toMatchObject({ outcome: 'link_revoked', ref: 'cl_ms' });
  });
});

describe('nothing of a return-URL flow is shown on this server', () => {
  it('a consent screen left open past the state lifetime goes back as a signed "state"', async () => {
    const key = await secret();
    const url = await mint('ws_a');
    const start = await app.inject({ method: 'GET', url: new URL(url).pathname + new URL(url).search });
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    const real = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(real + 45 * 60_000);
    const done = await app.inject({ method: 'GET', url: `/auth/google/callback?code=c&state=${encodeURIComponent(state)}` });
    expect(done.statusCode).toBe(302);
    // Checked under the same (moved) clock the result was signed with.
    expect(await resultOf(done.headers.location as string, key)).toMatchObject({ outcome: 'state', ref: 'cl_link_ws_a', accountId: null });
    vi.restoreAllMocks();
  });

  it('a mangled token goes back to its allowed return URL with only an unsigned outcome', async () => {
    await secret();
    const u = new URL(await mint('ws_a'));
    const token = u.searchParams.get('token')!;
    const bad = token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA');
    for (const path of [`/auth/google/start?token=${bad}`, `/connect?token=${bad}`]) {
      const res = await app.inject({ method: 'GET', url: path });
      expect(res.statusCode).toBe(302);
      const back = new URL(res.headers.location as string);
      expect(back.origin + back.pathname).toBe(RETURN);
      expect(back.searchParams.get('e')).toBe('link_malformed');
      expect(back.searchParams.get('r')).toBeNull();
      expect(back.searchParams.get('s')).toBeNull();
    }
  });

  it('a forged token naming a non-allowed origin is not followed', async () => {
    const { unverifiedReturnUrl } = await import('../auth/connect-links.js');
    const ext = Buffer.from(JSON.stringify({ tags: [], returnUrl: 'https://evil.example/x', ref: null, claimPrefix: 'bz:' })).toString('base64url');
    const forged = `google.${orgId}.0.${Date.now() + 60_000}.${ext}.deadbeef`;
    expect(unverifiedReturnUrl(forged)).toBeNull();
    const res = await app.inject({ method: 'GET', url: `/auth/google/start?token=${forged}` });
    expect(res.headers.location ?? '').not.toContain('evil.example');
  });

  it('without a secret the browser still goes back, unsigned', async () => {
    const { connectReturnFallback } = await import('../auth/connect-return.js');
    expect(connectReturnFallback(RETURN, 'quota')).toBe(`${RETURN}?e=quota`);
    expect(connectReturnFallback('https://evil.example/x', 'quota')).toBeNull();
  });
});

describe('/connect never shows the whole shared org', () => {
  it('a return-URL link is not rendered here; it goes back as wrong_provider', async () => {
    const key = await secret();
    const token = tokenOf(await mint('ws_a'));
    const res = await app.inject({ method: 'GET', url: `/connect?token=${token}` });
    expect(res.statusCode).toBe(302);
    expect(await resultOf(res.headers.location as string, key)).toMatchObject({ outcome: 'wrong_provider', ref: 'cl_link_ws_a' });
  });

  it('a tagged link lists only mailboxes with all its tags, and not the org total', async () => {
    const { createConnectHubLink } = await import('../auth/connect-links.js');
    const page = async (tags: string[]) => {
      const res = await app.inject({ method: 'GET', url: `/connect?token=${tokenOf(createConnectHubLink(orgId, 0, tags))}` });
      expect(res.statusCode).toBe(200);
      return res.json().data as { accounts: { email: string }[]; usage: { used: number; max: number | null } };
    };
    const a = await page(['bz:ws_a']);
    expect(a.accounts.map((x) => x.email).sort()).toEqual(['a@acme.test', 'new@acme.test', 'slow@acme.test']);
    expect(a.usage).toMatchObject({ used: 3, max: null });
    expect((await page(['bz:ws_b'])).accounts.map((x) => x.email)).toEqual(['b@other.test']);
    expect((await page(['bz:ws_a', 'bzl:link_a'])).accounts.map((x) => x.email)).toEqual(['a@acme.test']);
    // Untagged links (single-tenant use) still show the workspace.
    expect((await page([])).accounts.length).toBeGreaterThan(5);
  });
});

describe('PATCH /accounts/:id status', () => {
  it('pauses and resumes a mailbox; an auth_error mailbox cannot be "resumed"', async () => {
    const patch = (id: string, payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: `/api/v1/accounts/${id}`, payload });
    const off = await patch('acc_b', { status: 'disabled', tags: [] });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ status: 'disabled', tags: [] });
    const { DISABLED_BY_API } = await import('../accounts/status.js');
    expect((await account('acc_b'))!.lastError).toBe(DISABLED_BY_API);
    const { isVendorSideBreakage } = await import('../domains/service.js');
    expect(isVendorSideBreakage((await account('acc_b'))!)).toBe(false);
    expect(isVendorSideBreakage({ status: 'disabled', lastError: 'No mailbox behind this account' })).toBe(true);

    const on = await patch('acc_b', { status: 'active' });
    expect(on.json()).toMatchObject({ status: 'active', lastError: null });

    const refused = await patch('acc_auth', { status: 'active', tags: ['x'] });
    expect(refused.statusCode).toBe(409);
    expect((await account('acc_auth'))!.status).toBe('auth_error');
    expect(await tagsOf('acc_auth')).toEqual([]);

    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const log = db.select().from(schema.activityLog).where(eq(schema.activityLog.action, 'account-status')).all();
    expect(log.map((l) => l.detail).sort()).toEqual(['account disabled by API', 'account enabled by API']);
  });
});
