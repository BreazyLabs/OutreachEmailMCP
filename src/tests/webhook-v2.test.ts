import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import { simpleParser } from 'mailparser';

process.env.MASTER_KEY = Buffer.alloc(32, 37).toString('base64');
process.env.DATA_DIR = './data-test/webhook-v2';
process.env.BASE_URL = 'http://localhost:3000';
process.env.SAAS_MODE = 'false';
process.env.WEBHOOKS_ALLOW_PRIVATE = 'true';

vi.mock('../auth/tokens.js', () => ({ getAccessToken: async () => 'fake-token' }));

// A scripted mailbox: inbox and Sent each have a queue of new message ids.
const upstream = {
  inbox: [] as string[],
  spam: [] as string[],
  sent: [] as string[],
  raws: {} as Record<string, Buffer>,
  threads: {} as Record<string, string>,
  initCalls: [] as string[],
};
vi.mock('../providers/index.js', () => ({
  providerFor: () => ({
    maxRawSize: 25 * 1024 * 1024,
    initCursor: async (_a: string, folder = 'INBOX') => {
      upstream.initCalls.push(folder);
      return `${folder}-0`;
    },
    pollChanges: async (_a: string, cursor: string, folder = 'INBOX') => {
      const queue = folder === 'Sent' ? upstream.sent : folder === 'Spam' ? upstream.spam : upstream.inbox;
      const ids = queue.splice(0);
      return { newMessageIds: ids, nextCursor: `${cursor}+` };
    },
    getMessageRaw: async (_a: string, id: string) => upstream.raws[id]!,
    getMessageMeta: async (_a: string, id: string) => ({ threadId: upstream.threads[id] ?? null, folder: null }),
  }),
}));

let orgId: string;
let account: any;
beforeAll(async () => {
  const { runMigrations, db, schema } = await import('../db/index.js');
  runMigrations();
  const { createOrgWithOwner } = await import('../tenancy/orgs.js');
  orgId = createOrgWithOwner({ orgName: 'Hooks', email: 'o@hooks.test', password: 'pw-pw-pw-pw-1' }).orgId;
  const now = Date.now();
  db.insert(schema.accounts).values({ id: 'wh1', orgId, provider: 'google', email: 'sales@breazy.test', status: 'active', tagsJson: JSON.stringify(['bz:ws_1']), createdAt: now, updatedAt: now }).run();
  db.insert(schema.syncState).values({ accountId: 'wh1', cursor: 'INBOX-0', lastPolledAt: null, lastError: null }).run();
  account = db.select().from(schema.accounts).all().find((a: { id: string }) => a.id === 'wh1');
});
afterEach(() => vi.restoreAllMocks());

async function api() {
  const Fastify = (await import('fastify')).default;
  const { registerWebhookRoutes } = await import('../api/webhooks.js');
  const { registerApiErrorHandler } = await import('../api/plugin.js');
  const a = Fastify();
  registerApiErrorHandler(a);
  a.addHook('preHandler', async (req) => { (req as any).orgId = orgId; (req as any).scopes = ['*']; });
  await a.register(async (x) => registerWebhookRoutes(x as any), { prefix: '/api/v1' });
  return a;
}

async function deliveries(webhookId: string) {
  const { db, schema } = await import('../db/index.js');
  const { eq } = await import('drizzle-orm');
  return db.select().from(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.webhookId, webhookId)).all();
}

async function clearDeliveries() {
  const { sqlite } = await import('../db/index.js');
  sqlite.prepare('DELETE FROM webhook_deliveries').run();
}

let v1Id: string;
let v2Id: string;
let v2Secret: string;

describe('webhook registration', () => {
  it('takes version 2, defaults to 1, and keeps message.outbound to v2 webhooks', async () => {
    const a = await api();
    const all = ['message.received', 'message.sent', 'message.failed', 'message.bounced', 'message.replied'];
    const v1 = await a.inject({ method: 'POST', url: '/api/v1/webhooks', payload: { url: 'http://127.0.0.1:9/v1', events: all } });
    expect(v1.statusCode).toBe(201);
    expect(v1.json().version).toBe(1);
    v1Id = v1.json().id;
    const v2 = await a.inject({ method: 'POST', url: '/api/v1/webhooks', payload: { url: 'http://127.0.0.1:9/v2', events: [...all, 'message.outbound'], version: 2 } });
    expect(v2.statusCode).toBe(201);
    expect(v2.json()).toMatchObject({ version: 2, events: [...all, 'message.outbound'] });
    expect(v2.json().secret).toMatch(/^whsec_/);
    v2Id = v2.json().id;
    v2Secret = v2.json().secret;
    const bad = await a.inject({ method: 'POST', url: '/api/v1/webhooks', payload: { url: 'http://127.0.0.1:9/x', events: ['message.outbound'] } });
    expect(bad.statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url: '/api/v1/webhooks', payload: { url: 'http://127.0.0.1:9/x', version: 3 } })).statusCode).toBe(400);
    await a.close();
  });
});

const INBOUND = (id: string, extra: string[] = [], body = 'Yes, let us talk.') =>
  Buffer.from(
    [
      'From: "Jan de Boer" <jan@acme.nl>',
      'To: sales@breazy.test',
      'Cc: Eva <eva@acme.nl>',
      'Subject: Re: Pilot',
      `Message-ID: <${id}>`,
      'Date: Tue, 01 Dec 2026 09:00:00 +0000',
      ...extra,
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
    ].join('\r\n'),
  );

describe('message.received', () => {
  it('v1 webhooks keep the original payload; v2 get bodies, threading, addresses and correlation', async () => {
    await clearDeliveries();
    const { enqueueSend, markSent } = await import('../queue/sendQueue.js');
    const job = enqueueSend({ accountId: 'wh1', source: 'api', raw: Buffer.from('Message-ID: <cs-1@breazy.test>\r\nSubject: Pilot\r\n\r\nhi'), envelope: { from: 'sales@breazy.test', to: ['jan@acme.nl'] }, subject: 'Pilot' });
    markSent(job.id, 'prov-out-1', 'gt-1');
    upstream.raws['in-1'] = INBOUND('reply-1@acme.nl', ['In-Reply-To: <cs-1@breazy.test>', 'References: <cs-1@breazy.test>', 'Auto-Submitted: no']);
    upstream.threads['in-1'] = 'gt-1';
    upstream.inbox.push('in-1');
    const { refreshAccountMailbox } = await import('../inbound/poller.js');
    await refreshAccountMailbox(account, 0);

    const [d1] = (await deliveries(v1Id)).filter((d) => d.event === 'message.received');
    const p1 = JSON.parse(d1!.payloadJson);
    expect(p1).toEqual({
      event: 'message.received',
      account: { id: 'wh1', email: 'sales@breazy.test', provider: 'google' },
      message: expect.objectContaining({ id: 'in-1', from: '"Jan de Boer" <jan@acme.nl>', hasAttachments: false }),
    });

    const [d2] = (await deliveries(v2Id)).filter((d) => d.event === 'message.received');
    const p2 = JSON.parse(d2!.payloadJson);
    expect(p2.id).toBe(d2!.id);
    expect(Object.keys(p2).slice(0, 3)).toEqual(['id', 'event', 'createdAt']);
    expect(p2.account).toEqual({ id: 'wh1', email: 'sales@breazy.test', provider: 'google', tags: ['bz:ws_1'] });
    expect(p2.message).toMatchObject({
      id: 'in-1',
      threadId: 'gt-1',
      folder: 'inbox',
      direction: 'in',
      messageId: '<reply-1@acme.nl>',
      inReplyTo: '<cs-1@breazy.test>',
      references: ['<cs-1@breazy.test>'],
      from: { address: 'jan@acme.nl', name: 'Jan de Boer' },
      to: [{ address: 'sales@breazy.test', name: null }],
      cc: [{ address: 'eva@acme.nl', name: 'Eva' }],
      subject: 'Re: Pilot',
      text: 'Yes, let us talk.',
      truncated: false,
      headers: { 'auto-submitted': 'no' },
      attachments: [],
      classified: { kind: 'reply', correlatedJobId: job.id, bouncedMessageId: null },
    });
    // the reply also fired message.replied, with the thread on v2
    const replied = (await deliveries(v2Id)).find((d) => d.event === 'message.replied')!;
    expect(JSON.parse(replied.payloadJson).send).toMatchObject({ jobId: job.id, threadId: 'gt-1' });
  });

  it('caps the bodies and flags truncation', async () => {
    const { messageV2, capUtf8, V2_TEXT_MAX_BYTES } = await import('../inbound/payload-v2.js');
    const parsed = await simpleParser(INBOUND('big@acme.nl', [], 'é'.repeat(V2_TEXT_MAX_BYTES)));
    const m = messageV2({ providerId: 'p', parsed, direction: 'in', threadId: null, folder: 'inbox', classified: null });
    expect(m.truncated).toBe(true);
    expect(Buffer.byteLength(m.text!, 'utf8')).toBeLessThanOrEqual(V2_TEXT_MAX_BYTES);
    expect(m.text!.endsWith('é')).toBe(true);
    expect(capUtf8('abc', 10)).toEqual({ value: 'abc', cut: false });
  });
});

describe('message.received from Junk / Spam', () => {
  it('anchors a spam cursor, then delivers what a filter put there as folder spam; warmup and our own sends are left alone', async () => {
    await clearDeliveries();
    const { refreshAccountMailbox } = await import('../inbound/poller.js');
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const identity = await import('../warmup/identity.js');
    db.update(schema.syncState).set({ spamCursor: null }).where(eq(schema.syncState.accountId, 'wh1')).run();
    upstream.initCalls.length = 0;
    await refreshAccountMailbox(account, 0);
    expect(upstream.initCalls).toContain('Spam');
    expect(db.select().from(schema.syncState).where(eq(schema.syncState.accountId, 'wh1')).get()!.spamCursor).toBe('Spam-0');

    // a form's auto-reply that Outlook filed as junk, and a warmup message that landed there too
    upstream.raws['j-auto'] = INBOUND('auto-1@acme.nl', ['Auto-Submitted: auto-replied'], 'Bedankt voor uw bericht.');
    const wm = '<wm-spam-1@breazy.test>';
    upstream.raws['j-warm'] = Buffer.from(`From: peer@warm.test\r\nTo: sales@breazy.test\r\nSubject: hello\r\nMessage-ID: ${wm}\r\n${identity.WARMUP_HEADER}: ${identity.warmupHeaderValue('wm-spam-1@breazy.test')}\r\n\r\nhi`);
    upstream.spam.push('j-auto', 'j-warm');
    await refreshAccountMailbox(account, 0);

    const got = (await deliveries(v2Id)).filter((d) => d.event === 'message.received').map((d) => JSON.parse(d.payloadJson).message);
    expect(got.map((m: { id: string }) => m.id)).toEqual(['j-auto']);
    expect(got[0]).toMatchObject({ folder: 'spam', direction: 'in', messageId: '<auto-1@acme.nl>' });
    expect(db.select().from(schema.syncState).where(eq(schema.syncState.accountId, 'wh1')).get()!.spamCursor).toBe('Spam-0+');

    // seen again by the delta feed (moved, flagged): not delivered twice
    await clearDeliveries();
    upstream.spam.push('j-auto');
    await refreshAccountMailbox(account, 0);
    expect((await deliveries(v2Id)).filter((d) => d.event === 'message.received')).toEqual([]);
  });
});

describe('message.outbound (mail sent from the mailbox UI)', () => {
  it('fires for a Sent-folder message with no send job, never for our own sends, and only to v2', async () => {
    await clearDeliveries();
    const { refreshAccountMailbox } = await import('../inbound/poller.js');
    const { enqueueSend } = await import('../queue/sendQueue.js');
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    // the first poll with a subscriber anchors the Sent cursor (and reports nothing)
    db.update(schema.syncState).set({ sentCursor: null }).where(eq(schema.syncState.accountId, 'wh1')).run();
    upstream.initCalls.length = 0;
    await refreshAccountMailbox(account, 0);
    expect(upstream.initCalls).toContain('Sent');
    expect(db.select().from(schema.syncState).where(eq(schema.syncState.accountId, 'wh1')).get()!.sentCursor).toBe('Sent-0');

    enqueueSend({ accountId: 'wh1', source: 'api', raw: Buffer.from('Message-ID: <ours-1@breazy.test>\r\nSubject: s\r\n\r\nb'), envelope: { from: 'sales@breazy.test', to: ['x@y.nl'] }, subject: 's' });
    upstream.raws['s-ours'] = Buffer.from('From: sales@breazy.test\r\nTo: x@y.nl\r\nSubject: s\r\nMessage-ID: <OURS-1@breazy.test>\r\n\r\nb');
    upstream.raws['s-ui'] = Buffer.from('From: Sales <sales@breazy.test>\r\nTo: Jan <jan@acme.nl>\r\nSubject: Re: Pilot\r\nMessage-ID: <ui-1@mail.gmail.com>\r\nIn-Reply-To: <reply-1@acme.nl>\r\n\r\nSure, Tuesday works.');
    upstream.threads['s-ui'] = 'gt-1';
    upstream.sent.push('s-ours', 's-ui');
    await refreshAccountMailbox(account, 0);

    expect((await deliveries(v1Id)).filter((d) => d.event === 'message.outbound')).toEqual([]);
    const out = (await deliveries(v2Id)).filter((d) => d.event === 'message.outbound');
    expect(out.length).toBe(1);
    const p = JSON.parse(out[0]!.payloadJson);
    expect(p.message).toMatchObject({
      id: 's-ui',
      direction: 'out',
      folder: 'sent',
      threadId: 'gt-1',
      inReplyTo: '<reply-1@acme.nl>',
      to: [{ address: 'jan@acme.nl', name: 'Jan' }],
      text: 'Sure, Tuesday works.',
      classified: null,
    });
    expect(db.select().from(schema.syncState).where(eq(schema.syncState.accountId, 'wh1')).get()!.sentCursor).toBe('Sent-0+');
  });

  it('the Sent folder is not polled when no webhook wants message.outbound', async () => {
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const { hasSubscriber } = await import('../inbound/webhooks.js');
    db.update(schema.webhooks).set({ active: 0 }).where(eq(schema.webhooks.id, v2Id)).run();
    expect(hasSubscriber(orgId, 'wh1', 'message.outbound', 2)).toBe(false);
    upstream.sent.push('s-never');
    const { refreshAccountMailbox } = await import('../inbound/poller.js');
    await refreshAccountMailbox(account, 0);
    expect(upstream.sent).toEqual(['s-never']);
    upstream.sent.length = 0;
    db.update(schema.webhooks).set({ active: 1 }).where(eq(schema.webhooks.id, v2Id)).run();
  });
});

describe('send outcomes on v2', () => {
  it('message.sent carries the thread; message.bounced the bounced Message-ID', async () => {
    await clearDeliveries();
    const { enqueueSend, markSent } = await import('../queue/sendQueue.js');
    const { emitSendOutcome } = await import('../queue/outcome-events.js');
    const { recordBounce } = await import('../inbound/correlate.js');
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const job = enqueueSend({ accountId: 'wh1', source: 'api', raw: Buffer.from('Message-ID: <cs-2@breazy.test>\r\nSubject: s\r\n\r\nb'), envelope: { from: 'sales@breazy.test', to: ['x@y.nl'] }, subject: 's' });
    markSent(job.id, 'prov-2', 'gt-2');
    emitSendOutcome(account, job.id);
    const sent = JSON.parse((await deliveries(v2Id)).find((d) => d.event === 'message.sent')!.payloadJson);
    expect(sent.send).toMatchObject({ jobId: job.id, messageId: '<cs-2@breazy.test>', providerMessageId: 'prov-2', threadId: 'gt-2', to: ['x@y.nl'] });
    expect(sent.account.tags).toEqual(['bz:ws_1']);
    const v1sent = JSON.parse((await deliveries(v1Id)).find((d) => d.event === 'message.sent')!.payloadJson);
    expect(v1sent.send.threadId).toBeUndefined();
    expect(v1sent.id).toBeUndefined();

    const fresh = db.select().from(schema.sendJobs).where(eq(schema.sendJobs.id, job.id)).get()!;
    recordBounce(account, fresh, { kind: 'bounce', originalMessageId: '<cs-2@breazy.test>', type: 'hard', code: '5.1.1', recipient: 'x@y.nl', diagnostic: 'no such user' });
    const bounced = JSON.parse((await deliveries(v2Id)).find((d) => d.event === 'message.bounced')!.payloadJson);
    expect(bounced.send.bounce).toEqual({ type: 'hard', code: '5.1.1', recipient: 'x@y.nl', diagnostic: 'no such user', originalMessageId: '<cs-2@breazy.test>' });
  });
});

describe('signatures', () => {
  it('v2 deliveries are signed t=<unix>,v1=HMAC("<t>.<body>"); v1 deliveries keep sha256=', async () => {
    await clearDeliveries();
    const { dispatchEvent, deliverOne, verifySignatureV2 } = await import('../inbound/webhooks.js');
    dispatchEvent({ event: 'message.received', account: { id: 'wh1', email: 'sales@breazy.test', provider: 'google' }, message: { id: 'x', from: null, to: null, subject: null, date: null, snippet: null, hasAttachments: false } }, orgId);
    const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      seen.push({ url: String(url), headers: init!.headers as Record<string, string>, body: String(init!.body) });
      return new Response('ok', { status: 200 });
    });
    for (const d of [...(await deliveries(v1Id)), ...(await deliveries(v2Id))]) await deliverOne(d);
    const v2 = seen.find((s) => s.url.endsWith('/v2'))!;
    const sig = v2.headers['X-OutreachEmailMCP-Signature']!;
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig)!;
    expect(m).not.toBeNull();
    const expected = crypto.createHmac('sha256', v2Secret).update(`${m[1]}.${v2.body}`).digest('hex');
    expect(m[2]).toBe(expected);
    expect(verifySignatureV2(sig, v2Secret, v2.body)).toBe(true);
    expect(v2.headers['X-OutreachEmailMCP-Delivery']).toBe(JSON.parse(v2.body).id);
    expect(v2.headers['X-OutreachEmailMCP-Event']).toBe('message.received');
    const v1 = seen.find((s) => s.url.endsWith('/v1'))!;
    expect(v1.headers['X-OutreachEmailMCP-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it('the reference verifier rejects tampering, a wrong secret and stale timestamps', async () => {
    const { signatureV2, verifySignatureV2 } = await import('../inbound/webhooks.js');
    const now = 1_800_000_000;
    const sig = signatureV2('whsec_x', '{"a":1}', now);
    expect(verifySignatureV2(sig, 'whsec_x', '{"a":1}', 300, now + 299)).toBe(true);
    expect(verifySignatureV2(sig, 'whsec_x', '{"a":2}', 300, now)).toBe(false);
    expect(verifySignatureV2(sig, 'whsec_y', '{"a":1}', 300, now)).toBe(false);
    expect(verifySignatureV2(sig, 'whsec_x', '{"a":1}', 300, now + 301)).toBe(false);
    expect(verifySignatureV2('sha256=abc', 'whsec_x', '{"a":1}')).toBe(false);
    expect(verifySignatureV2(null, 'whsec_x', '{"a":1}')).toBe(false);
  });
});
