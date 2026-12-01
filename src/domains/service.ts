/**
 * From a brand word to connected mailboxes: suggest and buy domains at the
 * registrar, place the mailbox order at the provisioner, mirror the order's
 * progress, and show which delivered mailboxes are already connected here.
 */

import { and, eq, inArray } from 'drizzle-orm';
import { DISABLED_BY_API } from '../accounts/status.js';
import { nanoid } from 'nanoid';
import { db, schema } from '../db/index.js';
import { encryptSecret, decryptSecret } from '../crypto/secrets.js';
import { logActivity } from '../observability/activity.js';
import { logger } from '../logger.js';
import { createConnectHubLink } from '../auth/connect-links.js';
import { domainHealthFor, dnsVerdict, issuesOf } from '../warmup/dns-health.js';
import { parseTags } from '../accounts/tags.js';
import { NamecheapClient, type Availability, type TldPrice } from './namecheap.js';
import { PremiumInboxesClient, PremiumInboxesPortal, PI_SEQUENCER_OTHER, PI_TICKET_DISCONNECTED, type PiOrder, type PiPurchase, type PiDeliveredEmail, type PiSubscription } from './premiuminboxes.js';
import { getIntegration, setIntegration, markIntegration, orgsWithIntegration } from './integrations.js';
import { suggestDomains, splitDomain, type Suggestion } from './names.js';
import { localParts } from './patterns.js';
import { config } from '../config.js';
import fs from 'node:fs';
import path from 'node:path';
import type { Domain, ProviderOrder } from '../db/schema.js';

// Test seams: the workers and routes go through these so a test can swap the
// network clients for fakes.
export const clients = {
  namecheap: (orgId: string): NamecheapClient => {
    const cfg = getIntegration(orgId, 'namecheap');
    if (!cfg) throw new Error('Namecheap is not connected for this workspace');
    return new NamecheapClient(cfg);
  },
  premiuminboxes: (orgId: string): PremiumInboxesClient => {
    const cfg = getIntegration(orgId, 'premiuminboxes');
    if (!cfg) throw new Error('Premium Inboxes is not connected for this workspace');
    return new PremiumInboxesClient(cfg.apiToken);
  },
  /** Null when no portal login is saved, so no tickets are opened. */
  premiuminboxesPortal: (orgId: string): PremiumInboxesPortal | null => {
    const cfg = getIntegration(orgId, 'premiuminboxes');
    if (!cfg?.portalEmail || !cfg.portalPassword) return null;
    return new PremiumInboxesPortal(cfg.portalEmail, cfg.portalPassword);
  },
};

export interface Candidate extends Suggestion {
  available: boolean | null;
  premium: boolean;
  price: number | null;
  currency: string | null;
  /** Already in this workspace. */
  owned: boolean;
}

/** Suggest names for a brand and check them at the registrar. */
export async function findDomains(orgId: string, brand: string, tlds: string[], max = 40): Promise<Candidate[]> {
  const owned = new Set(listDomains(orgId).map((d) => d.domain));
  const suggestions = suggestDomains(brand, { tlds, max, exclude: owned });
  if (suggestions.length === 0) return [];
  const nc = clients.namecheap(orgId);
  let checks: Availability[] = [];
  let prices: TldPrice[] = [];
  try {
    [checks, prices] = await Promise.all([nc.check(suggestions.map((s) => s.domain)), nc.pricing([...new Set(suggestions.map((s) => s.tld))])]);
    markIntegration(orgId, 'namecheap', { ok: true });
  } catch (err) {
    markIntegration(orgId, 'namecheap', { ok: false, error: String(err) });
    throw err;
  }
  const byDomain = new Map(checks.map((c) => [c.domain, c]));
  const priceByTld = new Map(prices.map((p) => [p.tld, p]));
  return suggestions.map((s) => {
    const c = byDomain.get(s.domain);
    const p = priceByTld.get(s.tld);
    return {
      ...s,
      available: c ? c.available : null,
      premium: c?.premium ?? false,
      price: c?.premium ? c.premiumPrice : p?.price ?? null,
      currency: p?.currency ?? null,
      owned: owned.has(s.domain),
    };
  });
}

/** Check a hand-typed list instead of suggestions. */
export async function checkDomains(orgId: string, domainList: string[]): Promise<Candidate[]> {
  const nc = clients.namecheap(orgId);
  const owned = new Set(listDomains(orgId).map((d) => d.domain));
  const tlds = [...new Set(domainList.map((d) => splitDomain(d).tld))];
  const [checks, prices] = await Promise.all([nc.check(domainList), nc.pricing(tlds)]);
  const priceByTld = new Map(prices.map((p) => [p.tld, p]));
  return checks.map((c) => {
    const { sld, tld } = splitDomain(c.domain);
    const p = priceByTld.get(tld);
    return { domain: c.domain, sld, tld, shape: 'suffix' as const, available: c.available, premium: c.premium, price: c.premium ? c.premiumPrice : p?.price ?? null, currency: p?.currency ?? null, owned: owned.has(c.domain) };
  });
}

export interface PurchaseResult {
  domain: string;
  ok: boolean;
  chargedAmount?: number;
  error?: string;
}

/** Register each domain and record it; one failure does not stop the rest. */
export async function buyDomains(orgId: string, domainList: string[], tags: string[] = []): Promise<PurchaseResult[]> {
  const nc = clients.namecheap(orgId);
  const results: PurchaseResult[] = [];
  for (const domain of domainList) {
    try {
      const r = await nc.register(domain);
      if (!r.registered) throw new Error('Namecheap did not confirm the registration');
      upsertDomain(orgId, domain, {
        registrar: 'namecheap',
        status: 'purchased',
        purchasedAt: Date.now(),
        expiresAt: Date.now() + 365 * 24 * 3600_000,
        registrarJson: JSON.stringify({ domainId: r.domainId, orderId: r.orderId, transactionId: r.transactionId, chargedAmount: r.chargedAmount, whoisGuard: r.whoisGuard }),
        tagsJson: tags.length ? JSON.stringify(tags) : null,
      });
      results.push({ domain, ok: true, chargedAmount: r.chargedAmount });
      logActivity({ category: 'domains', action: 'buy', status: 'ok', orgId, detail: `${domain} for ${r.chargedAmount}` });
    } catch (err) {
      results.push({ domain, ok: false, error: String(err).slice(0, 300) });
      logActivity({ category: 'domains', action: 'buy', status: 'failed', orgId, detail: domain, error: String(err).slice(0, 300) });
    }
  }
  markIntegration(orgId, 'namecheap', results.some((r) => r.ok) || results.length === 0 ? { ok: true } : { ok: false, error: results[0]?.error ?? 'purchase failed' });
  if (results.some((r) => r.ok)) {
    try {
      await importRegistrarDomains(orgId);
    } catch (err) {
      logger.debug({ orgId, err: String(err) }, 'registrar refresh after purchase failed');
    }
  }
  return results;
}

/** Registrar-side facts kept on a domain row (registrar_json). */
export interface RegistrarInfo {
  domainId?: string;
  orderId?: string;
  transactionId?: string;
  chargedAmount?: number;
  whoisGuard?: boolean;
  /** Namecheap's auto-renew flag as of the last list; the API cannot change it. */
  autoRenew?: boolean;
  checkedAt?: number;
}

export function registrarInfo(d: Pick<Domain, 'registrarJson'>): RegistrarInfo {
  try {
    return d.registrarJson ? (JSON.parse(d.registrarJson) as RegistrarInfo) : {};
  } catch {
    return {};
  }
}

/** Bring the registrar's domain list in, without touching what is already tracked;
 *  refresh expiry and the auto-renew flag on the ones we know. */
export async function importRegistrarDomains(orgId: string): Promise<{ imported: number; total: number; autoRenewOn: string[] }> {
  const nc = clients.namecheap(orgId);
  const remote = await nc.list();
  markIntegration(orgId, 'namecheap', { ok: true });
  const known = new Map(listDomains(orgId).map((d) => [d.domain, d]));
  let imported = 0;
  const autoRenewOn: string[] = [];
  const now = Date.now();
  for (const d of remote) {
    const existing = known.get(d.domain);
    if (existing) {
      const info = { ...registrarInfo(existing), autoRenew: d.autoRenew, checkedAt: now };
      db.update(schema.domains).set({ expiresAt: d.expiresAt, registrar: 'namecheap', registrarJson: JSON.stringify(info), updatedAt: now }).where(eq(schema.domains.id, existing.id)).run();
      if (d.autoRenew && info.orderId) autoRenewOn.push(d.domain);
      continue;
    }
    upsertDomain(orgId, d.domain, { registrar: 'namecheap', status: 'purchased', expiresAt: d.expiresAt, registrarJson: JSON.stringify({ autoRenew: d.autoRenew, checkedAt: now }) });
    imported++;
  }
  return { imported, total: remote.length, autoRenewOn };
}

/** Domains that carry connected mailboxes but were never recorded here. */
export function adoptConnectedDomains(orgId: string): number {
  const known = new Set(listDomains(orgId).map((d) => d.domain));
  const emails = db.select({ email: schema.accounts.email }).from(schema.accounts).where(eq(schema.accounts.orgId, orgId)).all();
  let added = 0;
  for (const domain of new Set(emails.map((e) => e.email.split('@')[1] ?? '').filter(Boolean))) {
    if (known.has(domain)) continue;
    upsertDomain(orgId, domain, { registrar: 'other', status: 'connected' });
    added++;
  }
  return added;
}

function upsertDomain(
  orgId: string,
  domain: string,
  patch: Partial<Pick<Domain, 'registrar' | 'status' | 'purchasedAt' | 'expiresAt' | 'registrarJson' | 'orderId' | 'tagsJson'>>,
): void {
  const now = Date.now();
  const existing = db.select().from(schema.domains).where(and(eq(schema.domains.orgId, orgId), eq(schema.domains.domain, domain))).get();
  if (existing) {
    db.update(schema.domains).set({ ...patch, updatedAt: now }).where(eq(schema.domains.id, existing.id)).run();
  } else {
    db.insert(schema.domains).values({ id: nanoid(), orgId, domain, createdAt: now, updatedAt: now, ...patch }).run();
  }
}

export function listDomains(orgId: string): Domain[] {
  return db.select().from(schema.domains).where(eq(schema.domains.orgId, orgId)).all();
}

// ---------------------------------------------------------------------------
// Orders at Premium Inboxes
// ---------------------------------------------------------------------------

export interface OrderInput {
  domains: string[];
  /** The website the new domains redirect to; the provisioner requires it. */
  forwardedDomain: string;
  emailProvider: 'google' | 'microsoft';
  inboxesPerDomain: number;
  prefixVariants: string[];
  /** One persona per domain; a domain without one uses the first. */
  personas: { domain: string; firstName: string; lastName: string }[];
  password?: string;
  insured?: boolean;
  additionalInfo?: string;
  tags?: string[];
  profilePictureLink?: string;
}

export interface OrderResult {
  emails: PiDeliveredEmail[];
  issues: { reason: string }[];
  status: string;
  inboxes: { total: number; perDomain: number };
  updatedAt: string;
  workspaceName?: string;
  workspaceId?: string;
  /** The subscription billing this order, when the provisioner listed it. */
  subscription?: OrderSubscription;
}

export interface OrderSubscription {
  id: string;
  /** The provisioner's status, e.g. Active, Cancelled, Future. */
  status: string;
  /** Per 4 weeks, in cents. */
  priceCents: number;
  nextBillingDate: string | null;
  cancelledAt: string | null;
}

/** Build the purchase body the way the provisioner wants it. Exported for tests. */
export function buildPurchase(orgId: string, input: OrderInput, hosting: PiPurchase['hosting'], defaults: { profilePictureLink?: string; masterInboxEmail?: string }): PiPurchase {
  const first = input.personas[0];
  if (!first) throw new Error('At least one persona is required');
  const hubLink = createConnectHubLink(orgId);
  const note = [
    `Sequencer: OutreachEmailMCP mail gateway (not a regular sequencer). Please do NOT add the mailboxes to Instantly/Smartlead. Connect each mailbox to the gateway through this link, signed in as the mailbox, no other login needed: ${hubLink}`,
    !hosting.username && !hosting.password ? `DNS: please use the ${hosting.platform} access you already have on file for this account.` : '',
    input.additionalInfo?.trim() ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const partsFor = (p: { firstName: string; lastName: string }) => {
    const parts = localParts(input.prefixVariants, p.firstName, p.lastName);
    return parts.length ? parts : [p.firstName.toLowerCase()];
  };
  return {
    emailProvider: input.emailProvider === 'google' ? 'Google' : 'Microsoft',
    hosting,
    // "Other": the link in additionalInfo is the whole hookup; the two strings
    // are required by their validator and read by a person.
    sequencer: { platform: PI_SEQUENCER_OTHER, username: hubLink, password: 'not needed: open the link signed in as the mailbox', enableWarmup: false },
    domains: input.domains.join('\n'),
    forwardedDomain: input.forwardedDomain,
    numberOfInboxes: input.domains.length * input.inboxesPerDomain,
    inboxesPerDomain: input.inboxesPerDomain,
    prefixVariants: partsFor(first),
    emailFirstName: first.firstName,
    emailLastName: first.lastName,
    ...(input.password ? { password: input.password } : {}),
    ...((input.profilePictureLink ?? defaults.profilePictureLink) ? { profilePictureLink: input.profilePictureLink ?? defaults.profilePictureLink } : {}),
    ...(defaults.masterInboxEmail ? { masterInboxEmail: defaults.masterInboxEmail } : {}),
    additionalInfo: note,
    manualPersonas: input.domains.map((domain) => {
      const p = input.personas.find((x) => x.domain === domain) ?? first;
      return { firstName: p.firstName, lastName: p.lastName, domains: [domain], prefixVariants: partsFor(p) };
    }),
    insured: !!input.insured,
    flowStartedAt: Date.now(),
  };
}

export async function placeOrder(orgId: string, input: OrderInput): Promise<ProviderOrder> {
  const cfg = getIntegration(orgId, 'premiuminboxes');
  if (!cfg) throw new Error('Premium Inboxes is not connected for this workspace');
  if (input.domains.length === 0) throw new Error('Pick at least one domain');
  const body = buildPurchase(orgId, input, cfg.hosting, cfg.defaults);
  const pi = clients.premiuminboxes(orgId);
  const now = Date.now();
  const id = nanoid();
  const redacted = { ...body, hosting: { platform: body.hosting.platform }, password: body.password ? '(set)' : undefined };
  let externalId: string;
  try {
    externalId = await pi.purchase(body, cfg.workspaceId);
    markIntegration(orgId, 'premiuminboxes', { ok: true });
  } catch (err) {
    markIntegration(orgId, 'premiuminboxes', { ok: false, error: String(err) });
    logActivity({ category: 'domains', action: 'order', status: 'failed', orgId, detail: input.domains.join(', '), error: String(err).slice(0, 300) });
    throw err;
  }
  db.insert(schema.providerOrders)
    .values({
      id,
      orgId,
      provider: 'premiuminboxes',
      externalId,
      status: 'submitted',
      emailProvider: input.emailProvider,
      domainsJson: JSON.stringify(input.domains),
      requestJson: JSON.stringify(redacted),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  for (const domain of input.domains) {
    upsertDomain(orgId, domain, { status: 'ordered', orderId: id, tagsJson: input.tags?.length ? JSON.stringify(input.tags) : undefined });
  }
  logActivity({ category: 'domains', action: 'order', status: 'ok', orgId, detail: `${externalId}: ${input.domains.length} domain(s), ${body.numberOfInboxes} inboxes` });
  return db.select().from(schema.providerOrders).where(eq(schema.providerOrders.id, id)).get()!;
}

// ---------------------------------------------------------------------------
// One click: buy the domains that are not ours yet, then order mailboxes on all of them
// ---------------------------------------------------------------------------

export interface BatchEstimate {
  domains: { domain: string; owned: boolean; price: number | null; currency: string | null }[];
  domainTotal: number;
  currency: string;
  inboxes: number;
  pricePerInboxCents: number;
  inboxTotalCents: number;
  /** Namecheap account funds, when the registrar was asked. */
  balance: { available: number; currency: string } | null;
}

/** Prices for a batch: per-TLD registration for the domains still to buy, the learned inbox price for all mailboxes. */
export async function estimateBatch(orgId: string, domainList: string[], inboxesPerDomain: number): Promise<BatchEstimate> {
  const owned = new Set(listDomains(orgId).map((d) => d.domain));
  const toBuy = domainList.filter((d) => !owned.has(d));
  let prices = new Map<string, TldPrice>();
  let balance: BatchEstimate['balance'] = null;
  if (toBuy.length) {
    const nc = clients.namecheap(orgId);
    const [priceList, funds] = await Promise.all([nc.pricing([...new Set(toBuy.map((d) => splitDomain(d).tld))]), nc.balances().catch(() => null)]);
    prices = new Map(priceList.map((p) => [p.tld, p]));
    balance = funds ? { available: funds.available, currency: funds.currency } : null;
  }
  const pi = getIntegration(orgId, 'premiuminboxes');
  const pricePerInboxCents = pi?.pricePerInboxCents ?? 350;
  const domains = domainList.map((domain) => {
    const p = owned.has(domain) ? null : prices.get(splitDomain(domain).tld) ?? null;
    return { domain, owned: owned.has(domain), price: p?.price ?? null, currency: p?.currency ?? null };
  });
  const inboxes = domainList.length * inboxesPerDomain;
  return {
    domains,
    domainTotal: domains.reduce((n, d) => n + (d.price ?? 0), 0),
    currency: [...prices.values()][0]?.currency ?? 'USD',
    inboxes,
    pricePerInboxCents,
    inboxTotalCents: inboxes * pricePerInboxCents,
    balance,
  };
}

export interface BatchResult {
  bought: PurchaseResult[];
  order: ProviderOrder | null;
  orderError: string | null;
}

/** Buy what is new (skipping failures), then place one order for every domain that is ours. */
export async function runBatch(orgId: string, input: OrderInput): Promise<BatchResult> {
  const owned = new Set(listDomains(orgId).map((d) => d.domain));
  const toBuy = input.domains.filter((d) => !owned.has(d));
  // Namecheap bills API purchases from the prepaid balance only: check it
  // first so a short balance fails the batch cleanly instead of halfway.
  if (toBuy.length) {
    const est = await estimateBatch(orgId, input.domains, input.inboxesPerDomain);
    if (est.balance && est.balance.available < est.domainTotal) {
      return {
        bought: [],
        order: null,
        orderError: `Namecheap balance is ${est.balance.available.toFixed(2)} ${est.balance.currency}, the ${toBuy.length} registration${toBuy.length === 1 ? '' : 's'} need ${est.domainTotal.toFixed(2)}. Namecheap only bills API purchases from the account balance, never a card: add funds in Namecheap under Profile → Billing, then try again.`,
      };
    }
  }
  const bought = toBuy.length ? await buyDomains(orgId, toBuy, input.tags ?? []) : [];
  const failed = new Set(bought.filter((r) => !r.ok).map((r) => r.domain));
  const orderDomains = input.domains.filter((d) => !failed.has(d));
  if (orderDomains.length === 0) return { bought, order: null, orderError: 'No domain to order on: every purchase failed.' };
  try {
    const order = await placeOrder(orgId, { ...input, domains: orderDomains, personas: input.personas.filter((p) => orderDomains.includes(p.domain)) });
    return { bought, order, orderError: null };
  } catch (err) {
    return { bought, order: null, orderError: String(err).slice(0, 300) };
  }
}

/** The per-inbox price the provisioner charges, from the subscriptions it already bills us for. */
export async function learnInboxPrice(orgId: string): Promise<number | null> {
  const pi = clients.premiuminboxes(orgId);
  const subs = await pi.subscriptions();
  const prices = subs.flatMap((s) => s.items ?? []).filter((i) => i.type === 'plan' && i.unitPrice > 0).map((i) => i.unitPrice);
  if (prices.length === 0) return null;
  const counts = new Map<number, number>();
  for (const p of prices) counts.set(p, (counts.get(p) ?? 0) + 1);
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  const cfg = getIntegration(orgId, 'premiuminboxes');
  if (cfg && cfg.pricePerInboxCents !== best) setIntegration(orgId, 'premiuminboxes', { ...cfg, pricePerInboxCents: best });
  return best;
}

/** Store an uploaded profile picture where the provisioner can fetch it; returns its public URL. */
export function storeProfilePicture(orgId: string, dataUrl: string): string {
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!m) throw new Error('The picture must be a PNG, JPEG or WebP image');
  const buf = Buffer.from(m[2]!, 'base64');
  if (buf.length > 4 * 1024 * 1024) throw new Error('The picture is larger than 4 MB');
  const dir = path.join(config.dataDir, 'public');
  fs.mkdirSync(dir, { recursive: true });
  const name = `${orgId.slice(0, 6)}-${nanoid(10)}.${m[1] === 'jpg' ? 'jpeg' : m[1]}`;
  fs.writeFileSync(path.join(dir, name), buf);
  return `${config.BASE_URL.replace(/\/$/, '')}/public/${name}`;
}

export function listOrders(orgId: string): ProviderOrder[] {
  return db.select().from(schema.providerOrders).where(eq(schema.providerOrders.orgId, orgId)).all().sort((a, b) => b.createdAt - a.createdAt);
}

export function orderResult(order: ProviderOrder | undefined): OrderResult | null {
  if (!order?.resultEnc) return null;
  try {
    return JSON.parse(decryptSecret(order.resultEnc)) as OrderResult;
  } catch {
    return null;
  }
}

/** Mirror every order the provisioner knows about into our table, and move
 *  domains along as mailboxes get delivered and connected. */
export async function syncOrders(orgId: string): Promise<{ orders: number; delivered: number }> {
  const pi = clients.premiuminboxes(orgId);
  let remote: PiOrder[];
  try {
    remote = await pi.orders();
    markIntegration(orgId, 'premiuminboxes', { ok: true });
  } catch (err) {
    markIntegration(orgId, 'premiuminboxes', { ok: false, error: String(err) });
    throw err;
  }
  try {
    await learnInboxPrice(orgId);
  } catch (err) {
    logger.debug({ orgId, err: String(err) }, 'inbox price not learned');
  }
  // Each order is billed by its own subscription, which names the order.
  const subByOrder = new Map<string, OrderSubscription>();
  try {
    for (const sub of await pi.subscriptions()) {
      for (const o of sub.orders ?? []) {
        const id = typeof o === 'string' ? o : o?._id;
        if (id) subByOrder.set(id, toOrderSubscription(sub));
      }
    }
  } catch (err) {
    logger.debug({ orgId, err: String(err) }, 'subscriptions not read');
  }
  const local = listOrders(orgId);
  const byExternal = new Map(local.map((o) => [o.externalId, o]));
  const now = Date.now();
  let delivered = 0;
  /** Per domain, every order that covers it, newest first after the sort below. */
  const byDomain = new Map<string, { orderId: string; createdAt: number; active: boolean; emails: PiDeliveredEmail[] }[]>();
  for (const r of remote) {
    const emails = (r.emails ?? []).filter((e) => e && e.email);
    const existing = byExternal.get(r._id);
    const subscription = subByOrder.get(r._id) ?? orderResult(existing)?.subscription;
    const result: OrderResult = {
      emails,
      issues: r.issues ?? [],
      status: r.status,
      inboxes: r.inboxes ?? { total: 0, perDomain: 0 },
      updatedAt: r.updatedAt,
      workspaceName: r.workspaceName,
      workspaceId: r.workspaceId,
      ...(subscription ? { subscription } : {}),
    };
    const patch = {
      status: r.status ?? 'unknown',
      resultEnc: encryptSecret(JSON.stringify(result)),
      lastCheckedAt: now,
      lastError: null,
      updatedAt: now,
      ...(emails.length ? { deliveredAt: existing?.deliveredAt ?? now } : {}),
    };
    let orderId: string;
    let createdAt: number;
    if (existing) {
      orderId = existing.id;
      createdAt = existing.createdAt;
      db.update(schema.providerOrders).set(patch).where(eq(schema.providerOrders.id, existing.id)).run();
    } else {
      orderId = nanoid();
      createdAt = Date.parse(r.createdAt) || now;
      db.insert(schema.providerOrders)
        .values({
          id: orderId,
          orgId,
          provider: 'premiuminboxes',
          externalId: r._id,
          emailProvider: String(r.emailProvider).toLowerCase() === 'microsoft' ? 'microsoft' : 'google',
          domainsJson: JSON.stringify(r.domains ?? []),
          requestJson: JSON.stringify({ importedFromProvider: true }),
          createdAt,
          ...patch,
        })
        .run();
    }
    if (emails.length) delivered++;
    const active = !isCancelled(r.status, subscription?.status);
    for (const domain of r.domains ?? []) {
      const d = domain.toLowerCase();
      const mine = emails.filter((e) => e.email.toLowerCase().endsWith('@' + d) && !/cancel/i.test(e.status ?? ''));
      byDomain.set(d, [...(byDomain.get(d) ?? []), { orderId, createdAt, active, emails: mine }]);
    }
  }
  // Domains: ordered → provisioned when mailboxes exist → connected when every
  // one is in the proxy, across all live orders on the domain; a domain whose
  // orders are all cancelled is idle again, free for a new order.
  const allEmails = [...byDomain.values()].flatMap((os) => os.flatMap((o) => o.emails.map((e) => e.email.toLowerCase())));
  const connectedEmails = new Set(
    allEmails.length
      ? db.select({ email: schema.accounts.email }).from(schema.accounts).where(and(eq(schema.accounts.orgId, orgId), inArray(schema.accounts.email, allEmails))).all().map((a) => a.email.toLowerCase())
      : [],
  );
  for (const [domain, orders] of byDomain) {
    orders.sort((x, y) => y.createdAt - x.createdAt);
    const live = orders.filter((o) => o.active);
    const mine = live.flatMap((o) => o.emails);
    const status: Domain['status'] =
      live.length === 0 ? 'purchased' : live.some((o) => o.emails.length === 0) ? 'ordered' : mine.every((e) => connectedEmails.has(e.email.toLowerCase())) ? 'connected' : 'provisioned';
    const orderId = (live[0] ?? orders[0])!.orderId;
    const row = db.select().from(schema.domains).where(and(eq(schema.domains.orgId, orgId), eq(schema.domains.domain, domain))).get();
    if (row) {
      // Never regress a connected domain because the provider list lags.
      if (row.status === 'connected' && (status === 'provisioned' || (status === 'ordered' && row.orderId === orderId))) continue;
      db.update(schema.domains).set({ status, orderId, updatedAt: now }).where(eq(schema.domains.id, row.id)).run();
    } else {
      upsertDomain(orgId, domain, { registrar: 'other', status, orderId });
    }
  }
  return { orders: remote.length, delivered };
}

function isCancelled(orderStatus: string | undefined, subscriptionStatus: string | undefined): boolean {
  return /cancel/i.test(orderStatus ?? '') || /cancel/i.test(subscriptionStatus ?? '');
}

function toOrderSubscription(sub: PiSubscription): OrderSubscription {
  const date = (v: unknown): string | null => {
    if (!v) return null;
    const t = typeof v === 'string' || typeof v === 'number' ? new Date(v) : null;
    return t && !Number.isNaN(t.getTime()) ? t.toISOString() : null;
  };
  return { id: sub._id, status: sub.status, priceCents: sub.price, nextBillingDate: date(sub.nextBillingDate), cancelledAt: date(sub.cancelled?.date) };
}

/** The subscription billing an order, read fresh from the provisioner. */
async function subscriptionOf(orgId: string, order: ProviderOrder): Promise<OrderSubscription> {
  const known = orderResult(order)?.subscription;
  if (known) return known;
  const subs = await clients.premiuminboxes(orgId).subscriptions();
  const sub = subs.find((s) => (s.orders ?? []).some((o) => (typeof o === 'string' ? o : o?._id) === order.externalId));
  if (!sub) throw new Error('Premium Inboxes has no subscription for this order');
  return toOrderSubscription(sub);
}

function orderOf(orgId: string, orderId: string): ProviderOrder {
  const order = db.select().from(schema.providerOrders).where(and(eq(schema.providerOrders.id, orderId), eq(schema.providerOrders.orgId, orgId))).get();
  if (!order) throw new Error('Unknown order');
  return order;
}

/** Cancel the subscription behind an order at the provisioner. Without
 *  removeImmediately the mailboxes keep working until the paid period ends. */
export async function cancelOrder(orgId: string, orderId: string, opts: { reason?: string; removeImmediately?: boolean } = {}): Promise<ProviderOrder> {
  const order = orderOf(orgId, orderId);
  const sub = await subscriptionOf(orgId, order);
  const reason = opts.reason?.trim() || 'Cancelled from the OutreachEmailMCP domains page';
  try {
    await clients.premiuminboxes(orgId).cancelSubscription(sub.id, { reason, removeImmediately: !!opts.removeImmediately });
  } catch (err) {
    logActivity({ category: 'domains', action: 'cancel', status: 'failed', orgId, detail: order.externalId ?? order.id, error: String(err).slice(0, 300) });
    throw err;
  }
  logActivity({ category: 'domains', action: 'cancel', status: 'ok', orgId, detail: `${order.externalId}: subscription ${sub.id}${opts.removeImmediately ? ', mailboxes removed now' : ''}` });
  await syncOrders(orgId).catch((err) => logger.warn({ orgId, err: String(err) }, 'order sync after cancel failed'));
  return orderOf(orgId, orderId);
}

export async function reactivateOrder(orgId: string, orderId: string): Promise<ProviderOrder> {
  const order = orderOf(orgId, orderId);
  const sub = await subscriptionOf(orgId, order);
  try {
    await clients.premiuminboxes(orgId).reactivateSubscription(sub.id);
  } catch (err) {
    logActivity({ category: 'domains', action: 'reactivate', status: 'failed', orgId, detail: order.externalId ?? order.id, error: String(err).slice(0, 300) });
    throw err;
  }
  logActivity({ category: 'domains', action: 'reactivate', status: 'ok', orgId, detail: `${order.externalId}: subscription ${sub.id}` });
  await syncOrders(orgId).catch((err) => logger.warn({ orgId, err: String(err) }, 'order sync after reactivate failed'));
  return orderOf(orgId, orderId);
}

export interface OrderTicket {
  ticketId: string | null;
  /** The mailboxes the ticket named that are still broken here. */
  emails: string[];
  openedAt: number;
}

export function orderTicket(order: Pick<ProviderOrder, 'ticketJson'>): OrderTicket | null {
  if (!order.ticketJson) return null;
  try {
    return JSON.parse(order.ticketJson) as OrderTicket;
  } catch {
    return null;
  }
}

function brokenReason(a: { status: string; lastError: string | null }): string {
  const why = a.status === 'auth_error' ? 'sign-in stopped working' : 'no mailbox behind the account (unlicensed or mail not enabled)';
  return a.lastError && a.status === 'auth_error' ? `${why}: ${a.lastError.slice(0, 160)}` : why;
}

/** After a ticket, later breakages on the same order wait this long before
 *  another one goes out, so a slow cascade is two tickets, not twenty. */
export const TICKET_COOLDOWN_MS = 24 * 3600_000;
/** From this many not-yet-reported breakages in one pass the tickets are held:
 *  mailboxes do not break in bulk, gateways and OAuth apps do. */
export const MASS_FAILURE_MIN = 10;
/** ...or from this share of the order mailboxes connected here (at least 4 of them). */
export const MASS_FAILURE_SHARE = 0.5;
/** A hold that outlives this goes out after all: by then it is the vendor's problem too. */
export const MASS_FAILURE_HOLD_MS = 12 * 3600_000;

// Failure messages that point at this gateway rather than at the mailbox: an
// expired client secret, no token on file, the token endpoint down. The vendor
// can do nothing about them, so they never reach a ticket.
const OUR_SIDE_SIGNALS = ['invalid_client', 'unauthorized_client', 'AADSTS7000', 'Token endpoint unreachable', 'no stored tokens', 'No refresh token stored'];

export function isVendorSideBreakage(a: { status: string; lastError: string | null }): boolean {
  if (a.status !== 'auth_error' && a.status !== 'disabled') return false;
  // Paused on purpose through the API: nothing broke on the vendor's side.
  if (a.status === 'disabled') return a.lastError !== DISABLED_BY_API;
  if (!a.lastError) return true;
  const err = a.lastError;
  return !OUR_SIDE_SIGNALS.some((s) => err.includes(s));
}

// Per workspace: when a mass failure first put its tickets on hold.
const massFailureHeldSince = new Map<string, number>();

/** Mailboxes an order delivered that went to auth_error or disabled here are
 *  reported to Premium Inboxes: one ticket per order naming the ones not yet
 *  reported. A new ticket only goes out when a mailbox breaks that the last
 *  one did not name, and not within TICKET_COOLDOWN_MS of that one; a mailbox
 *  that recovers is forgotten, so breaking again reports it again. Breakage
 *  caused on our side is never reported, and when many mailboxes break at
 *  once the tickets are held and the integration flagged instead.
 *  Needs the portal login; returns how many tickets were opened. */
export async function reportBrokenMailboxes(orgId: string, now = Date.now()): Promise<number> {
  const portal = clients.premiuminboxesPortal(orgId);
  if (!portal) return 0;
  const accounts = db
    .select({ email: schema.accounts.email, status: schema.accounts.status, lastError: schema.accounts.lastError })
    .from(schema.accounts)
    .where(eq(schema.accounts.orgId, orgId))
    .all();
  const connected = new Set(accounts.map((a) => a.email.toLowerCase()));
  const broken = new Map(accounts.filter(isVendorSideBreakage).map((a) => [a.email.toLowerCase(), a]));

  // What each live order would report, with its ticket state brought up to date.
  interface Pending { order: ProviderOrder; workspaceId: string | null; prev: OrderTicket | null; brokenHere: string[]; fresh: string[]; still: string[] }
  const pending: Pending[] = [];
  let connectedInOrders = 0;
  for (const order of listOrders(orgId)) {
    const result = orderResult(order);
    const prev = orderTicket(order);
    if (!result || isCancelled(result.status, result.subscription?.status)) continue;
    const delivered = result.emails.filter((e) => !/cancel/i.test(e.status ?? '')).map((e) => e.email.toLowerCase());
    connectedInOrders += delivered.filter((e) => connected.has(e)).length;
    const brokenHere = delivered.filter((e) => broken.has(e));
    const still = (prev?.emails ?? []).filter((e) => brokenHere.includes(e));
    const fresh = brokenHere.filter((e) => !prev?.emails.includes(e));
    if (prev && still.length !== prev.emails.length) {
      db.update(schema.providerOrders).set({ ticketJson: JSON.stringify({ ...prev, emails: still }) }).where(eq(schema.providerOrders.id, order.id)).run();
    }
    if (fresh.length > 0) pending.push({ order, workspaceId: result.workspaceId ?? null, prev, brokenHere, fresh, still });
  }

  const freshTotal = pending.reduce((n, p) => n + p.fresh.length, 0);
  if (freshTotal === 0) {
    massFailureHeldSince.delete(orgId);
    return 0;
  }
  const mass = freshTotal >= MASS_FAILURE_MIN || (connectedInOrders >= 4 && freshTotal >= connectedInOrders * MASS_FAILURE_SHARE);
  if (mass) {
    const since = massFailureHeldSince.get(orgId);
    if (since === undefined || now - since < MASS_FAILURE_HOLD_MS) {
      if (since === undefined) {
        massFailureHeldSince.set(orgId, now);
        const hours = Math.round(MASS_FAILURE_HOLD_MS / 3600_000);
        const detail = `${freshTotal} mailboxes broke at once across ${pending.length} order${pending.length === 1 ? '' : 's'}; that points at this gateway (OAuth app, outage) rather than the mailboxes, so no tickets were opened. They go out after ${hours}h if still broken.`;
        logger.warn({ orgId, freshTotal, orders: pending.map((p) => p.order.externalId) }, 'mass mailbox failure: Premium Inboxes tickets held');
        logActivity({ category: 'domains', action: 'ticket-held', status: 'failed', orgId, detail });
        markIntegration(orgId, 'premiuminboxes', { ok: false, error: `Tickets held: ${detail}` });
      }
      return 0;
    }
  } else {
    massFailureHeldSince.delete(orgId);
  }

  let opened = 0;
  let failure: unknown = null;
  let selfWorkspace: string | null | undefined;
  for (const { order, workspaceId: orderWorkspace, prev, brokenHere, fresh, still } of pending) {
    // Inside the cooldown the fresh ones wait; they stay out of `emails`, so
    // the next pass after it still sees them as news.
    if (prev && now - prev.openedAt < TICKET_COOLDOWN_MS) continue;
    const notes = [
      `These mailboxes from order ${order.externalId} stopped working on our side:`,
      '',
      ...fresh.map((e) => `- ${e}: ${brokenReason(broken.get(e)!)}`),
      ...(still.length > 0 ? ['', `Still not working since our earlier ticket: ${still.join(', ')}`] : []),
      '',
      'Please check them and restore access (or replace them). This ticket was opened automatically by our email gateway.',
    ].join('\n');
    try {
      let workspaceId = orderWorkspace;
      if (!workspaceId) workspaceId = selfWorkspace === undefined ? (selfWorkspace = await portal.selfWorkspaceId()) : selfWorkspace;
      const ticketId = await portal.createTicket({ type: PI_TICKET_DISCONNECTED, order: order.externalId, emailAccounts: fresh, notes }, workspaceId);
      const ticket: OrderTicket = { ticketId, emails: brokenHere, openedAt: now };
      db.update(schema.providerOrders).set({ ticketJson: JSON.stringify(ticket) }).where(eq(schema.providerOrders.id, order.id)).run();
      logActivity({ category: 'domains', action: 'ticket', status: 'ok', orgId, detail: `${order.externalId}: ${fresh.join(', ')}` });
      opened++;
    } catch (err) {
      logActivity({ category: 'domains', action: 'ticket', status: 'failed', orgId, detail: `${order.externalId}: ${fresh.join(', ')}`, error: String(err).slice(0, 300) });
      markIntegration(orgId, 'premiuminboxes', { ok: false, error: `Could not open a ticket: ${String(err).slice(0, 300)}` });
      failure ??= err;
    }
  }
  if (failure) throw failure;
  return opened;
}

const registrarSyncedAt = new Map<string, number>();

/** Workspaces whose orders must be mirrored: those with their own provisioner
 *  credentials plus any that placed an order through the shared ones. */
export function orgsWithOrders(): string[] {
  const own = orgsWithIntegration('premiuminboxes');
  const ordered = db.selectDistinct({ orgId: schema.providerOrders.orgId }).from(schema.providerOrders).all().map((r) => r.orgId);
  return [...new Set([...own, ...ordered])].filter((orgId) => !!getIntegration(orgId, 'premiuminboxes'));
}

export async function syncAllOrders(): Promise<void> {
  for (const orgId of orgsWithOrders()) {
    try {
      await syncOrders(orgId);
    } catch (err) {
      logger.warn({ orgId, err: String(err) }, 'order sync failed');
    }
    try {
      await reportBrokenMailboxes(orgId);
    } catch (err) {
      logger.warn({ orgId, err: String(err) }, 'broken mailbox report failed');
    }
  }
  // Expiry and auto-renew flags from the registrar, once a day per workspace.
  for (const orgId of orgsWithIntegration('namecheap')) {
    if ((registrarSyncedAt.get(orgId) ?? 0) > Date.now() - 24 * 3600_000) continue;
    try {
      await importRegistrarDomains(orgId);
      registrarSyncedAt.set(orgId, Date.now());
    } catch (err) {
      logger.warn({ orgId, err: String(err) }, 'registrar sync failed');
    }
  }
}

// ---------------------------------------------------------------------------
// Read models for the page
// ---------------------------------------------------------------------------

export interface DomainRow extends Domain {
  tags: string[];
  /** Bought or ordered through this platform, as opposed to imported from the registrar or the provisioner. */
  platform: boolean;
  registrarInfo: RegistrarInfo;
  dns: { verdict: 'ok' | 'warn' | 'bad' | 'unchecked'; issues: string[] };
  mailboxes: { connected: number; delivered: number };
  order: { id: string; externalId: string | null; status: string } | null;
}

export interface OrderRow {
  order: ProviderOrder;
  domains: string[];
  result: OrderResult | null;
  delivered: number;
  connected: number;
}

export function domainsOverview(orgId: string): { domains: DomainRow[]; orders: OrderRow[]; hubLink: string } {
  const rows = listDomains(orgId);
  const orders = listOrders(orgId);
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const accounts = db.select({ email: schema.accounts.email }).from(schema.accounts).where(eq(schema.accounts.orgId, orgId)).all();
  const connectedByDomain = new Map<string, number>();
  const connectedEmails = new Set<string>();
  for (const a of accounts) {
    connectedEmails.add(a.email.toLowerCase());
    const d = a.email.split('@')[1] ?? '';
    connectedByDomain.set(d, (connectedByDomain.get(d) ?? 0) + 1);
  }
  const deliveredByDomain = new Map<string, number>();
  const orderRows: OrderRow[] = orders.map((o) => {
    const result = orderResult(o);
    const emails = result?.emails ?? [];
    for (const e of emails) {
      if (/cancel/i.test(e.status ?? '')) continue;
      const d = e.email.split('@')[1]?.toLowerCase() ?? '';
      deliveredByDomain.set(d, (deliveredByDomain.get(d) ?? 0) + 1);
    }
    let domainsList: string[] = [];
    try {
      domainsList = JSON.parse(o.domainsJson) as string[];
    } catch {
      domainsList = [];
    }
    return { order: o, domains: domainsList, result, delivered: emails.length, connected: emails.filter((e) => connectedEmails.has(e.email.toLowerCase())).length };
  });
  const health = domainHealthFor(rows.map((d) => d.domain));
  const importedOrder = (o: ProviderOrder | undefined) => !o || o.requestJson.includes('"importedFromProvider"');
  const domainsList: DomainRow[] = rows
    .map((d) => {
      const h = health.get(d.domain);
      const o = d.orderId ? orderById.get(d.orderId) : undefined;
      return {
        ...d,
        tags: parseTags(d.tagsJson),
        platform: !!registrarInfo(d).orderId || !importedOrder(o),
        registrarInfo: registrarInfo(d),
        dns: { verdict: dnsVerdict(h), issues: issuesOf(h) },
        mailboxes: { connected: connectedByDomain.get(d.domain) ?? 0, delivered: deliveredByDomain.get(d.domain) ?? 0 },
        order: o ? { id: o.id, externalId: o.externalId, status: o.status } : null,
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
  return { domains: domainsList, orders: orderRows, hubLink: createConnectHubLink(orgId) };
}

/** Delivered mailboxes of one order with whether each is connected here. */
export function orderMailboxes(orgId: string, orderId: string): { order: ProviderOrder; result: OrderResult | null; emails: (PiDeliveredEmail & { connected: boolean })[] } | null {
  const order = db.select().from(schema.providerOrders).where(and(eq(schema.providerOrders.id, orderId), eq(schema.providerOrders.orgId, orgId))).get();
  if (!order) return null;
  const result = orderResult(order);
  const emails = result?.emails ?? [];
  const connected = new Set(
    emails.length
      ? db.select({ email: schema.accounts.email }).from(schema.accounts).where(and(eq(schema.accounts.orgId, orgId), inArray(schema.accounts.email, emails.map((e) => e.email.toLowerCase())))).all().map((a) => a.email.toLowerCase())
      : [],
  );
  return { order, result, emails: emails.map((e) => ({ ...e, connected: connected.has(e.email.toLowerCase()) })) };
}

/** A random, readable mailbox password for an order. */
export function generateMailboxPassword(): string {
  const words = ['maple', 'river', 'stone', 'cloud', 'ember', 'harbor', 'meadow', 'falcon', 'cedar', 'summit', 'lantern', 'orchid'];
  const pick = () => words[Math.floor(Math.random() * words.length)]!;
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
  return `${cap(pick())}${cap(pick())}${Math.floor(1000 + Math.random() * 9000)}!`;
}
