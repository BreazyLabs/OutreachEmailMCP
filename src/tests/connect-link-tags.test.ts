import { describe, it, expect, beforeAll } from 'vitest';

process.env.MASTER_KEY = Buffer.alloc(32, 39).toString('base64');
process.env.DATA_DIR = './data-test/connect-link-tags';
process.env.BASE_URL = 'http://localhost:3000';
process.env.SAAS_MODE = 'false';
process.env.GOOGLE_CLIENT_ID = 'test-client';
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';

let orgId: string;
beforeAll(async () => {
  const { runMigrations, db, schema } = await import('../db/index.js');
  runMigrations();
  const { createOrgWithOwner } = await import('../tenancy/orgs.js');
  orgId = createOrgWithOwner({ orgName: 'Links', email: 'o@links.test', password: 'pw-pw-pw-pw-1' }).orgId;
  const now = Date.now();
  db.insert(schema.accounts).values({ id: 'cl1', orgId, provider: 'google', email: 'a@links.test', status: 'active', tagsJson: JSON.stringify(['existing']), createdAt: now, updatedAt: now }).run();
});

const tokenOf = (url: string) => new URL(url).searchParams.get('token')!;

describe('connect links carry mailbox tags', () => {
  it('signs the tags into the token; untagged links keep the five-part form', async () => {
    const { createConnectHubLink, createConnectLink, verifyConnectToken } = await import('../auth/connect-links.js');
    const tagged = tokenOf(createConnectHubLink(orgId, 0, ['bz:ws_1', 'BZ:WS_1', 'q4']));
    expect(tagged.split('.').length).toBe(6);
    const v = verifyConnectToken(tagged);
    expect(v).toMatchObject({ ok: true, orgId, scope: 'any', tags: ['bz:ws_1', 'q4'] });
    const provider = verifyConnectToken(tokenOf(createConnectLink('google', orgId, 1, ['bz:ws_2'])), 'google');
    expect(provider).toMatchObject({ ok: true, scope: 'google', tags: ['bz:ws_2'] });
    const plain = tokenOf(createConnectHubLink(orgId));
    expect(plain.split('.').length).toBe(5);
    expect(verifyConnectToken(plain)).toMatchObject({ ok: true, tags: [] });
  });

  it('a token whose tags were swapped is rejected', async () => {
    const { createConnectHubLink, verifyConnectToken } = await import('../auth/connect-links.js');
    const parts = tokenOf(createConnectHubLink(orgId, 0, ['bz:ws_1'])).split('.');
    parts[4] = Buffer.from(JSON.stringify(['bz:ws_other'])).toString('base64url');
    expect(verifyConnectToken(parts.join('.'))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('the OAuth callback helper adds the link tags to the mailbox, keeping tags it already has', async () => {
    const { createConnectHubLink, applyConnectLinkTags, revokeConnectLinks } = await import('../auth/connect-links.js');
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const { parseTags } = await import('../accounts/tags.js');
    const token = tokenOf(createConnectHubLink(orgId, 0, ['bz:ws_1']));
    expect(applyConnectLinkTags('cl1', token)).toEqual(['bz:ws_1']);
    expect(applyConnectLinkTags('cl1', null)).toEqual([]);
    const tags = parseTags(db.select().from(schema.accounts).where(eq(schema.accounts.id, 'cl1')).get()!.tagsJson);
    expect([...tags].sort()).toEqual(['bz:ws_1', 'existing']);
    // a link revoked between consent and callback tags nothing
    const late = tokenOf(createConnectHubLink(orgId, 0, ['late']));
    revokeConnectLinks(orgId);
    expect(applyConnectLinkTags('cl1', late)).toEqual([]);
  });

  it('POST /connect-links takes tags and returns them', async () => {
    const Fastify = (await import('fastify')).default;
    const { registerAccountRoutes } = await import('../api/accounts.js');
    const { verifyConnectToken } = await import('../auth/connect-links.js');
    const app = Fastify();
    app.addHook('preHandler', async (req) => { (req as any).orgId = orgId; (req as any).scopes = ['*']; });
    await app.register(async (api) => registerAccountRoutes(api as any), { prefix: '/api/v1' });
    const res = await app.inject({ method: 'POST', url: '/api/v1/connect-links', payload: { tags: ['bz:ws_9'] } });
    expect(res.statusCode).toBe(200);
    expect(res.json().tags).toEqual(['bz:ws_9']);
    expect(verifyConnectToken(tokenOf(res.json().url))).toMatchObject({ ok: true, tags: ['bz:ws_9'] });
    const g = await app.inject({ method: 'POST', url: '/api/v1/connect-links', payload: { provider: 'google', tags: ['bz:ws_9'] } });
    expect(verifyConnectToken(tokenOf(g.json().url), 'google')).toMatchObject({ ok: true, tags: ['bz:ws_9'] });
    // No v4 options asked for: the token stays in the v3 form and says so.
    expect(g.json()).toMatchObject({ returnUrl: null, ref: null, claimPrefix: null });
    expect(verifyConnectToken(tokenOf(g.json().url), 'google')).toMatchObject({ returnUrl: null, ref: null, claimPrefix: null });
    const ext = JSON.parse(Buffer.from(tokenOf(g.json().url).split('.')[4]!, 'base64url').toString());
    expect(ext).toEqual(['bz:ws_9']);
    // returnUrl without CONNECT_RETURN_ORIGINS configured is refused.
    const r = await app.inject({ method: 'POST', url: '/api/v1/connect-links', payload: { provider: 'google', returnUrl: 'https://x.example/return' } });
    expect(r.statusCode).toBe(400);
    await app.close();
  });
});
