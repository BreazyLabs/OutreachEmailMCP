import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { simpleParser } from 'mailparser';

process.env.MASTER_KEY = Buffer.alloc(32, 35).toString('base64');
process.env.DATA_DIR = './data-test/message-lookup';
process.env.BASE_URL = 'http://localhost:3000';
process.env.SAAS_MODE = 'false';

vi.mock('../auth/tokens.js', () => ({ getAccessToken: async () => 'fake-token' }));

const raw = (id: string, extra: string[] = [], body = 'Hello') =>
  Buffer.from(
    [
      'From: "Jan de Boer" <jan@acme.nl>',
      'To: Sales <sales@breazy.test>, eva@acme.nl',
      'Cc: ops@acme.nl',
      'Reply-To: Assistant <assist@acme.nl>',
      'Subject: Re: Pilot',
      `Message-ID: <${id}>`,
      'In-Reply-To: <cs-1@breazy.test>',
      'Auto-Submitted: auto-replied',
      'List-Unsubscribe: <mailto:unsub@acme.nl>',
      ...extra,
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
    ].join('\r\n'),
  );

let orgId: string;
beforeAll(async () => {
  const { runMigrations, db, schema } = await import('../db/index.js');
  runMigrations();
  const { createOrgWithOwner } = await import('../tenancy/orgs.js');
  orgId = createOrgWithOwner({ orgName: 'Lookup', email: 'o@lu.test', password: 'pw-pw-pw-pw-1' }).orgId;
  const now = Date.now();
  db.insert(schema.accounts).values({ id: 'lu1', orgId, provider: 'google', email: 'sales@breazy.test', status: 'active', createdAt: now, updatedAt: now }).run();
});
afterEach(() => vi.restoreAllMocks());

describe('structured message detail', () => {
  it('adds structured addresses, the header subset, thread and folder next to the strings', async () => {
    const { messageDetailOf } = await import('../api/message-detail.js');
    const d = messageDetailOf('p1', await simpleParser(raw('in-1@acme.nl')), false, { threadId: 't-1', folder: 'inbox' });
    expect(d).toMatchObject({
      threadId: 't-1',
      folder: 'inbox',
      from: '"Jan de Boer" <jan@acme.nl>',
      fromAddress: { address: 'jan@acme.nl', name: 'Jan de Boer' },
      toList: [{ address: 'sales@breazy.test', name: 'Sales' }, { address: 'eva@acme.nl', name: null }],
      ccList: [{ address: 'ops@acme.nl', name: null }],
      replyToList: [{ address: 'assist@acme.nl', name: 'Assistant' }],
      inReplyTo: '<cs-1@breazy.test>',
    });
    const headers = d.headers as Record<string, string>;
    expect(headers['auto-submitted']).toBe('auto-replied');
    expect(headers['list-unsubscribe']).toBe('<mailto:unsub@acme.nl>');
    expect(headers['content-type']).toMatch(/^text\/plain; charset=utf-8/);
    expect(headers.precedence).toBeUndefined();
  });
});

describe('lookup routes', () => {
  async function app(provider: Record<string, unknown>) {
    vi.spyOn(await import('../providers/index.js'), 'providerFor').mockReturnValue(provider as never);
    const Fastify = (await import('fastify')).default;
    const { registerReadRoutes } = await import('../api/messages-read.js');
    const { registerThreadRoutes } = await import('../api/threads.js');
    const { registerApiErrorHandler } = await import('../api/plugin.js');
    const a = Fastify();
    registerApiErrorHandler(a);
    a.addHook('preHandler', async (req) => { (req as any).orgId = orgId; (req as any).scopes = ['*']; });
    await a.register(async (api) => { registerReadRoutes(api as any); registerThreadRoutes(api as any); }, { prefix: '/api/v1' });
    return a;
  }

  it('GET messages/by-rfc-id finds sent or inbox mail by Message-ID', async () => {
    const findMessageByRfcId = vi.fn(async (_a: string, id: string) => (id === '<sent-1@breazy.test>' ? { id: 'prov-s', threadId: 'thr-s' } : null));
    const a = await app({
      findMessageByRfcId,
      getMessageRaw: async () => raw('sent-1@breazy.test'),
      getMessageMeta: async () => ({ threadId: 'thr-s', folder: 'sent' }),
    });
    const hit = await a.inject({ method: 'GET', url: '/api/v1/accounts/lu1/messages/by-rfc-id?messageId=' + encodeURIComponent('<sent-1@breazy.test>') });
    expect(hit.statusCode).toBe(200);
    expect(hit.json()).toMatchObject({ id: 'prov-s', threadId: 'thr-s', folder: 'sent', messageId: '<sent-1@breazy.test>' });
    const miss = await a.inject({ method: 'GET', url: '/api/v1/accounts/lu1/messages/by-rfc-id?messageId=' + encodeURIComponent('<x@y>') });
    expect(miss.statusCode).toBe(404);
    expect((await a.inject({ method: 'GET', url: '/api/v1/accounts/lu1/messages/by-rfc-id' })).statusCode).toBe(400);
    await a.close();
  });

  it('GET messages/:id survives a failing metadata call (thread and folder null)', async () => {
    const a = await app({
      getMessageRaw: async () => raw('in-2@acme.nl'),
      getMessageMeta: async () => { throw new Error('meta down'); },
    });
    const res = await a.inject({ method: 'GET', url: '/api/v1/accounts/lu1/messages/p-2' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 'p-2', threadId: null, folder: null, fromAddress: { address: 'jan@acme.nl' } });
    await a.close();
  });

  it('GET threads/:threadId returns the conversation oldest first, capped, 404 when empty', async () => {
    const listThreadMessageIds = vi.fn(async (_a: string, threadId: string, limit: number) =>
      threadId === 'thr-1' ? ['m1', 'm2', 'm3'].slice(0, limit) : [],
    );
    const a = await app({
      listThreadMessageIds,
      getMessageRaw: async (_a: string, id: string) => raw(`${id}@acme.nl`, [], `body ${id}`),
      getMessageMeta: async (_a: string, id: string) => ({ threadId: 'thr-1', folder: id === 'm2' ? 'sent' : 'inbox' }),
    });
    const res = await a.inject({ method: 'GET', url: '/api/v1/accounts/lu1/threads/thr-1' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.threadId).toBe('thr-1');
    expect(body.messages.map((m: { id: string }) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(body.messages[1].folder).toBe('sent');
    expect(listThreadMessageIds).toHaveBeenCalledWith('lu1', 'thr-1', 100);
    await a.inject({ method: 'GET', url: '/api/v1/accounts/lu1/threads/thr-1?limit=2' });
    expect(listThreadMessageIds).toHaveBeenLastCalledWith('lu1', 'thr-1', 2);
    expect((await a.inject({ method: 'GET', url: '/api/v1/accounts/lu1/threads/thr-1?limit=101' })).statusCode).toBe(400);
    expect((await a.inject({ method: 'GET', url: '/api/v1/accounts/lu1/threads/none' })).statusCode).toBe(404);
    await a.close();
  });
});

describe('provider lookups (Gmail, Graph)', () => {
  function fakeFetch(routes: [RegExp, unknown][]) {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const plain = decodeURIComponent(String(url).replace(/\+/g, ' '));
      urls.push(plain);
      const hit = routes.find(([re]) => re.test(plain));
      return new Response(JSON.stringify(hit ? hit[1] : {}), { status: hit ? 200 : 404 });
    });
    return urls;
  }

  it('Gmail findMessageByRfcId searches every folder incl. spam/trash and returns the thread', async () => {
    const urls = fakeFetch([[/rfc822msgid:abc@x\.nl/, { messages: [{ id: 'g-9', threadId: 'gt-9' }] }]]);
    const { googleProvider } = await import('../providers/google.js');
    expect(await googleProvider.findMessageByRfcId('lu1', '<abc@x.nl>')).toEqual({ id: 'g-9', threadId: 'gt-9' });
    expect(urls[0]).toContain('includeSpamTrash=true');
  });

  it('Gmail thread ids come oldest first and capped; meta maps labels to a folder', async () => {
    fakeFetch([
      [/threads\/t1/, { messages: [{ id: 'b', internalDate: '2000' }, { id: 'a', internalDate: '1000' }, { id: 'c', internalDate: '3000' }] }],
      [/messages\/a\?format=minimal/, { threadId: 't1', labelIds: ['SENT'] }],
      [/messages\/b\?format=minimal/, { threadId: 't1', labelIds: ['INBOX', 'UNREAD', 'SENT'] }],
    ]);
    const { googleProvider, gmailFolderOf } = await import('../providers/google.js');
    expect(await googleProvider.listThreadMessageIds('lu1', 't1', 2)).toEqual(['a', 'b']);
    expect(await googleProvider.getMessageMeta('lu1', 'a')).toEqual({ threadId: 't1', folder: 'sent' });
    expect(await googleProvider.getMessageMeta('lu1', 'b')).toEqual({ threadId: 't1', folder: 'inbox' });
    expect(gmailFolderOf(['SPAM', 'INBOX'])).toBe('spam');
    expect(gmailFolderOf(['CATEGORY_UPDATES'])).toBe('archive');
  });

  it('Gmail sent-folder polling follows the SENT label', async () => {
    const urls = fakeFetch([[/history\?/, { history: [{ messagesAdded: [{ message: { id: 's1' } }] }], historyId: '42' }]]);
    const { googleProvider } = await import('../providers/google.js');
    expect(await googleProvider.pollChanges('lu1', '40', 'Sent')).toEqual({ newMessageIds: ['s1'], nextCursor: '42' });
    expect(urls[0]).toContain('labelId=SENT');
  });

  it('Graph lookups: conversation as thread, folders by id, sentitems delta', async () => {
    const urls = fakeFetch([
      [/\/me\/messages\?.*internetMessageId eq '<abc@x\.nl>'/, { value: [{ id: 'ms-1', conversationId: 'conv-1' }] }],
      [/\/me\/messages\?.*conversationId eq 'conv-1'/, { value: [{ id: 'z', receivedDateTime: '2026-11-02T00:00:00Z' }, { id: 'y', receivedDateTime: '2026-11-01T00:00:00Z' }] }],
      [/\/me\/messages\/ms-1\?\$select=conversationId,parentFolderId/, { conversationId: 'conv-1', parentFolderId: 'F-SENT' }],
      [/mailFolders\/inbox\?\$select=id/, { id: 'F-INBOX' }],
      [/mailFolders\/sentitems\?\$select=id/, { id: 'F-SENT' }],
      [/mailFolders\/sentitems\/messages\/delta/, { '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta-sent' }],
    ]);
    const { microsoftProvider } = await import('../providers/microsoft.js');
    expect(await microsoftProvider.findMessageByRfcId('lu1', '<abc@x.nl>')).toEqual({ id: 'ms-1', threadId: 'conv-1' });
    expect(await microsoftProvider.listThreadMessageIds('lu1', 'conv-1', 100)).toEqual(['y', 'z']);
    expect(await microsoftProvider.getMessageMeta('lu1', 'ms-1')).toEqual({ threadId: 'conv-1', folder: 'sent' });
    expect(await microsoftProvider.initCursor('lu1', 'Sent')).toBe('https://graph.microsoft.com/v1.0/delta-sent');
    expect(urls.some((u) => u.includes('mailFolders/sentitems/messages/delta'))).toBe(true);
  });
});
