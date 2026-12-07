import { SMTPServer, type SMTPServerSession } from 'smtp-server';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { smtpAdvertisedHost, checkProxyCredential, inactiveMessage } from './credentials.js';
import { providerFor } from '../providers/index.js';
import { OrgSuspendedError } from '../tenancy/orgs.js';
import { enqueueSend, findRecentJobByMessageId } from '../queue/sendQueue.js';
import { awaitDelivery, type DeliveryOutcome } from '../queue/ack.js';
import { logActivity } from '../observability/activity.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { loadTlsMaterial } from './certs.js';
import { extractHeader } from '../utils/mime-headers.js';

interface SessionUser {
  accountId: string;
  email: string;
  provider: string;
}

function smtpError(message: string, code: number): Error & { responseCode: number } {
  const err = new Error(message) as Error & { responseCode: number };
  err.responseCode = code;
  return err;
}

// Started twice: STARTTLS on SMTP_PORT (587-style) and implicit TLS on
// SMTPS_PORT (465-style). Sequencers split roughly evenly between the two
// conventions, and guessing wrong shows up as an opaque TLS handshake error.
export function startSmtpServer(): SMTPServer[] {
  const servers = [buildSmtpServer(false)];
  if (config.SMTPS_PORT > 0) servers.push(buildSmtpServer(true));
  return servers;
}

function buildSmtpServer(implicitTls: boolean): SMTPServer {
  const tls = loadTlsMaterial();
  const port = implicitTls ? config.SMTPS_PORT : config.SMTP_PORT;
  const server = new SMTPServer({
    name: smtpAdvertisedHost(),
    banner: 'OutreachEmailMCP',
    secure: implicitTls,
    key: tls.key,
    cert: tls.cert,
    size: config.SMTP_MAX_SIZE,
    authMethods: ['PLAIN', 'LOGIN'],
    allowInsecureAuth: config.SMTP_ALLOW_INSECURE_AUTH,
    // On shutdown, wait this long for in-flight sessions before cutting them.
    closeTimeout: 8_000,

    onAuth(auth, _session, callback) {
      const check = auth.password
        ? checkProxyCredential(auth.username ?? '', auth.password)
        : ({ ok: false, reason: 'invalid' } as const);
      if (!check.ok) {
        const inactive = check.reason === 'inactive';
        logActivity({
          category: 'smtp',
          action: 'auth',
          status: 'failed',
          accountId: inactive ? check.account.id : undefined,
          detail: `username=${(auth.username ?? '').slice(0, 60)}`,
          error: inactive ? `Refused: ${check.message}` : 'Invalid credentials',
        });
        // A mailbox that cannot send must not be let in: a sequencer treats
        // every message it hands over as sent. 535 makes it flag the
        // mailbox as broken instead.
        return callback(smtpError(inactive ? check.message : 'Invalid username or password', 535));
      }
      const account = check.account;
      logActivity({
        category: 'smtp',
        action: 'auth',
        status: 'ok',
        accountId: account.id,
        detail: `username=${auth.username}`,
      });
      const user: SessionUser = {
        accountId: account.id,
        email: account.email,
        provider: account.provider,
      };
      callback(null, { user });
    },

    onMailFrom(address, session, callback) {
      const user = session.user as unknown as SessionUser | undefined;
      if (!user) return callback(smtpError('Authentication required', 530));
      if (address.address.toLowerCase() !== user.email) {
        return callback(
          smtpError(`MAIL FROM must be the connected account address (${user.email})`, 553),
        );
      }
      // The mailbox may have lost its grant since this session logged in.
      const account = db.select().from(schema.accounts).where(eq(schema.accounts.id, user.accountId)).get();
      if (!account || account.status !== 'active') {
        return callback(smtpError(account ? inactiveMessage(account) : 'Mailbox no longer exists', 451));
      }
      callback();
    },

    onData(stream, session: SMTPServerSession, callback) {
      const user = session.user as unknown as SessionUser | undefined;
      if (!user) return callback(smtpError('Authentication required', 530));
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        if (stream.sizeExceeded) {
          return callback(smtpError(`Message exceeds size limit of ${config.SMTP_MAX_SIZE} bytes`, 552));
        }
        const raw = Buffer.concat(chunks);
        // Fail fast instead of queueing something the provider will reject
        const providerLimit = providerFor(user.provider).maxRawSize;
        if (raw.length > providerLimit) {
          return callback(
            smtpError(
              `Message exceeds the ${user.provider} delivery limit of ${providerLimit} bytes`,
              552,
            ),
          );
        }
        const to = session.envelope.rcptTo.map((r) => r.address);
        const subject = extractHeader(raw, 'Subject');
        const messageId = extractHeader(raw, 'Message-ID');
        try {
          // A client that retries after a timeout resubmits the same
          // Message-ID: answer with the first attempt's outcome instead of
          // sending twice. A failed or cancelled first attempt is sent anew.
          const prior = messageId ? findRecentJobByMessageId(user.accountId, messageId, 24 * 3600_000) : null;
          const reuse = prior && prior.source === 'smtp' && ['queued', 'sending', 'sent'].includes(prior.status) ? prior : null;
          const job =
            reuse ??
            enqueueSend({
              accountId: user.accountId,
              source: 'smtp',
              raw,
              envelope: {
                from: session.envelope.mailFrom ? session.envelope.mailFrom.address : user.email,
                to,
              },
              subject,
            });
          logger.info({ jobId: job.id, account: user.email, bytes: raw.length, deduped: !!reuse }, 'smtp message queued');
          logActivity({
            category: 'smtp',
            action: 'submit',
            status: 'ok',
            accountId: user.accountId,
            detail: `job=${job.id}${reuse ? ' (resubmission)' : ''} to=${to.join(',')} subject=${subject ?? ''}`.slice(0, 400),
          });
          awaitDelivery(job.id, {
            timeoutMs: config.SMTP_ACK_TIMEOUT_MS,
            hardTimeoutMs: config.SMTP_ACK_HARD_TIMEOUT_MS,
          })
            .then((outcome) => {
              logAck(user, outcome, to);
              const reply = ackReply(outcome);
              if (reply.ok) callback(null, reply.message);
              else callback(smtpError(reply.message, reply.code));
            })
            .catch((err) => {
              logger.error({ jobId: job.id, err: String(err) }, 'waiting for smtp delivery failed');
              callback(smtpError('Delivery status unknown; not confirmed as sent, retry later', 451));
            });
          return;
        } catch (err) {
          logActivity({
            category: 'smtp',
            action: 'submit',
            status: 'failed',
            accountId: user.accountId,
            detail: `to=${session.envelope.rcptTo.map((r) => r.address).join(',')}`,
            error: String(err),
          });
          if (err instanceof OrgSuspendedError) {
            return callback(smtpError(err.message, 452));
          }
          logger.error({ err: String(err) }, 'failed to queue smtp message');
          callback(smtpError('Failed to queue message', 451));
        }
      });
    },
  });

  server.on('error', (err) => logger.warn({ err: String(err) }, 'smtp server error'));
  server.listen(port, config.SMTP_BIND, () => {
    logger.info(
      { port, bind: config.SMTP_BIND, tls: implicitTls ? 'implicit' : 'starttls' },
      'smtp server listening',
    );
  });
  return server;
}

/**
 * The SMTP reply for a delivery outcome. Only `sent` is positive. Our own
 * failures (mailbox disconnected, not sent in time) are 4xx so the sequencer
 * retries and does not mark the recipient as bounced; a provider's permanent
 * refusal is 554.
 */
export function ackReply(outcome: DeliveryOutcome): { ok: true; message: string } | { ok: false; code: number; message: string } {
  switch (outcome.kind) {
    case 'sent':
      return { ok: true, message: `Sent as ${outcome.jobId}` };
    case 'failed':
      return { ok: false, code: 554, message: `Not sent: ${oneLine(outcome.error)}` };
    case 'not-sent':
      return { ok: false, code: 451, message: `Not sent: ${oneLine(outcome.error)}` };
    case 'unknown':
      return { ok: false, code: 451, message: 'Delivery still in progress; not confirmed as sent. Resubmit the same message to get its result' };
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').slice(0, 300);
}

function logAck(user: SessionUser, outcome: DeliveryOutcome, to: string[]): void {
  if (outcome.kind === 'sent') return; // the worker already logged delivery/sent
  logActivity({
    category: 'smtp',
    action: 'not-acknowledged',
    status: 'failed',
    accountId: user.accountId,
    detail: `job=${outcome.jobId} to=${to.join(',')}`.slice(0, 400),
    error: outcome.kind === 'unknown' ? 'in flight past the hard timeout' : outcome.error,
  });
}
