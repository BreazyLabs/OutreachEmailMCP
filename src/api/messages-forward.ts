import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { simpleParser } from 'mailparser';
import { providerFor } from '../providers/index.js';
import { buildForward } from '../mime/forward.js';
import { loadAccount, requireScope } from './plugin.js';
import { addressList, fromHeaderOf, messageIdField, submitMail, toArray } from './messages-send.js';

const forwardSchema = z.object({
  to: addressList,
  cc: addressList.optional(),
  bcc: addressList.optional(),
  /** Preface above the forwarded block; both optional (a bare forward is fine). */
  text: z.string().optional(),
  html: z.string().optional(),
  subject: z.string().optional(),
  /** Caller-stamped Message-ID: correlation and idempotent resubmission. */
  messageId: messageIdField.optional(),
  includeAttachments: z.boolean().default(true),
});

/**
 * Forward a message this mailbox holds. `:messageId` is the provider message
 * id; pass `?rfcMessageId=<…>` instead to name it by its RFC822 Message-ID
 * (the path segment is then ignored, conventionally `-`). Same queue, size
 * limit, Message-ID dedup and 202 as a send.
 */
export function registerForwardRoutes(app: FastifyInstance) {
  app.post<{ Params: { accountId: string; messageId: string }; Querystring: { rfcMessageId?: string } }>(
    '/accounts/:accountId/messages/:messageId/forward',
    async (req, reply) => {
      if (!requireScope(req, reply, 'send')) return;
      const account = loadAccount(req.params.accountId, req, 'use');
      if (!account) return reply.code(404).send({ error: 'Unknown account' });
      if (account.status === 'disabled') {
        return reply.code(409).send({ error: 'Account is disabled' });
      }
      const body = forwardSchema.parse(req.body);
      const provider = providerFor(account.provider);

      let providerId = req.params.messageId;
      const rfcId = req.query.rfcMessageId?.trim();
      if (rfcId) {
        const ref = await provider.findMessageByRfcId(account.id, rfcId);
        if (!ref) return reply.code(404).send({ error: 'No message with that Message-ID' });
        providerId = ref.id;
      }
      const original = await simpleParser(await provider.getMessageRaw(account.id, providerId));

      const mail = buildForward(
        original,
        {
          to: toArray(body.to),
          cc: toArray(body.cc),
          bcc: toArray(body.bcc),
          text: body.text,
          html: body.html,
          subject: body.subject,
          messageId: body.messageId,
          includeAttachments: body.includeAttachments,
        },
        fromHeaderOf(account),
      );
      return submitMail(reply, account, mail, {
        recipients: [...toArray(body.to), ...toArray(body.cc), ...toArray(body.bcc)],
        subject: String(mail.subject ?? ''),
        callerMessageId: !!body.messageId,
        action: 'forward',
      });
    },
  );
}
