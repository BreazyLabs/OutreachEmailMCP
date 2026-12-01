import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';

process.env.MASTER_KEY = Buffer.alloc(32, 31).toString('base64');
process.env.DATA_DIR = './data-test/send-threading';
process.env.BASE_URL = 'http://localhost:3000';
process.env.SAAS_MODE = 'false';

vi.mock('../auth/tokens.js', () => ({ getAccessToken: async () => 'fake-token' }));

let orgId: string;
beforeAll(async () => {
  const { runMigrations, db, schema } = await import('../db/index.js');
  runMigrations();
  const { createOrgWithOwner } = await import('../tenancy/orgs.js');
  orgId = createOrgWithOwner({ orgName: 'Thr', email: 'o@thr.test', password: 'pw-pw-pw-pw-1' }).orgId;
  const now = Date.now();
  for (const [id, provider] of [['g1', 'google'], ['m1', 'microsoft']] as const) {
    db.insert(schema.accounts).values({ id, orgId, provider, email: `${id}@thr.test`, status: 'active', createdAt: now, updatedAt: now }).run();
  }
});
afterEach(() => vi.restoreAllMocks());

const mime = (headers: string[]) => Buffer.from([...headers, 'Subject: s', '', 'body'].join('\r\n'));

describe('Message-ID dedup lookup', () => {
  it('runs on the send_jobs_message_id index, not a scan of the mailbox', async () => {
    const { sqlite } = await import('../db/index.js');
    const { jobsByMessageIdSql } = await import('../queue/sendQueue.js');
    const plan = sqlite
      .prepare('EXPLAIN QUERY PLAN ' + jobsByMessageIdSql(4))
      .all('<a@b>', '<a@b>', 'a@b', 'a@b', 'g1', 0) as { detail: string }[];
    expect(plan.map((p) => p.detail).join(' | ')).toMatch(/send_jobs_message_id/);
  });

  it('matches bracket and case variants, scoped to the mailbox, with or without a window', async () => {
    const { enqueueSend, findRecentJobByMessageId, messageIdVariants } = await import('../queue/sendQueue.js');
    expect(messageIdVariants('<Ab@X.nl>')).toEqual(['<Ab@X.nl>', '<ab@x.nl>', 'Ab@X.nl', 'ab@x.nl']);
    const job = enqueueSend({ accountId: 'g1', source: 'api', raw: mime(['Message-ID: <idx-1@thr.test>']), envelope: { from: 'g1@thr.test', to: ['x@y.test'] }, subject: 's' });
    expect(findRecentJobByMessageId('g1', 'IDX-1@thr.test')?.id).toBe(job.id);
    expect(findRecentJobByMessageId('g1', '<idx-1@thr.test>', null)?.id).toBe(job.id);
    expect(findRecentJobByMessageId('m1', '<idx-1@thr.test>')).toBeNull();
  });

  it('a deduped resubmission returns the thread id once the job has one', async () => {
    const Fastify = (await import('fastify')).default;
    const { registerSendRoutes } = await import('../api/messages-send.js');
    const { sqlite } = await import('../db/index.js');
    const app = Fastify();
    app.addHook('preHandler', async (req) => { (req as any).orgId = orgId; (req as any).scopes = ['*']; });
    await app.register(async (api) => registerSendRoutes(api as any), { prefix: '/api/v1' });
    const payload = { to: 'x@y.test', subject: 'Re: hi', text: 'ok', messageId: '<dd-1@thr.test>', inReplyTo: '<parent@acme.test>' };
    const first = (await app.inject({ method: 'POST', url: '/api/v1/accounts/g1/messages', payload })).json();
    expect(first.threadId).toBeUndefined();
    sqlite.prepare("UPDATE send_jobs SET provider_thread_id = 'gt-9' WHERE id = ?").run(first.jobId);
    const again = (await app.inject({ method: 'POST', url: '/api/v1/accounts/g1/messages', payload })).json();
    expect(again).toMatchObject({ deduped: true, jobId: first.jobId, threadId: 'gt-9', messageId: '<dd-1@thr.test>' });
    await app.close();
  });
});

describe('Gmail replies are sent into the parent thread', () => {
  async function run(accountId: string, headers: string[], found: { id: string; threadId: string | null } | null) {
    const { enqueueSend, claimJobs, findRecentJobByMessageId } = await import('../queue/sendQueue.js');
    const { processJob } = await import('../queue/worker.js');
    const sendRaw = vi.fn(async (_a: string, _raw: Buffer, _opts?: { threadId?: string | null }) => ({ id: 'sent-1', threadId: found?.threadId ?? 'new-thread' }));
    const findMessageByRfcId = vi.fn(async () => found);
    vi.spyOn(await import('../providers/index.js'), 'providerFor').mockReturnValue({ sendRaw, findMessageByRfcId, findSentMessageId: async () => null, maxRawSize: 1e9 } as never);
    const mid = headers.find((h) => h.startsWith('Message-ID'))!.slice(12);
    // only this test's job may be in the queue
    (await import('../db/index.js')).sqlite.prepare("UPDATE send_jobs SET status = 'cancelled' WHERE status = 'queued'").run();
    enqueueSend({ accountId, source: 'api', raw: mime(headers), envelope: { from: 'a@b', to: ['x@y.test'] }, subject: 's' });
    // claimJobs takes one job per account; drain until ours is processed
    for (let i = 0; i < 5; i++) {
      const jobs = claimJobs('wt');
      for (const j of jobs) await processJob(j);
      if (findRecentJobByMessageId(accountId, mid)?.status === 'sent') break;
    }
    return { sendRaw, findMessageByRfcId, job: findRecentJobByMessageId(accountId, mid)! };
  }

  it('looks the In-Reply-To parent up and passes its threadId to the send', async () => {
    const { sendRaw, findMessageByRfcId, job } = await run('g1', ['Message-ID: <r-1@thr.test>', 'In-Reply-To: <parent-1@acme.test>'], { id: 'p1', threadId: 'gt-parent' });
    expect(findMessageByRfcId).toHaveBeenCalledWith('g1', '<parent-1@acme.test>');
    expect(sendRaw.mock.calls[0]![2]).toEqual({ threadId: 'gt-parent' });
    expect(job.providerThreadId).toBe('gt-parent');
    expect(job.providerMessageId).toBe('sent-1');
  });

  it('a first message (no In-Reply-To) sends without a lookup and keeps the new thread id', async () => {
    const { sendRaw, findMessageByRfcId, job } = await run('g1', ['Message-ID: <r-2@thr.test>'], null);
    expect(findMessageByRfcId).not.toHaveBeenCalled();
    expect(sendRaw.mock.calls[0]![2]).toBeUndefined();
    expect(job.providerThreadId).toBe('new-thread');
  });

  it('Microsoft threads on headers alone: no lookup', async () => {
    const { findMessageByRfcId } = await run('m1', ['Message-ID: <r-3@thr.test>', 'In-Reply-To: <parent-3@acme.test>'], { id: 'p3', threadId: 'conv' });
    expect(findMessageByRfcId).not.toHaveBeenCalled();
  });

  it('googleProvider.sendRaw with a threadId uses a multipart upload naming the thread', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return new Response(JSON.stringify({ id: 'gm-1', threadId: 'gt-7' }), { status: 200 });
    });
    const { googleProvider } = await import('../providers/google.js');
    const res = await googleProvider.sendRaw('g1', Buffer.from('Subject: x\r\n\r\nbody'), { threadId: 'gt-7' });
    expect(res).toEqual({ id: 'gm-1', threadId: 'gt-7' });
    expect(calls[0]!.url).toContain('uploadType=multipart');
    const ct = (calls[0]!.init.headers as Record<string, string>)['Content-Type']!;
    expect(ct).toMatch(/^multipart\/related; boundary=/);
    const body = Buffer.from(calls[0]!.init.body as Uint8Array).toString();
    expect(body).toContain('{"threadId":"gt-7"}');
    expect(body).toContain('Content-Type: message/rfc822\r\n\r\nSubject: x');
  });

  it('googleProvider.sendRaw without a threadId keeps the plain media upload', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ id: 'gm-2', threadId: 'gt-new' }), { status: 200 });
    });
    const { googleProvider } = await import('../providers/google.js');
    expect(await googleProvider.sendRaw('g1', Buffer.from('raw'))).toEqual({ id: 'gm-2', threadId: 'gt-new' });
    expect(urls[0]).toContain('uploadType=media');
  });
});
