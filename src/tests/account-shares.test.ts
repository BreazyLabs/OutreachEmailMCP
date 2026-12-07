import { describe, it, expect, beforeAll, vi } from 'vitest';

process.env.MASTER_KEY = Buffer.alloc(32, 41).toString('base64');
process.env.DATA_DIR = './data-test/account-shares';
process.env.BASE_URL = 'http://localhost:3000';
process.env.SAAS_MODE = 'true';
process.env.ADMIN_API_KEY = 'admin-test-key-0123456789';
process.env.WEBHOOKS_ALLOW_PRIVATE = 'true';

vi.mock('../auth/tokens.js', () => ({ getAccessToken: async () => 'fake-token' }));
vi.mock('../providers/index.js', () => ({
  providerFor: () => ({
    maxRawSize: 25 * 1024 * 1024,
    listFolders: async () => [{ id: 'INBOX', name: 'Inbox' }],
    supportsWrite: () => true,
  }),
}));

const ADMIN = { authorization: `Bearer ${process.env.ADMIN_API_KEY}` };
let app: any;
let owner: string;
let platform: string;
let other: string;
const keys: Record<string, { authorization: string }> = {};

async function buildApp() {
  const Fastify = (await import('fastify')).default;
  const { apiKeyAuth, registerApiErrorHandler } = await import('../api/plugin.js');
  const { registerAccountRoutes } = await import('../api/accounts.js');
  const { registerSendRoutes } = await import('../api/messages-send.js');
  const { registerReadRoutes } = await import('../api/messages-read.js');
  const { registerSendLogRoutes } = await import('../api/send-log.js');
  const { registerWebhookRoutes } = await import('../api/webhooks.js');
  const { registerStatsRoutes } = await import('../api/stats.js');
  const { registerWarmupRoutes } = await import('../warmup/api.js');
  const { registerProvisioningRoutes } = await import('../api/provisioning.js');
  const a = Fastify();
  registerApiErrorHandler(a);
  await a.register(
    async (api) => {
      api.addHook('preHandler', apiKeyAuth);
      for (const r of [registerAccountRoutes, registerSendRoutes, registerReadRoutes, registerSendLogRoutes, registerWebhookRoutes, registerStatsRoutes, registerWarmupRoutes]) r(api as any);
    },
    { prefix: '/api/v1' },
  );
  await a.register(async (admin) => registerProvisioningRoutes(admin as any), { prefix: '/api/v1' });
  return a;
}

async function shareRows() {
  const { db, schema } = await import('../db/index.js');
  return db.select().from(schema.accountShares).all();
}

beforeAll(async () => {
  const { runMigrations, db, schema } = await import('../db/index.js');
  runMigrations();
  const { createOrgWithOwner } = await import('../tenancy/orgs.js');
  owner = createOrgWithOwner({ orgName: 'Owner', email: 'o@share.test', password: 'pw-pw-pw-pw-1' }).orgId;
  platform = createOrgWithOwner({ orgName: 'Platform', email: 'p@share.test', password: 'pw-pw-pw-pw-1' }).orgId;
  other = createOrgWithOwner({ orgName: 'Other', email: 'x@share.test', password: 'pw-pw-pw-pw-1' }).orgId;
  const now = Date.now();
  db.insert(schema.accounts).values({ id: 'acc_s', orgId: owner, provider: 'google', email: 'sales@share.test', firstName: 'Sam', status: 'active', tagsJson: JSON.stringify(['bz:old', 'client-x']), createdAt: now, updatedAt: now }).run();
  db.insert(schema.accounts).values({ id: 'acc_own', orgId: platform, provider: 'google', email: 'own@share.test', status: 'active', createdAt: now - 1, updatedAt: now }).run();
  app = await buildApp();
  for (const [name, id] of [['owner', owner], ['platform', platform], ['other', other]] as const) {
    const res = await app.inject({ method: 'POST', url: `/api/v1/admin/orgs/${id}/api-keys`, headers: ADMIN, payload: {} });
    expect(res.statusCode).toBe(201);
    keys[name] = { authorization: `Bearer ${res.json().apiKey}` };
  }
});

describe('admin share / unshare', () => {
  it('shares idempotently, 404s unknown ids, and treats the owner as a no-op', async () => {
    const url = `/api/v1/admin/orgs/${platform}/accounts/acc_s/share`;
    expect((await app.inject({ method: 'POST', url, headers: keys.platform })).statusCode).toBe(401);
    const first = await app.inject({ method: 'POST', url, headers: ADMIN });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ ok: true, changed: true, accountId: 'acc_s', orgId: platform, ownerOrgId: owner, sharedWith: [platform] });
    const again = await app.inject({ method: 'POST', url, headers: ADMIN });
    expect(again.json()).toMatchObject({ ok: true, changed: false, sharedWith: [platform] });
    const self = await app.inject({ method: 'POST', url: `/api/v1/admin/orgs/${owner}/accounts/acc_s/share`, headers: ADMIN });
    expect(self.json()).toMatchObject({ ok: true, changed: false, sharedWith: [platform] });
    expect((await app.inject({ method: 'POST', url: `/api/v1/admin/orgs/nope/accounts/acc_s/share`, headers: ADMIN })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/v1/admin/orgs/${platform}/accounts/nope/share`, headers: ADMIN })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/admin/orgs/${platform}/accounts/nope/share`, headers: ADMIN })).statusCode).toBe(404);
    expect(await shareRows()).toHaveLength(1);

    const all = await app.inject({ method: 'GET', url: '/api/v1/admin/accounts', headers: ADMIN });
    const byId = new Map(all.json().accounts.map((a: any) => [a.id, a]));
    expect(byId.get('acc_s')).toMatchObject({ orgId: owner, sharedWith: [platform] });
    expect(byId.get('acc_own')).toMatchObject({ orgId: platform, sharedWith: [] });
  });
});

describe('what a sharee may do', () => {
  it('lists the shared mailbox with shared/ownerOrgId; tag filter still works; strangers see nothing', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/v1/accounts', headers: keys.platform });
    expect(list.statusCode).toBe(200);
    const rows = list.json();
    expect(rows.map((a: any) => a.id)).toEqual(['acc_own', 'acc_s']);
    expect(rows[0]).toMatchObject({ shared: false });
    expect(rows[0].ownerOrgId).toBeUndefined();
    // The owner's own bz: tag is not part of the sharee's view.
    expect(rows[1]).toMatchObject({ id: 'acc_s', shared: true, ownerOrgId: owner, tags: ['client-x'] });
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts?tag=bz:old', headers: keys.platform })).json()).toEqual([]);
    const tagged = await app.inject({ method: 'GET', url: '/api/v1/accounts?tag=client-x', headers: keys.platform });
    expect(tagged.json().map((a: any) => a.id)).toEqual(['acc_s']);
    const mine = await app.inject({ method: 'GET', url: '/api/v1/accounts', headers: keys.owner });
    expect(mine.json()).toEqual([expect.objectContaining({ id: 'acc_s', shared: false })]);
    const stranger = await app.inject({ method: 'GET', url: '/api/v1/accounts', headers: keys.other });
    expect(stranger.json()).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s', headers: keys.other })).statusCode).toBe(404);
  });

  it('reads the mailbox: detail, folders, send log, warmup status', async () => {
    const detail = await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s', headers: keys.platform });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ id: 'acc_s', shared: true, ownerOrgId: owner });
    const folders = await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s/folders', headers: keys.platform });
    expect(folders.json()).toEqual([{ id: 'INBOX', name: 'Inbox' }]);
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s/send-jobs', headers: keys.platform })).statusCode).toBe(200);
    const w = await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s/warmup', headers: keys.platform });
    expect(w.statusCode, w.body).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s/warmup/daily', headers: keys.platform })).statusCode).toBe(200);
    const warmup = await app.inject({ method: 'GET', url: '/api/v1/warmup', headers: keys.platform });
    expect(warmup.json().accounts.find((a: any) => a.accountId === 'acc_s')).toMatchObject({ shared: true });
  });

  it('sends through it, and can look the job up', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/accounts/acc_s/messages',
      headers: keys.platform,
      payload: { to: ['lead@example.com'], subject: 'hi', text: 'hello' },
    });
    expect(res.statusCode).toBe(202);
    const job = await app.inject({ method: 'GET', url: `/api/v1/accounts/acc_s/send-jobs/${res.json().jobId}`, headers: keys.platform });
    expect(job.json()).toMatchObject({ status: 'queued' });
    // A job of a mailbox the caller cannot reach reads as unknown.
    expect((await app.inject({ method: 'GET', url: `/api/v1/accounts/acc_s/send-jobs/${res.json().jobId}`, headers: keys.other })).statusCode).toBe(404);
  });

  it('keeps its own bz:/bzl: tags apart from the owner\'s', async () => {
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const ownerTags = () => JSON.parse(db.select().from(schema.accounts).where(eq(schema.accounts.id, 'acc_s')).get()!.tagsJson ?? '[]');
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/accounts/acc_s',
      headers: keys.platform,
      payload: { tags: ['client-x', 'bz:ws_1', 'bzl:list_9', 'sneaky'] },
    });
    expect(res.statusCode).toBe(200);
    // Share tags set, `sneaky` ignored; the owner's tags are untouched.
    expect(res.json().tags).toEqual(['bz:ws_1', 'bzl:list_9', 'client-x']);
    expect(ownerTags()).toEqual(['bz:old', 'client-x']);
    const tagged = await app.inject({ method: 'GET', url: '/api/v1/accounts?tag=bz:ws_1', headers: keys.platform });
    expect(tagged.json().map((a: any) => a.id)).toEqual(['acc_s']);
    // The owner does not see them, and its own edit does not drop them.
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s', headers: keys.owner })).json().tags).toEqual(['bz:old', 'client-x']);
    const own = await app.inject({ method: 'PATCH', url: '/api/v1/accounts/acc_s', headers: keys.owner, payload: { tags: ['bz:old', 'client-x', 'vip'] } });
    expect(own.json().tags).toEqual(['bz:old', 'client-x', 'vip']);
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s', headers: keys.platform })).json().tags).toEqual(['bz:ws_1', 'bzl:list_9', 'client-x', 'vip']);
    const cleared = await app.inject({ method: 'PATCH', url: '/api/v1/accounts/acc_s', headers: keys.platform, payload: { tags: [] } });
    expect(cleared.json().tags).toEqual(['client-x', 'vip']);
    await app.inject({ method: 'PATCH', url: '/api/v1/accounts/acc_s', headers: keys.platform, payload: { tags: ['bz:ws_1'] } });
    expect(ownerTags()).toEqual(['bz:old', 'client-x', 'vip']);
  });

  it('never drops owner tags when the owner already has the maximum', async () => {
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const full = Array.from({ length: 25 }, (_, i) => `t${String(i).padStart(2, '0')}`);
    db.update(schema.accounts).set({ tagsJson: JSON.stringify(full) }).where(eq(schema.accounts.id, 'acc_s')).run();
    const res = await app.inject({ method: 'PATCH', url: '/api/v1/accounts/acc_s', headers: keys.platform, payload: { tags: ['bz:ws_1'] } });
    expect(res.statusCode).toBe(200);
    expect(res.json().tags).toEqual(['bz:ws_1', ...full]);
    expect(JSON.parse(db.select().from(schema.accounts).where(eq(schema.accounts.id, 'acc_s')).get()!.tagsJson!)).toEqual(full);
    db.update(schema.accounts).set({ tagsJson: JSON.stringify(['bz:old', 'client-x', 'vip']) }).where(eq(schema.accounts.id, 'acc_s')).run();
  });

  it('a reconnect through the owner\'s claim link is not blocked by the sharee\'s tag', async () => {
    const { claimConflict } = await import('../auth/connect-links.js');
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const row = db.select().from(schema.accounts).where(eq(schema.accounts.id, 'acc_s')).get()!;
    // What oauth-routes checks: the mailbox's own tags, which hold no bz:ws_1.
    expect(claimConflict(JSON.parse(row.tagsJson!), { claimPrefix: 'bz:', tags: ['bz:old'] })).toBe(false);
  });

  it('a suspended sharee cannot send through it', async () => {
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    db.update(schema.orgs).set({ status: 'suspended' }).where(eq(schema.orgs.id, platform)).run();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/accounts/acc_s/messages',
        headers: keys.platform,
        payload: { to: ['lead@example.com'], subject: 'hi', text: 'hello' },
      });
      expect(res.statusCode).not.toBe(202);
      expect(res.body).toMatch(/suspended/i);
    } finally {
      db.update(schema.orgs).set({ status: 'active' }).where(eq(schema.orgs.id, platform)).run();
    }
  });

  it('cannot pause, rename, delete, control warmup or read stats', async () => {
    const forbidden = [
      { method: 'PATCH', url: '/api/v1/accounts/acc_s', payload: { status: 'disabled' } },
      { method: 'PATCH', url: '/api/v1/accounts/acc_s', payload: { firstName: 'X', tags: ['bz:x'] } },
      { method: 'DELETE', url: '/api/v1/accounts/acc_s' },
      { method: 'PUT', url: '/api/v1/accounts/acc_s/warmup', payload: { enabled: true } },
      { method: 'POST', url: '/api/v1/accounts/acc_s/warmup/start' },
      { method: 'GET', url: '/api/v1/accounts/acc_s/stats' },
    ];
    for (const r of forbidden) {
      const res = await app.inject({ ...r, headers: keys.platform });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
    }
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const row = db.select().from(schema.accounts).where(eq(schema.accounts.id, 'acc_s')).get()!;
    expect(row).toMatchObject({ status: 'active', firstName: 'Sam', orgId: owner });
    expect(row.tagsJson).not.toContain('bz:x');
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s', headers: keys.platform })).json().tags).not.toContain('bz:x');
    // The owner still can.
    expect((await app.inject({ method: 'PATCH', url: '/api/v1/accounts/acc_s', headers: keys.owner, payload: { status: 'disabled' } })).json().status).toBe('disabled');
    await app.inject({ method: 'PATCH', url: '/api/v1/accounts/acc_s', headers: keys.owner, payload: { status: 'active' } });
  });

  it('gets the mailbox\'s webhooks (org-wide and pinned) and can pin new ones', async () => {
    const pinned = await app.inject({ method: 'POST', url: '/api/v1/webhooks', headers: keys.platform, payload: { url: 'http://127.0.0.1:9/pinned', accountId: 'acc_s', events: ['message.received'] } });
    expect(pinned.statusCode).toBe(201);
    const wide = await app.inject({ method: 'POST', url: '/api/v1/webhooks', headers: keys.platform, payload: { url: 'http://127.0.0.1:9/all', events: ['message.received'], version: 2 } });
    expect(wide.statusCode, wide.body).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/v1/webhooks', headers: keys.other, payload: { url: 'http://127.0.0.1:9/x', accountId: 'acc_s', events: ['message.received'] } })).statusCode).toBe(404);
    const { dispatchEvent, hasSubscriber } = await import('../inbound/webhooks.js');
    expect(hasSubscriber(owner, 'acc_s', 'message.received')).toBe(true);
    const n = dispatchEvent({ event: 'message.received', account: { id: 'acc_s', email: 'sales@share.test', provider: 'google' }, message: { id: 'm1', from: null, to: null, subject: null, date: null, snippet: null, hasAttachments: false } } as any, owner);
    expect(n).toBe(2);
    const { db, schema } = await import('../db/index.js');
    const deliveries = db.select().from(schema.webhookDeliveries).all();
    expect(new Set(deliveries.map((d) => d.webhookId))).toEqual(new Set([pinned.json().id, wide.json().id]));
    // A v2 body carries the receiving workspace's view of the tags.
    const v2 = JSON.parse(deliveries.find((d) => d.webhookId === wide.json().id)!.payloadJson);
    expect(v2.account.tags).toEqual(['bz:ws_1', 'client-x', 'vip']);
  });
});

describe('unshare, adopt and delete', () => {
  it('unshare removes access and the sharee\'s pinned webhooks; idempotent', async () => {
    const { db, schema } = await import('../db/index.js');
    const url = `/api/v1/admin/orgs/${platform}/accounts/acc_s/share`;
    const res = await app.inject({ method: 'DELETE', url, headers: ADMIN });
    expect(res.json()).toMatchObject({ ok: true, changed: true, sharedWith: [] });
    expect((await app.inject({ method: 'DELETE', url, headers: ADMIN })).json()).toMatchObject({ ok: true, changed: false });
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s', headers: keys.platform })).statusCode).toBe(404);
    const left = db.select().from(schema.webhooks).all().filter((w) => w.orgId === platform);
    expect(left.map((w) => w.accountId)).toEqual([null]);
  });

  it('adopting into a workspace it is shared with drops that share; other sharees keep theirs', async () => {
    const { db, schema } = await import('../db/index.js');
    await app.inject({ method: 'POST', url: `/api/v1/admin/orgs/${platform}/accounts/acc_s/share`, headers: ADMIN });
    await app.inject({ method: 'POST', url: `/api/v1/admin/orgs/${other}/accounts/acc_s/share`, headers: ADMIN });
    // Unsharing dropped the earlier share tags; set one again.
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s', headers: keys.platform })).json().tags).not.toContain('bz:ws_1');
    await app.inject({ method: 'PATCH', url: '/api/v1/accounts/acc_s', headers: keys.platform, payload: { tags: ['bz:ws_1'] } });
    const pinnedOther = await app.inject({ method: 'POST', url: '/api/v1/webhooks', headers: keys.other, payload: { url: 'http://127.0.0.1:9/o', accountId: 'acc_s', events: ['message.received'] } });
    const pinnedOwner = await app.inject({ method: 'POST', url: '/api/v1/webhooks', headers: keys.owner, payload: { url: 'http://127.0.0.1:9/ow', accountId: 'acc_s', events: ['message.received'] } });
    const res = await app.inject({ method: 'POST', url: `/api/v1/admin/orgs/${platform}/accounts/adopt`, headers: ADMIN, payload: { accountId: 'acc_s' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ fromOrgId: owner });
    expect((await shareRows()).map((r) => r.orgId)).toEqual([other]);
    // Its share tags moved onto the mailbox.
    const adopted = await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s', headers: keys.platform });
    expect(adopted.json().tags).toContain('bz:ws_1');
    const ids = new Set(db.select().from(schema.webhooks).all().map((w) => w.id));
    expect(ids.has(pinnedOther.json().id)).toBe(true);
    expect(ids.has(pinnedOwner.json().id)).toBe(false);
    const list = await app.inject({ method: 'GET', url: '/api/v1/accounts', headers: keys.platform });
    expect(list.json().find((a: any) => a.id === 'acc_s')).toMatchObject({ shared: false });
    // The old owner lost it.
    expect((await app.inject({ method: 'GET', url: '/api/v1/accounts/acc_s', headers: keys.owner })).statusCode).toBe(404);
  });

  it('deleting the mailbox removes its shares', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/accounts/acc_s', headers: keys.platform });
    expect(res.statusCode).toBe(200);
    expect(await shareRows()).toEqual([]);
  });
});
