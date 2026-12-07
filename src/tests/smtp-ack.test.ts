import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import net from 'node:net';

process.env.MASTER_KEY = Buffer.alloc(32, 41).toString('base64');
process.env.DATA_DIR = './data-test/smtp-ack';
process.env.BASE_URL = 'http://localhost:3000';
process.env.SAAS_MODE = 'false';
process.env.SMTPS_PORT = '0';
process.env.SMTP_BIND = '127.0.0.1';
process.env.SMTP_ALLOW_INSECURE_AUTH = 'true';
process.env.SMTP_ACK_TIMEOUT_MS = '3000';
process.env.SMTP_ACK_HARD_TIMEOUT_MS = '6000';

// The provider the worker sends through: each test decides what it does.
const send = { impl: async (_accountId: string): Promise<{ id: string; threadId: string | null }> => ({ id: 'prov-1', threadId: null }) };
const sendCalls: string[] = [];
vi.mock('../providers/index.js', () => ({
  providerFor: () => ({
    maxRawSize: 25 * 1024 * 1024,
    sendRaw: async (accountId: string) => {
      sendCalls.push(accountId);
      return send.impl(accountId);
    },
    findSentMessageId: async () => null,
    findMessageByRfcId: async () => null,
    supportsWrite: () => true,
  }),
}));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

let orgId: string;
const now = Date.now();
async function seedAccount(id: string, status: 'active' | 'auth_error' | 'disabled', provider: 'google' | 'microsoft' = 'google', email = `${id}@ack.test`, tags: string[] | null = null) {
  const { db, schema } = await import('../db/index.js');
  db.insert(schema.accounts).values({ id, orgId, provider, email, status, tagsJson: tags ? JSON.stringify(tags) : null, createdAt: now, updatedAt: now }).run();
  const { createSmtpCredential } = await import('../smtp/credentials.js');
  const account = db.select().from(schema.accounts).all().find((a) => a.id === id)!;
  return createSmtpCredential(account);
}
async function setStatus(id: string, status: 'active' | 'auth_error' | 'disabled') {
  const { db, schema } = await import('../db/index.js');
  const { eq } = await import('drizzle-orm');
  db.update(schema.accounts).set({ status }).where(eq(schema.accounts.id, id)).run();
}
async function job(id: string) {
  const { db, schema } = await import('../db/index.js');
  const { eq } = await import('drizzle-orm');
  return db.select().from(schema.sendJobs).where(eq(schema.sendJobs.id, id)).get()!;
}
const raw = (mid: string) => Buffer.from(`Message-ID: <${mid}@ack.test>\r\nSubject: hi\r\n\r\nbody`);

beforeAll(async () => {
  process.env.SMTP_PORT = String(await freePort());
  const { runMigrations } = await import('../db/index.js');
  runMigrations();
  const { createOrgWithOwner } = await import('../tenancy/orgs.js');
  orgId = createOrgWithOwner({ orgName: 'Ack', email: 'o@ack.test', password: 'pw-pw-pw-pw-1' }).orgId;
});

describe('login is refused for a mailbox that cannot send', () => {
  it('lets an active mailbox in, refuses auth_error and disabled ones with a reason, and a wrong password as invalid', async () => {
    const { checkProxyCredential } = await import('../smtp/credentials.js');
    const a = await seedAccount('cred-active', 'active');
    const b = await seedAccount('cred-broken', 'auth_error');
    const c = await seedAccount('cred-off', 'disabled');
    expect(checkProxyCredential(a.username, a.password).ok).toBe(true);
    const broken = checkProxyCredential(b.username, b.password);
    expect(broken).toMatchObject({ ok: false, reason: 'inactive' });
    expect(broken.ok === false && broken.reason === 'inactive' && broken.message).toMatch(/reconnected/);
    expect(checkProxyCredential(c.username, c.password)).toMatchObject({ ok: false, reason: 'inactive' });
    expect(checkProxyCredential(a.username, 'nope')).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('awaitDelivery only reports sent when the provider took the message', () => {
  it('sent: the worker delivered it', async () => {
    await seedAccount('aw-ok', 'active');
    const { enqueueSend, claimJobs } = await import('../queue/sendQueue.js');
    const { processJob } = await import('../queue/worker.js');
    const { awaitDelivery } = await import('../queue/ack.js');
    const j = enqueueSend({ accountId: 'aw-ok', source: 'smtp', raw: raw('aw-ok'), envelope: { from: 'aw-ok@ack.test', to: ['x@y.test'] }, subject: 'hi' });
    const waiting = awaitDelivery(j.id, { timeoutMs: 2000, hardTimeoutMs: 4000, pollMs: 20 });
    for (const c of claimJobs('t').filter((c) => c.id === j.id)) await processJob(c);
    expect(await waiting).toEqual({ kind: 'sent', jobId: j.id, providerMessageId: 'prov-1' });
  });

  it('not-sent: the mailbox lost its grant while the job waited; the job is cancelled and its spool file removed', async () => {
    await seedAccount('aw-lost', 'active');
    const { enqueueSend } = await import('../queue/sendQueue.js');
    const { awaitDelivery } = await import('../queue/ack.js');
    const j = enqueueSend({ accountId: 'aw-lost', source: 'smtp', raw: raw('aw-lost'), envelope: { from: 'aw-lost@ack.test', to: ['x@y.test'] }, subject: 'hi' });
    await setStatus('aw-lost', 'auth_error');
    const out = await awaitDelivery(j.id, { timeoutMs: 2000, hardTimeoutMs: 4000, pollMs: 20 });
    expect(out.kind).toBe('not-sent');
    const row = await job(j.id);
    expect(row.status).toBe('cancelled');
    expect(row.rawPath).toBeNull();
  });

  it('not-sent: nothing picked it up in time; it is cancelled so it can never go out later', async () => {
    await seedAccount('aw-slow', 'active');
    const { enqueueSend, claimJobs } = await import('../queue/sendQueue.js');
    const { awaitDelivery } = await import('../queue/ack.js');
    const j = enqueueSend({ accountId: 'aw-slow', source: 'smtp', raw: raw('aw-slow'), envelope: { from: 'aw-slow@ack.test', to: ['x@y.test'] }, subject: 'hi' });
    const out = await awaitDelivery(j.id, { timeoutMs: 100, hardTimeoutMs: 1000, pollMs: 20 });
    expect(out.kind).toBe('not-sent');
    expect((await job(j.id)).status).toBe('cancelled');
    expect(claimJobs('t2').some((c) => c.id === j.id)).toBe(false);
  });

  it('unknown: a send in flight past the hard limit is not reported as sent', async () => {
    await seedAccount('aw-flight', 'active');
    const { enqueueSend, claimJobs } = await import('../queue/sendQueue.js');
    const { awaitDelivery } = await import('../queue/ack.js');
    const j = enqueueSend({ accountId: 'aw-flight', source: 'smtp', raw: raw('aw-flight'), envelope: { from: 'aw-flight@ack.test', to: ['x@y.test'] }, subject: 'hi' });
    expect(claimJobs('t3').some((c) => c.id === j.id)).toBe(true); // now 'sending', never finished
    const out = await awaitDelivery(j.id, { timeoutMs: 50, hardTimeoutMs: 150, pollMs: 20 });
    expect(out).toEqual({ kind: 'unknown', jobId: j.id });
  });

  it('failed: a permanent provider refusal maps to 554, our own failures to 451', async () => {
    const { ackReply } = await import('../smtp/server.js');
    expect(ackReply({ kind: 'sent', jobId: 'j', providerMessageId: null })).toMatchObject({ ok: true });
    expect(ackReply({ kind: 'failed', jobId: 'j', error: 'bad recipient' })).toMatchObject({ ok: false, code: 554 });
    expect(ackReply({ kind: 'not-sent', jobId: 'j', error: 'x' })).toMatchObject({ ok: false, code: 451 });
    expect(ackReply({ kind: 'unknown', jobId: 'j' })).toMatchObject({ ok: false, code: 451 });
  });

  it('cancelAbandonedSubmissions clears old queued SMTP jobs only', async () => {
    await seedAccount('aw-old', 'auth_error');
    const { enqueueSend } = await import('../queue/sendQueue.js');
    const { cancelAbandonedSubmissions } = await import('../queue/ack.js');
    const { sqlite } = await import('../db/index.js');
    const old = enqueueSend({ accountId: 'aw-old', source: 'smtp', raw: raw('aw-old1'), envelope: { from: 'aw-old@ack.test', to: ['x@y.test'] }, subject: 's' });
    const api = enqueueSend({ accountId: 'aw-old', source: 'api', raw: raw('aw-old2'), envelope: { from: 'aw-old@ack.test', to: ['x@y.test'] }, subject: 's' });
    const recent = enqueueSend({ accountId: 'aw-old', source: 'smtp', raw: raw('aw-old3'), envelope: { from: 'aw-old@ack.test', to: ['x@y.test'] }, subject: 's' });
    sqlite.prepare('UPDATE send_jobs SET created_at = ? WHERE id IN (?, ?)').run(Date.now() - 3600_000, old.id, api.id);
    expect(cancelAbandonedSubmissions(10 * 60_000)).toBe(1);
    expect((await job(old.id)).status).toBe('cancelled');
    expect((await job(api.id)).status).toBe('queued');
    expect((await job(recent.id)).status).toBe('queued');
  });
});

describe('one connection per address: a reconnect on the other provider switches the account in place', () => {
  it('keeps id, logins and tags; drops the old mailbox state; bumps UIDVALIDITY', async () => {
    const cred = await seedAccount('sw-1', 'auth_error', 'google', 'joep@switch.test', ['releads']);
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const { saveTokens } = await import('../auth/tokens.js');
    const { uidValidity } = await import('../imap/index-store.js');
    saveTokens('sw-1', { accessToken: 'g-at', refreshToken: 'g-rt', expiresAt: now + 3600_000, scopes: 'x' });
    db.insert(schema.syncState).values({ accountId: 'sw-1', cursor: 'gmail-history-1' }).run();
    const env = JSON.stringify({ subject: 's' });
    db.insert(schema.imapMessages).values([
      { id: 'sw-m1', accountId: 'sw-1', uid: 1, providerMessageId: 'gmail-1', internalDate: now, size: 1, envelopeJson: env, createdAt: now },
      { id: 'sw-m2', accountId: 'sw-1', uid: 2, providerMessageId: 'local-2', internalDate: now, size: 1, envelopeJson: env, localPath: '/tmp/x.eml', createdAt: now },
    ]).run();
    const before = db.select().from(schema.accounts).where(eq(schema.accounts.id, 'sw-1')).get()!;

    const { switchAccountProvider } = await import('../accounts/provider-switch.js');
    switchAccountProvider(before, 'microsoft', now + 1000);

    const after = db.select().from(schema.accounts).where(eq(schema.accounts.id, 'sw-1')).get()!;
    expect(after.provider).toBe('microsoft');
    expect(JSON.parse(after.tagsJson!)).toEqual(['releads']);
    expect(uidValidity(after)).toBeGreaterThan(uidValidity(before));
    expect(db.select().from(schema.oauthTokens).where(eq(schema.oauthTokens.accountId, 'sw-1')).get()).toBeUndefined();
    expect(db.select().from(schema.syncState).where(eq(schema.syncState.accountId, 'sw-1')).get()).toBeUndefined();
    expect(db.select().from(schema.imapMessages).where(eq(schema.imapMessages.accountId, 'sw-1')).all().map((r) => r.id)).toEqual(['sw-m2']);
    // the sequencer's existing login reaches the same account once it is active again
    await setStatus('sw-1', 'active');
    const { checkProxyCredential } = await import('../smtp/credentials.js');
    const check = checkProxyCredential(cred.username, cred.password);
    expect(check.ok && check.account.id).toBe('sw-1');
  });

  it('a second account for the same address cannot exist', async () => {
    await seedAccount('one-g', 'active', 'google', 'one@switch.test');
    await expect(seedAccount('one-m', 'active', 'microsoft', 'one@switch.test')).rejects.toThrow(/UNIQUE/);
  });
});

describe('SMTP end to end: 250 only after the provider accepted', () => {
  let stopWorker: () => void;
  let servers: { close: (cb: () => void) => void }[];
  beforeAll(async () => {
    const { startSmtpServer } = await import('../smtp/server.js');
    const { startSendWorker } = await import('../queue/worker.js');
    servers = startSmtpServer();
    stopWorker = startSendWorker();
    await new Promise((r) => setTimeout(r, 200));
  });
  afterAll(async () => {
    stopWorker();
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  });
  const transport = async (user: string, pass: string) => {
    const nodemailer = (await import('nodemailer')).default;
    return nodemailer.createTransport({ host: '127.0.0.1', port: Number(process.env.SMTP_PORT), secure: false, ignoreTLS: true, auth: { user, pass } });
  };

  it('a working mailbox gets 250 after the send', async () => {
    const cred = await seedAccount('e2e-ok', 'active');
    sendCalls.length = 0;
    const t = await transport(cred.username, cred.password);
    const info = await t.sendMail({ from: 'e2e-ok@ack.test', to: 'r@y.test', subject: 's', text: 'b' });
    expect(info.response).toMatch(/^250 .*Sent as/);
    expect(sendCalls).toContain('e2e-ok');
  });

  it('a disconnected mailbox is refused at login: nothing is queued', async () => {
    const cred = await seedAccount('e2e-dead', 'auth_error');
    const t = await transport(cred.username, cred.password);
    await expect(t.sendMail({ from: 'e2e-dead@ack.test', to: 'r@y.test', subject: 's', text: 'b' })).rejects.toMatchObject({ code: 'EAUTH', responseCode: 535 });
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    expect(db.select().from(schema.sendJobs).where(eq(schema.sendJobs.accountId, 'e2e-dead')).all()).toHaveLength(0);
  });

  it('a provider that keeps failing gets 451 and the job is cancelled, not left to go out later', async () => {
    const cred = await seedAccount('e2e-flaky', 'active');
    const { RetryableError } = await import('../providers/errors.js');
    send.impl = async () => {
      throw new RetryableError('upstream 503');
    };
    try {
      const t = await transport(cred.username, cred.password);
      await expect(t.sendMail({ from: 'e2e-flaky@ack.test', to: 'r@y.test', subject: 's', text: 'b' })).rejects.toMatchObject({ responseCode: 451 });
    } finally {
      send.impl = async () => ({ id: 'prov-1', threadId: null });
    }
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const rows = db.select().from(schema.sendJobs).where(eq(schema.sendJobs.accountId, 'e2e-flaky')).all();
    expect(rows.map((r) => r.status)).toEqual(['cancelled']);
  }, 15_000);

  it('a resubmission of a sent message is answered from the first send, not sent twice', async () => {
    const cred = await seedAccount('e2e-dup', 'active');
    const t = await transport(cred.username, cred.password);
    const msg = { from: 'e2e-dup@ack.test', to: 'r@y.test', subject: 's', text: 'b', messageId: '<dup-1@ack.test>' };
    sendCalls.length = 0;
    await t.sendMail(msg);
    const again = await t.sendMail(msg);
    expect(again.response).toMatch(/^250/);
    expect(sendCalls.filter((c) => c === 'e2e-dup')).toHaveLength(1);
  });
});

describe('a refresh that fails after the account was disabled', () => {
  it('leaves it disabled', async () => {
    await seedAccount('dis-1', 'disabled');
    const { markAuthError } = await vi.importActual<typeof import('../auth/tokens.js')>('../auth/tokens.js');
    markAuthError('dis-1', 'invalid_grant');
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    expect(db.select().from(schema.accounts).where(eq(schema.accounts.id, 'dis-1')).get()!.status).toBe('disabled');
  });
});
