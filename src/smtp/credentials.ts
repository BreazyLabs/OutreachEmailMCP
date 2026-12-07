import { nanoid } from 'nanoid';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import {
  generateSmtpPassword,
  randomBase62,
  verifySmtpPassword,
} from '../crypto/credentials.js';
import { encryptSecret, decryptSecret } from '../crypto/secrets.js';
import { config } from '../config.js';
import type { Account } from '../db/schema.js';

export function createSmtpCredential(account: Account): { username: string; password: string } {
  const localPart = account.email.split('@')[0]!.replace(/[^a-z0-9.]/gi, '').toLowerCase();
  const username = `${localPart}.${account.provider}.${randomBase62(6).toLowerCase()}`;
  const password = generateSmtpPassword();
  db.insert(schema.smtpCredentials)
    .values({
      id: nanoid(),
      accountId: account.id,
      username,
      passwordEnc: encryptSecret(password),
      createdAt: Date.now(),
    })
    .run();
  return { username, password };
}

// Hostname external clients should use to reach the SMTP/IMAP listeners.
export function smtpAdvertisedHost(): string {
  if (config.MAIL_HOST) return config.MAIL_HOST;
  return config.SMTP_BIND === '0.0.0.0' ? new URL(config.BASE_URL).hostname : config.SMTP_BIND;
}

/**
 * The ports clients are told to use, with implicit TLS preferred: sequencers
 * overwhelmingly assume SSL-on-connect. An explicit SMTP_/IMAP_ADVERTISED_PORT
 * wins (TLS terminated by a proxy in front), then the app's own TLS ports,
 * then the STARTTLS ports.
 */
export function advertisedPorts(): { smtp: number; imap: number; implicitTls: boolean } {
  const smtp = config.SMTP_ADVERTISED_PORT ?? (config.SMTPS_PORT > 0 ? config.SMTPS_PORT : config.SMTP_PORT);
  const imap = config.IMAP_ADVERTISED_PORT ?? (config.IMAPS_PORT > 0 ? config.IMAPS_PORT : config.IMAP_PORT);
  const implicitTls = smtp !== config.SMTP_PORT && imap !== config.IMAP_PORT;
  return { smtp, imap, implicitTls };
}

// Shared by the SMTP and IMAP listeners: one proxy credential works for both.
// Returns the owning account on success, marks the credential used.
/**
 * Why a login was refused. `inactive` means the password is right but the
 * mailbox cannot send or read right now (its provider grant is gone, or it
 * was disabled): the client must hear "no" at login, because a sequencer
 * that is let in treats every accepted message as sent.
 */
export type CredentialCheck =
  | { ok: true; account: Account }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'inactive'; account: Account; message: string };

export function checkProxyCredential(username: string, password: string): CredentialCheck {
  const credential = db
    .select()
    .from(schema.smtpCredentials)
    .where(eq(schema.smtpCredentials.username, username.toLowerCase()))
    .get();
  if (!credential || credential.revokedAt) return { ok: false, reason: 'invalid' };
  let stored: string;
  try {
    stored = decryptSecret(credential.passwordEnc);
  } catch {
    return { ok: false, reason: 'invalid' }; // undecryptable row (e.g. MASTER_KEY changed)
  }
  if (!verifySmtpPassword(password, stored)) return { ok: false, reason: 'invalid' };
  const account = db
    .select()
    .from(schema.accounts)
    .where(eq(schema.accounts.id, credential.accountId))
    .get();
  if (!account) return { ok: false, reason: 'invalid' };
  if (account.status !== 'active') {
    return { ok: false, reason: 'inactive', account, message: inactiveMessage(account) };
  }
  db.update(schema.smtpCredentials)
    .set({ lastUsedAt: Date.now() })
    .where(eq(schema.smtpCredentials.id, credential.id))
    .run();
  return { ok: true, account };
}

/** What a refused client is told: short, and says which side has to act. */
export function inactiveMessage(account: Pick<Account, 'status' | 'email'>): string {
  return account.status === 'disabled'
    ? `Mailbox ${account.email} is disabled on the gateway`
    : `Mailbox ${account.email} lost its connection to the email provider and must be reconnected on the gateway`;
}

/** The account behind a working, active credential, or null. */
export function verifyProxyCredential(username: string, password: string): Account | null {
  const check = checkProxyCredential(username, password);
  return check.ok ? check.account : null;
}
