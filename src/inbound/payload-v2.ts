/**
 * Build the `message` block of v2 webhook payloads from a parsed message.
 *
 * Pure apart from the inputs: the poller hands in the parsed mail, the
 * provider's thread / folder, and how it classified the message. Bodies are
 * capped so a delivery row (and the receiver's request) stays bounded; a cut
 * body sets `truncated` and the receiver fetches the message by id.
 */

import type { ParsedMail } from 'mailparser';
import { addressList, firstAddress } from '../utils/addresses.js';
import { detailHeaders, inlineRef, referencesOf } from '../api/message-detail.js';
import type { MessageV2 } from './webhooks.js';

export const V2_TEXT_MAX_BYTES = 256 * 1024;
export const V2_HTML_MAX_BYTES = 512 * 1024;

/** Cut a string to at most `max` UTF-8 bytes without splitting a character. */
export function capUtf8(value: string, max: number): { value: string; cut: boolean } {
  if (Buffer.byteLength(value, 'utf8') <= max) return { value, cut: false };
  let out = Buffer.from(value, 'utf8').subarray(0, max).toString('utf8');
  // a split multi-byte sequence decodes to U+FFFD at the end
  out = out.replace(/�+$/, '');
  return { value: out, cut: true };
}

export interface MessageV2Input {
  providerId: string;
  parsed: ParsedMail;
  direction: 'in' | 'out';
  threadId: string | null;
  folder: string | null;
  classified: MessageV2['classified'];
  receivedAt?: Date;
}

export function messageV2(input: MessageV2Input): MessageV2 {
  const { parsed } = input;
  const text = parsed.text != null ? capUtf8(parsed.text, V2_TEXT_MAX_BYTES) : null;
  const html = parsed.html ? capUtf8(parsed.html, V2_HTML_MAX_BYTES) : null;
  return {
    id: input.providerId,
    threadId: input.threadId,
    folder: input.folder,
    direction: input.direction,
    messageId: parsed.messageId ?? null,
    inReplyTo: parsed.inReplyTo ?? null,
    references: referencesOf(parsed),
    from: firstAddress(parsed.from),
    to: addressList(parsed.to),
    cc: addressList(parsed.cc),
    replyTo: addressList(parsed.replyTo),
    subject: parsed.subject ?? null,
    date: parsed.date?.toISOString() ?? null,
    receivedAt: (input.receivedAt ?? new Date()).toISOString(),
    text: text?.value ?? null,
    html: html?.value ?? null,
    truncated: !!(text?.cut || html?.cut),
    snippet: (parsed.text ?? '').trim().replace(/\s+/g, ' ').slice(0, 200) || null,
    headers: detailHeaders(parsed),
    attachments: parsed.attachments.map((a, index) => ({
      index,
      filename: a.filename ?? `attachment-${index}`,
      contentType: a.contentType,
      size: a.size,
      ...inlineRef(a),
    })),
    classified: input.classified,
  };
}
