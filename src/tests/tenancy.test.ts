import { describe, it, expect, beforeAll } from 'vitest';

process.env.MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.DATA_DIR = './data-test/tenancy';
process.env.BASE_URL = 'http://localhost:3000'; // vite injects BASE_URL='/'
process.env.SAAS_MODE = 'true';

describe('tenancy', () => {
  let orgA: string;

  beforeAll(async () => {
    const { runMigrations } = await import('../db/index.js');
    runMigrations();
    const { createOrgWithOwner } = await import('../tenancy/orgs.js');
    orgA = createOrgWithOwner({ orgName: 'A', email: 'a@a.test', password: 'password-abc' }).orgId;
  });

  it('authenticates users with scrypt passwords', async () => {
    const { hashPassword, verifyPassword } = await import('../crypto/credentials.js');
    const stored = hashPassword('hunter2hunter2');
    expect(verifyPassword('hunter2hunter2', stored)).toBe(true);
    expect(verifyPassword('wrong', stored)).toBe(false);
  });

  it('embeds and verifies org in connect links', async () => {
    const { createConnectLink, verifyConnectToken } = await import('../auth/connect-links.js');
    const url = createConnectLink('google', orgA, 1);
    const token = new URL(url).searchParams.get('token')!;
    expect(verifyConnectToken(token, 'google')).toMatchObject({ ok: true, orgId: orgA });
    // provider-bound
    expect(verifyConnectToken(token, 'microsoft')).toEqual({ ok: false, reason: 'wrong_provider' });
    expect(verifyConnectToken(token.replace(orgA, 'org_other'))).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('keeps the hub link reusable, stable, and revocable', async () => {
    const { createConnectHubLink, revokeConnectLinks, verifyConnectToken } = await import(
      '../auth/connect-links.js'
    );
    const url = createConnectHubLink(orgA);
    // Same URL every time, so the one handed out stays the one shown
    expect(createConnectHubLink(orgA)).toBe(url);
    const token = new URL(url).searchParams.get('token')!;
    // Opening it repeatedly never consumes it, and it works for both providers
    for (let i = 0; i < 3; i++) {
      expect(verifyConnectToken(token, 'google')).toMatchObject({ ok: true, orgId: orgA });
      expect(verifyConnectToken(token, 'microsoft')).toMatchObject({ ok: true, orgId: orgA });
    }
    revokeConnectLinks(orgA);
    expect(verifyConnectToken(token)).toEqual({ ok: false, reason: 'revoked' });
    expect(createConnectHubLink(orgA)).not.toBe(url);
    const fresh = new URL(createConnectHubLink(orgA)).searchParams.get('token')!;
    expect(verifyConnectToken(fresh)).toMatchObject({ ok: true, orgId: orgA });
  });

  it('reuses one connect link across concurrent OAuth flows', async () => {
    const { createOauthState, verifyOauthState } = await import('../auth/connect-links.js');
    // Two mailboxes being added at the same time from the same link: both
    // states must stay valid (no single-slot cookie to overwrite).
    const first = createOauthState('google', orgA, 'link-token');
    const second = createOauthState('google', orgA, 'link-token');
    expect(first).not.toBe(second);
    expect(verifyOauthState('google', first)).toEqual({ orgId: orgA, returnToken: 'link-token' });
    expect(verifyOauthState('google', second)).toEqual({ orgId: orgA, returnToken: 'link-token' });
    expect(verifyOauthState('microsoft', first)).toBeNull(); // provider-bound
    expect(verifyOauthState('google', first.replace(orgA, 'org_other'))).toBeNull();
    expect(verifyOauthState('google', 'garbage')).toBeNull();
    expect(verifyOauthState('google', createOauthState('google', orgA, null))).toEqual({
      orgId: orgA,
      returnToken: null,
    });
  });

  it('retires pre-v2 links when links are revoked', async () => {
    const crypto = await import('node:crypto');
    const { revokeConnectLinks, verifyConnectToken } = await import('../auth/connect-links.js');
    const { createOrgWithOwner } = await import('../tenancy/orgs.js');
    const { config } = await import('../config.js');
    const orgC = createOrgWithOwner({
      orgName: 'C',
      email: 'c@c.test',
      password: 'password-abc',
    }).orgId;
    // A link in the shape minted before link versioning existed
    const expiry = Date.now() + 3600_000;
    const sig = crypto
      .createHmac('sha256', config.masterKey)
      .update(`connect-link:google:${orgC}:${expiry}`)
      .digest('hex');
    const legacy = `${orgC}.${expiry}.${sig}`;
    expect(verifyConnectToken(legacy, 'google')).toMatchObject({ ok: true, orgId: orgC });
    // The connect page has no provider in hand and must still resolve it,
    // otherwise a link already in circulation dead-ends on its result page
    expect(verifyConnectToken(legacy)).toMatchObject({
      ok: true,
      orgId: orgC,
      scope: 'google',
    });
    expect(verifyConnectToken(legacy, 'microsoft')).toEqual({ ok: false, reason: 'malformed' });
    revokeConnectLinks(orgC);
    // Revocation has to be total, or a leaked old link outlives it
    expect(verifyConnectToken(legacy, 'google')).toEqual({ ok: false, reason: 'revoked' });
  });

  it('recognises an identity with no mailbox behind it', async () => {
    const { isMailboxUnavailable } = await import('../providers/errors.js');
    // What Graph actually returns for an unlicensed Microsoft 365 user
    expect(
      isMailboxUnavailable(
        new Error(
          'Graph GET https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta: HTTP 404 {"error":{"code":"MailboxNotEnabledForRESTAPI","message":"The mailbox is either inactive, soft-deleted, or is hosted on-premise."}}',
        ),
      ),
    ).toBe(true);
    expect(isMailboxUnavailable(new Error('HTTP 400 {"error":{"status":"failedPrecondition"}}'))).toBe(
      true,
    );
    // Ordinary failures must not be mistaken for a missing mailbox
    expect(isMailboxUnavailable(new Error('HTTP 429 rate limited'))).toBe(false);
    expect(isMailboxUnavailable(new Error('HTTP 401 invalid token'))).toBe(false);
  });

  it('rejects partial consent grants', async () => {
    const { missingScopes } = await import('../providers/oauth.js');
    const full =
      'openid email https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.modify';
    expect(missingScopes('google', full)).toEqual([]);
    // User unticked "read, compose and send" on the consent screen
    expect(missingScopes('google', 'openid email https://www.googleapis.com/auth/gmail.send')).toEqual(
      ['gmail.modify'],
    );
    expect(missingScopes('microsoft', 'User.Read Mail.Send Mail.ReadWrite')).toEqual([]);
    expect(missingScopes('microsoft', 'User.Read Mail.Send')).toEqual(['Mail.ReadWrite']);
    // No scope info from the provider is not evidence of a partial grant
    expect(missingScopes('google', '')).toEqual([]);
  });

  it('has no workspace limits on mailboxes or sends; only suspension blocks', async () => {
    const { assertOrgActive, OrgSuspendedError } = await import('../tenancy/orgs.js');
    const { enqueueSend } = await import('../queue/sendQueue.js');
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const { nanoid } = await import('nanoid');
    const now = Date.now();

    // Far beyond any former free-plan cap (2 mailboxes, 100 sends/24h).
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      expect(() => assertOrgActive(orgA)).not.toThrow();
      const id = nanoid();
      ids.push(id);
      db.insert(schema.accounts)
        .values({ id, orgId: orgA, provider: 'google', email: `${id}@test.com`, status: 'active', createdAt: now, updatedAt: now })
        .run();
    }
    for (let i = 0; i < 150; i++) {
      db.insert(schema.sendJobs)
        .values({ id: nanoid(), accountId: ids[0]!, source: 'api', status: 'sent', rawPath: null, envelopeJson: '{}', nextAttemptAt: now, createdAt: now })
        .run();
    }
    const job = enqueueSend({ accountId: ids[0]!, source: 'api', raw: Buffer.from('Subject: s\r\n\r\nb'), envelope: { from: 'a@test.com', to: ['x@to.test'] }, subject: 's' });
    expect(job.status).toBe('queued');

    // A suspended workspace can neither add nor send.
    db.update(schema.orgs).set({ status: 'suspended' }).where(eq(schema.orgs.id, orgA)).run();
    expect(() => assertOrgActive(orgA)).toThrow(OrgSuspendedError);
    expect(() =>
      enqueueSend({ accountId: ids[0]!, source: 'api', raw: Buffer.from('Subject: s\r\n\r\nb'), envelope: { from: 'a@test.com', to: ['x@to.test'] }, subject: 's' }),
    ).toThrow(OrgSuspendedError);
    db.update(schema.orgs).set({ status: 'active' }).where(eq(schema.orgs.id, orgA)).run();
    expect(() => assertOrgActive('org_nope')).toThrow(OrgSuspendedError);
  });

  it('reports unhealthy mailboxes in the daily check', async () => {
    const { runHealthCheck, renderHealthReportText } = await import(
      '../observability/healthcheck.js'
    );
    const { getOrg } = await import('../tenancy/orgs.js');
    const { db, schema } = await import('../db/index.js');
    const { nanoid } = await import('nanoid');
    const now = Date.now();
    db.insert(schema.accounts)
      .values({
        id: nanoid(),
        orgId: orgA,
        provider: 'microsoft',
        email: 'broken@test.com',
        status: 'auth_error',
        lastError: 'refresh token revoked',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const report = await runHealthCheck(getOrg(orgA)!, false);
    const critical = report.findings.filter((f) => f.severity === 'critical');
    expect(critical.some((f) => f.title.includes('broken@test.com'))).toBe(true);
    // The reason has to survive into the email, not just the log
    const text = renderHealthReportText(report);
    expect(text).toContain('CRITICAL');
    expect(text).toContain('refresh token revoked');
  });
});

describe('stripe webhook signature', () => {
  it('accepts a valid signature and rejects tampering', async () => {
    const { verifyStripeSignature } = await import('../billing/stripe.js');
    const crypto = await import('node:crypto');
    const secret = 'whsec_test';
    const payload = Buffer.from('{"type":"checkout.session.completed"}');
    const t = Math.floor(Date.now() / 1000);
    const v1 = crypto
      .createHmac('sha256', secret)
      .update(`${t}.${payload.toString()}`)
      .digest('hex');
    expect(verifyStripeSignature(payload, `t=${t},v1=${v1}`, secret)).toBe(true);
    expect(verifyStripeSignature(Buffer.from('{}'), `t=${t},v1=${v1}`, secret)).toBe(false);
    const stale = t - 3600;
    const staleSig = crypto
      .createHmac('sha256', secret)
      .update(`${stale}.${payload.toString()}`)
      .digest('hex');
    expect(verifyStripeSignature(payload, `t=${stale},v1=${staleSig}`, secret)).toBe(false);
  });
});
