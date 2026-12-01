import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { simpleParser } from 'mailparser';

process.env.MASTER_KEY = Buffer.alloc(32, 33).toString('base64');
process.env.DATA_DIR = './data-test/forward';
process.env.BASE_URL = 'http://localhost:3000';
process.env.SAAS_MODE = 'false';

const ORIGINAL = [
  'From: Jan de Boer <jan@acme.nl>',
  'To: Sales <sales@breazy.test>',
  'Cc: ops@acme.nl',
  'Subject: Pilot next week',
  'Date: Mon, 30 Nov 2026 10:00:00 +0100',
  'Message-ID: <orig-1@acme.nl>',
  'References: <cs-root@breazy.test>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"',
  '',
  '--b1',
  'Content-Type: multipart/alternative; boundary="b2"',
  '',
  '--b2',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Can we start Tuesday?',
  '--b2',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Can we start <b>Tuesday</b>?</p>',
  '--b2--',
  '--b1',
  'Content-Type: application/pdf; name="plan.pdf"',
  'Content-Disposition: attachment; filename="plan.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('%PDF-1.4 plan').toString('base64'),
  '--b1--',
  '',
].join('\r\n');

describe('buildForward (pure)', () => {
  it('Fwd: subject, preface, forwarded block, quoted text and HTML, References without In-Reply-To', async () => {
    const { buildForward, forwardSubject, FORWARD_MARKER } = await import('../mime/forward.js');
    const original = await simpleParser(Buffer.from(ORIGINAL));
    const mail = buildForward(original, { to: ['eva@acme.nl'], text: 'See below', html: '<p>See below</p>', includeAttachments: true, messageId: '<fw-1@breazy.test>' }, 'sales@breazy.test');
    expect(mail.subject).toBe('Fwd: Pilot next week');
    expect(forwardSubject('FW: Pilot')).toBe('FW: Pilot');
    expect(forwardSubject('Fwd: Pilot')).toBe('Fwd: Pilot');
    expect(forwardSubject('Re: Pilot')).toBe('Fwd: Re: Pilot');
    const text = String(mail.text);
    expect(text.startsWith('See below\n\n' + FORWARD_MARKER)).toBe(true);
    expect(text).toContain('From: "Jan de Boer" <jan@acme.nl>');
    expect(text).toContain('Date: Mon, 30 Nov 2026 10:00:00 +0100');
    expect(text).toContain('Subject: Pilot next week');
    expect(text).toContain('Cc: ops@acme.nl');
    expect(text.trimEnd().endsWith('Can we start Tuesday?')).toBe(true);
    const html = String(mail.html);
    expect(html.startsWith('<p>See below</p>')).toBe(true);
    expect(html).toContain('From: &quot;Jan de Boer&quot; &lt;jan@acme.nl&gt;<br>');
    expect(html).toContain('<p>Can we start <b>Tuesday</b>?</p>');
    expect(mail.references).toEqual(['<cs-root@breazy.test>', '<orig-1@acme.nl>']);
    expect(mail.inReplyTo).toBeUndefined();
    expect(mail.messageId).toBe('<fw-1@breazy.test>');
    expect((mail.attachments as { filename: string }[]).map((a) => a.filename)).toEqual(['plan.pdf']);
  });

  it('a plain-text original with a text preface stays plain text; attachments can be left out', async () => {
    const { buildForward } = await import('../mime/forward.js');
    const original = await simpleParser(Buffer.from('From: a@b.nl\r\nSubject: Hi\r\nMessage-ID: <p-1@b.nl>\r\n\r\nPlain body'));
    const mail = buildForward(original, { to: ['x@y.nl'], text: 'fyi', includeAttachments: false }, 'me@z.nl');
    expect(mail.html).toBeUndefined();
    expect(mail.attachments).toEqual([]);
    expect(mail.references).toEqual(['<p-1@b.nl>']);
  });
});

describe('POST /accounts/:id/messages/:messageId/forward', () => {
  let orgId: string;
  beforeAll(async () => {
    const { runMigrations, db, schema } = await import('../db/index.js');
    runMigrations();
    const { createOrgWithOwner } = await import('../tenancy/orgs.js');
    orgId = createOrgWithOwner({ orgName: 'Fwd', email: 'o@fwd.test', password: 'pw-pw-pw-pw-1' }).orgId;
    const now = Date.now();
    db.insert(schema.accounts).values({ id: 'fw1', orgId, provider: 'google', email: 'sales@breazy.test', displayName: 'Sales', status: 'active', createdAt: now, updatedAt: now }).run();
  });
  afterEach(() => vi.restoreAllMocks());

  async function app(provider: Record<string, unknown>) {
    vi.spyOn(await import('../providers/index.js'), 'providerFor').mockReturnValue({ maxRawSize: 25 * 1024 * 1024, ...provider } as never);
    const Fastify = (await import('fastify')).default;
    const { registerForwardRoutes } = await import('../api/messages-forward.js');
    const { registerApiErrorHandler } = await import('../api/plugin.js');
    const a = Fastify();
    registerApiErrorHandler(a);
    a.addHook('preHandler', async (req) => { (req as any).orgId = orgId; (req as any).scopes = ['*']; });
    await a.register(async (api) => registerForwardRoutes(api as any), { prefix: '/api/v1' });
    return a;
  }

  it('queues the forward with the original attached, and dedups a resubmission', async () => {
    const getMessageRaw = vi.fn(async () => Buffer.from(ORIGINAL));
    const a = await app({ getMessageRaw });
    const payload = { to: ['eva@acme.nl'], text: 'Eva, for you', messageId: '<fw-route-1@breazy.test>' };
    const res = await a.inject({ method: 'POST', url: '/api/v1/accounts/fw1/messages/prov-77/forward', payload });
    expect(res.statusCode).toBe(202);
    const first = res.json();
    expect(first.messageId).toBe('<fw-route-1@breazy.test>');
    expect(getMessageRaw).toHaveBeenCalledWith('fw1', 'prov-77');

    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const fs = await import('node:fs');
    const job = db.select().from(schema.sendJobs).where(eq(schema.sendJobs.id, first.jobId)).get()!;
    expect(job.subject).toBe('Fwd: Pilot next week');
    const sent = await simpleParser(fs.readFileSync(job.rawPath!));
    expect(sent.from?.text).toBe('"Sales" <sales@breazy.test>');
    expect(sent.references).toEqual(['<cs-root@breazy.test>', '<orig-1@acme.nl>']);
    expect(sent.inReplyTo).toBeUndefined();
    expect(sent.attachments.map((x) => x.filename)).toEqual(['plan.pdf']);
    expect(sent.text).toContain('Can we start Tuesday?');

    const again = (await a.inject({ method: 'POST', url: '/api/v1/accounts/fw1/messages/prov-77/forward', payload })).json();
    expect(again).toMatchObject({ deduped: true, jobId: first.jobId });
    await a.close();
  });

  it('resolves ?rfcMessageId= through the mailbox search, and 404s on an unknown one', async () => {
    const findMessageByRfcId = vi.fn(async (_a: string, id: string) => (id === '<orig-1@acme.nl>' ? { id: 'prov-88', threadId: 't' } : null));
    const getMessageRaw = vi.fn(async () => Buffer.from(ORIGINAL));
    const a = await app({ getMessageRaw, findMessageByRfcId });
    const ok = await a.inject({ method: 'POST', url: '/api/v1/accounts/fw1/messages/-/forward?rfcMessageId=' + encodeURIComponent('<orig-1@acme.nl>'), payload: { to: 'eva@acme.nl', includeAttachments: false } });
    expect(ok.statusCode).toBe(202);
    expect(getMessageRaw).toHaveBeenCalledWith('fw1', 'prov-88');
    const miss = await a.inject({ method: 'POST', url: '/api/v1/accounts/fw1/messages/-/forward?rfcMessageId=' + encodeURIComponent('<nope@acme.nl>'), payload: { to: 'eva@acme.nl' } });
    expect(miss.statusCode).toBe(404);
    await a.close();
  });

  it('a message the provider no longer has is a 404, a bad body a 400', async () => {
    const { MessageGoneError } = await import('../providers/errors.js');
    const a = await app({ getMessageRaw: async () => { throw new MessageGoneError('Gmail GET: HTTP 404'); } });
    expect((await a.inject({ method: 'POST', url: '/api/v1/accounts/fw1/messages/gone/forward', payload: { to: 'x@y.nl' } })).statusCode).toBe(404);
    expect((await a.inject({ method: 'POST', url: '/api/v1/accounts/fw1/messages/gone/forward', payload: {} })).statusCode).toBe(400);
    await a.close();
  });
});
