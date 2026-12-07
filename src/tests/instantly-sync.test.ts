import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import path from 'node:path';

process.env.MASTER_KEY = Buffer.alloc(32, 43).toString('base64');
process.env.DATA_DIR = './data-test/instantly-sync';
process.env.BASE_URL = 'http://localhost:3000';
process.env.SAAS_MODE = 'false';
process.env.MAIL_HOST = 'smtp.gw.test';
process.env.SMTP_ADVERTISED_PORT = '465';
process.env.IMAP_ADVERTISED_PORT = '993';

import type { InstantlyAccountView, NewInstantlyAccount } from '../instantly/client.js';

/** An in-memory Instantly workspace that records every call. */
class FakeInstantly {
  accounts = new Map<string, InstantlyAccountView>();
  calls: string[] = [];
  created: NewInstantlyAccount[] = [];
  add(email: string, v: Partial<InstantlyAccountView> = {}) {
    this.accounts.set(email, { email, provider_code: 1, status: 1, warmup_status: 0, daily_limit: 30, sending_gap: 10, ...v });
  }
  private get(email: string) {
    const a = this.accounts.get(email);
    if (!a) throw new Error(`404 ${email}`);
    return a;
  }
  async ping() {}
  async listAccounts() {
    this.calls.push('list');
    return [...this.accounts.values()].map((a) => ({ ...a }));
  }
  async getAccount(email: string) {
    return { ...this.get(email) };
  }
  async pause(email: string) {
    this.calls.push(`pause ${email}`);
    this.get(email).status = 2;
    return { ...this.get(email) };
  }
  async resume(email: string) {
    this.calls.push(`resume ${email}`);
    this.get(email).status = 1;
    return { ...this.get(email) };
  }
  stickyError = false;
  async markFixed(email: string) {
    this.calls.push(`fix ${email}`);
    if (!this.stickyError) this.get(email).status = 1;
    return { ...this.get(email) };
  }
  async patch(email: string, f: { daily_limit?: number; sending_gap?: number }) {
    this.calls.push(`patch ${email} ${JSON.stringify(f)}`);
    Object.assign(this.get(email), f);
    return { ...this.get(email) };
  }
  async create(a: NewInstantlyAccount) {
    this.calls.push(`create ${a.email}`);
    this.created.push(a);
    this.add(a.email, { daily_limit: a.daily_limit ?? 50 });
    return { ...this.get(a.email) };
  }
  async setWarmup(emails: string[], on: boolean) {
    this.calls.push(`warmup ${on ? 'on' : 'off'} ${emails.join(',')}`);
    for (const e of emails) this.get(e).warmup_status = on ? 1 : 0;
  }
}

let orgId: string;
let fake: FakeInstantly;
const T0 = Date.UTC(2026, 11, 7, 12);

async function seed(id: string, email: string, status: 'active' | 'auth_error' | 'disabled' = 'active', provider: 'google' | 'microsoft' = 'microsoft') {
  const { db, schema } = await import('../db/index.js');
  db.insert(schema.accounts).values({ id, orgId, provider, email, status, createdAt: T0, updatedAt: T0 }).run();
}
async function setStatus(id: string, status: 'active' | 'auth_error') {
  const { db, schema } = await import('../db/index.js');
  const { eq } = await import('drizzle-orm');
  db.update(schema.accounts).set({ status, updatedAt: Date.now() }).where(eq(schema.accounts.id, id)).run();
}
async function row(email: string) {
  const { db, schema } = await import('../db/index.js');
  const { and, eq } = await import('drizzle-orm');
  return db.select().from(schema.instantlyAccounts).where(and(eq(schema.instantlyAccounts.orgId, orgId), eq(schema.instantlyAccounts.email, email))).get()!;
}

beforeAll(async () => {
  const { runMigrations } = await import('../db/index.js');
  runMigrations();
  const { createOrgWithOwner } = await import('../tenancy/orgs.js');
  orgId = createOrgWithOwner({ orgName: 'Inst', email: 'o@inst.test', password: 'pw-pw-pw-pw-1' }).orgId;
  const { setInstantlyClientFactory, saveInstantlySettings } = await import('../instantly/sync.js');
  setInstantlyClientFactory(() => fake as never);
  fake = new FakeInstantly();
  await saveInstantlySettings(orgId, { apiKey: 'test-key-123456' });
});
beforeEach(() => {
  fake.calls = [];
});

describe('gateway broken -> paused in Instantly; recovered -> resumed', () => {
  it('pauses a mailbox the gateway cannot send for, and resumes it once the gateway can', async () => {
    const { syncInstantly } = await import('../instantly/sync.js');
    await seed('p1', 'p1@inst.test', 'auth_error');
    fake.add('p1@inst.test');
    await syncInstantly(orgId, T0);
    expect(fake.calls).toContain('pause p1@inst.test');
    expect((await row('p1@inst.test')).pausedByUs).toBe(1);
    expect((await row('p1@inst.test')).pauseReason).toMatch(/reconnected/);

    fake.calls = [];
    await syncInstantly(orgId, T0 + 60_000);
    expect(fake.calls.filter((c) => c.startsWith('pause'))).toEqual([]); // already paused

    await setStatus('p1', 'active');
    await syncInstantly(orgId, T0 + 120_000);
    expect(fake.calls).toContain('resume p1@inst.test');
    expect((await row('p1@inst.test')).pausedByUs).toBe(0);
  });

  it('never resumes a mailbox a person paused in Instantly', async () => {
    const { syncInstantly } = await import('../instantly/sync.js');
    await seed('p2', 'p2@inst.test');
    fake.add('p2@inst.test', { status: 2 });
    await syncInstantly(orgId, T0);
    expect(fake.calls.some((c) => c.includes('p2@'))).toBe(false);
  });

  it('three failed sends in a row count as the gateway side failing', async () => {
    const { syncInstantly, gatewayHealth } = await import('../instantly/sync.js');
    const { db, schema } = await import('../db/index.js');
    await seed('p3', 'p3@inst.test');
    fake.add('p3@inst.test');
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      db.insert(schema.sendJobs).values({ id: `p3-${i}`, accountId: 'p3', source: 'smtp', status: 'failed', envelopeJson: '{}', nextAttemptAt: now, createdAt: now - i * 1000, lastError: 'ErrorSendAsDenied' }).run();
    }
    const acct = db.select().from(schema.accounts).all().find((a) => a.id === 'p3')!;
    expect(gatewayHealth(acct, now)).toMatchObject({ ok: false });
    await syncInstantly(orgId, now);
    expect(fake.calls).toContain('pause p3@inst.test');
  });
});

describe('Instantly broken, gateway fine -> reconnect with backoff', () => {
  it('marks fixed now, not again within 15 min, again after, then asks a person', async () => {
    const { syncInstantly, FIX_BACKOFF_MS } = await import('../instantly/sync.js');
    await seed('f1', 'f1@inst.test');
    fake.add('f1@inst.test', { status: -1, status_message: { e_message: 'Invalid login' } });
    fake.stickyError = true;
    try {
      await syncInstantly(orgId, T0);
      expect(fake.calls).toContain('fix f1@inst.test');
      fake.calls = [];
      await syncInstantly(orgId, T0 + 60_000);
      expect(fake.calls).not.toContain('fix f1@inst.test');
      let t = T0;
      for (let i = 1; i < FIX_BACKOFF_MS.length; i++) {
        t += FIX_BACKOFF_MS[i]!;
        fake.calls = [];
        await syncInstantly(orgId, t);
        expect(fake.calls).toContain('fix f1@inst.test');
      }
      fake.calls = [];
      await syncInstantly(orgId, t + 24 * 3600_000);
      expect(fake.calls).not.toContain('fix f1@inst.test');
      expect((await row('f1@inst.test')).needsAttention).toMatch(/after 4 automatic reconnects/);
      expect((await row('f1@inst.test')).statusMessage).toBe('Invalid login');
    } finally {
      fake.stickyError = false;
    }
  });
});

describe('warmup and sending volume follow the gateway', () => {
  it('turns Instantly warmup on when the gateway warms the mailbox, leaves never-enrolled ones alone', async () => {
    const { syncInstantly } = await import('../instantly/sync.js');
    const { db, schema } = await import('../db/index.js');
    await seed('w1', 'w1@inst.test');
    await seed('w2', 'w2@inst.test');
    fake.add('w1@inst.test', { warmup_status: 0 });
    fake.add('w2@inst.test', { warmup_status: 1 });
    db.insert(schema.warmupAccounts).values({ accountId: 'w1', enabled: 1, state: 'ramping', createdAt: T0, updatedAt: T0 }).run();
    await syncInstantly(orgId, T0);
    expect(fake.calls).toContain('warmup on w1@inst.test');
    expect(fake.calls.some((c) => c.includes('w2@'))).toBe(false);
  });

  it('sets the daily limit from the gateway and puts it back when someone changes it in Instantly', async () => {
    const { syncInstantly, setLimits } = await import('../instantly/sync.js');
    await seed('l1', 'l1@inst.test');
    fake.add('l1@inst.test', { daily_limit: 30 });
    await syncInstantly(orgId, T0);
    const res = await setLimits(orgId, ['l1@inst.test'], { dailyLimit: 15, sendingGap: 20 });
    expect(res).toEqual([{ email: 'l1@inst.test', ok: true }]);
    expect(fake.accounts.get('l1@inst.test')).toMatchObject({ daily_limit: 15, sending_gap: 20 });
    fake.accounts.get('l1@inst.test')!.daily_limit = 50; // changed by hand in Instantly
    fake.calls = [];
    await syncInstantly(orgId, T0 + 60_000);
    expect(fake.calls).toContain('patch l1@inst.test {"daily_limit":15}');
    // null = stop managing: Instantly's value is left alone from then on
    await setLimits(orgId, ['l1@inst.test'], { dailyLimit: null });
    fake.accounts.get('l1@inst.test')!.daily_limit = 40;
    fake.calls = [];
    await syncInstantly(orgId, T0 + 120_000);
    expect(fake.calls.some((c) => c.startsWith('patch l1@'))).toBe(false);
  });

  it('leaves alone a mailbox Instantly reaches with its own Google/Microsoft login', async () => {
    const { syncInstantly } = await import('../instantly/sync.js');
    await seed('d1', 'd1@inst.test', 'auth_error');
    fake.add('d1@inst.test', { provider_code: 3 });
    await syncInstantly(orgId, T0);
    expect(fake.calls.some((c) => c.includes('d1@'))).toBe(false);
  });
});

describe('adding gateway mailboxes to Instantly', () => {
  it('creates them with the gateway host, implicit-TLS ports and the mailbox login', async () => {
    const { addToInstantly, missingFromInstantly, syncInstantly } = await import('../instantly/sync.js');
    await seed('n1', 'n1@inst.test');
    await syncInstantly(orgId, T0);
    expect(missingFromInstantly(orgId).map((a) => a.id)).toContain('n1');
    const r = await addToInstantly(orgId, ['n1'], { dailyLimit: 12 });
    expect(r).toEqual([{ email: 'n1@inst.test', ok: true }]);
    const c = fake.created.find((x) => x.email === 'n1@inst.test')!;
    expect(c).toMatchObject({ provider_code: 1, smtp_host: 'smtp.gw.test', smtp_port: 465, imap_host: 'smtp.gw.test', imap_port: 993, daily_limit: 12 });
    expect(c.smtp_username).toBe(c.imap_username);
    const { checkProxyCredential } = await import('../smtp/credentials.js');
    expect(checkProxyCredential(c.smtp_username, c.smtp_password)).toMatchObject({ ok: true });
    await syncInstantly(orgId, T0 + 1000);
    expect(missingFromInstantly(orgId).map((a) => a.id)).not.toContain('n1');
  });
});

describe('banned warmup in Instantly', () => {
  it('switches it back on while the gateway can send, at most once a day', async () => {
    const { syncInstantly, WARMUP_RETRY_MS } = await import('../instantly/sync.js');
    const { db, schema } = await import('../db/index.js');
    await seed('b1', 'b1@inst.test');
    await seed('b2', 'b2@inst.test', 'auth_error');
    fake.add('b1@inst.test', { warmup_status: -1 });
    fake.add('b2@inst.test', { warmup_status: -1 });
    for (const id of ['b1', 'b2']) db.insert(schema.warmupAccounts).values({ accountId: id, enabled: 1, state: 'ramping', createdAt: T0, updatedAt: T0 }).run();
    fake.accounts.get('b1@inst.test')!.warmup_status = -1;
    const sticky = fake.setWarmup.bind(fake);
    fake.setWarmup = async (emails: string[], on: boolean) => { fake.calls.push(`warmup ${on ? 'on' : 'off'} ${emails.join(',')}`); }; // Instantly keeps it banned
    try {
      await syncInstantly(orgId, T0);
      expect(fake.calls).toContain('warmup on b1@inst.test');
      expect(fake.calls.some((c) => c.includes('b2@') && c.startsWith('warmup'))).toBe(false); // dead mailbox: paused instead
      fake.calls = [];
      await syncInstantly(orgId, T0 + 3600_000);
      expect(fake.calls.some((c) => c.startsWith('warmup'))).toBe(false);
      await syncInstantly(orgId, T0 + WARMUP_RETRY_MS);
      expect(fake.calls).toContain('warmup on b1@inst.test');
    } finally {
      fake.setWarmup = sticky;
    }
  });
});

describe('Instantly actions on a selection', () => {
  it('reconnect clears the error, resumes a gateway pause, restarts warmup; skips mailboxes dead on the gateway', async () => {
    const { syncInstantly, instantlyAction } = await import('../instantly/sync.js');
    await seed('r1', 'r1@inst.test');
    await seed('r2', 'r2@inst.test', 'auth_error');
    await seed('r3', 'r3@inst.test');
    fake.add('r1@inst.test', { status: -1, warmup_status: -1 });
    fake.add('r2@inst.test');
    fake.add('r3@inst.test');
    fake.stickyError = true;
    await syncInstantly(orgId, Date.now()); // auto attempt 1 fails to stick; r2 gets paused
    fake.stickyError = false;
    fake.calls = [];
    const res = await instantlyAction(orgId, ['r1', 'r2', 'r3'], 'reconnect');
    expect(fake.calls).toEqual(expect.arrayContaining(['fix r1@inst.test', 'warmup on r1@inst.test']));
    expect(fake.calls.some((c) => c.includes('r2@'))).toBe(false);
    expect(res.find((r) => r.email === 'r1@inst.test')).toMatchObject({ ok: true });
    expect(res.find((r) => r.email === 'r2@inst.test')).toMatchObject({ ok: false, error: expect.stringMatching(/^the gateway cannot send/) });
    expect(res.find((r) => r.email === 'r3@inst.test')).toMatchObject({ ok: true, did: 'nothing to fix' });
    expect((await row('r1@inst.test')).fixAttempts).toBe(0);
    const { summarizeActions } = await import('../ui/instantly-routes.js');
    expect(summarizeActions(res, 'reconnect').text).toMatch(/1 skipped because the mailbox itself is disconnected here \(r2@inst.test\)/);
  });

  it('a pause by hand is not lifted by the sync; resume by hand is', async () => {
    const { syncInstantly, instantlyAction } = await import('../instantly/sync.js');
    await seed('h1', 'h1@inst.test');
    fake.add('h1@inst.test');
    await syncInstantly(orgId, Date.now());
    await instantlyAction(orgId, ['h1'], 'pause');
    expect(fake.accounts.get('h1@inst.test')!.status).toBe(2);
    fake.calls = [];
    await syncInstantly(orgId, Date.now());
    expect(fake.calls).not.toContain('resume h1@inst.test');
    const res = await instantlyAction(orgId, ['h1'], 'resume');
    expect(res).toEqual([{ email: 'h1@inst.test', ok: true, did: 'resumed' }]);
    expect(fake.accounts.get('h1@inst.test')!.status).toBe(1);
  });

  it('add skips mailboxes already in Instantly; limits apply to the selection', async () => {
    const { syncInstantly, instantlyAction } = await import('../instantly/sync.js');
    await seed('a1', 'a1@inst.test');
    await seed('a2', 'a2@inst.test');
    fake.add('a2@inst.test');
    await syncInstantly(orgId, Date.now());
    const added = await instantlyAction(orgId, ['a1', 'a2'], 'add');
    expect(added).toEqual(expect.arrayContaining([{ email: 'a1@inst.test', ok: true, did: 'added' }, { email: 'a2@inst.test', ok: true, did: 'already in Instantly' }]));
    expect(fake.calls.filter((c) => c.startsWith('create'))).toEqual(['create a1@inst.test']);
    const lim = await instantlyAction(orgId, ['a1', 'a2'], 'limits', { dailyLimit: 7 });
    expect(lim.every((r) => r.ok)).toBe(true);
    expect(fake.accounts.get('a1@inst.test')!.daily_limit).toBe(7);
  });
});

describe('the Mailboxes page shows Instantly', () => {
  it('renders the column, the menu and the dialog, never the key', async () => {
    const ejs = (await import('ejs')).default;
    const { db, schema } = await import('../db/index.js');
    const { eq } = await import('drizzle-orm');
    const { mailboxesPageLocals } = await import('../ui/warmup-routes.js');
    const org = db.select().from(schema.orgs).where(eq(schema.orgs.id, orgId)).get()!;
    const user = db.select().from(schema.users).all()[0]!;
    const req = { cookies: {}, query: {}, headers: {}, ip: '127.0.0.1' } as never;
    const html = await ejs.renderFile(path.resolve('src/ui/views/mailboxes.ejs'), {
      ...mailboxesPageLocals(req, { user, org, isSuperuser: false }),
      connectLinks: { hub: null, google: null, microsoft: null },
    });
    expect(html).toContain('id="dlg-instantly"');
    expect(html).toContain('Reconnect in Instantly');
    expect(html).toContain('paused by gateway');
    expect(html).toContain('own login');
    expect(html).toMatch(/data-ig="error"/);
    expect(html).not.toContain('test-key-123456');
  });
});
