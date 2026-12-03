import type { AddressObject, ParsedMail } from 'mailparser';
import { addressList, firstAddress } from '../utils/addresses.js';
import type { MessageMeta } from '../providers/types.js';

/** "Name <a@b>, c@d" for one or several parsed address headers. */
function addressText(value: AddressObject | AddressObject[] | undefined): string | null {
  if (!value) return null;
  const text = (Array.isArray(value) ? value.map((v) => v.text) : [value.text]).filter(Boolean).join(', ');
  return text || null;
}

/**
 * Headers a consumer needs to tell automatic mail from a person (auto-replies,
 * mailing lists) and to read the body correctly. Lower-cased names; only the
 * ones present are returned.
 */
export const DETAIL_HEADERS = [
  'auto-submitted',
  'precedence',
  'x-autoreply',
  'x-autorespond',
  'list-unsubscribe',
  'content-type',
] as const;

/** A header's value as written (first occurrence, unfolded). Read from the
 *  raw lines: mailparser restructures some of these (List-* lands under
 *  `list`, Content-Type becomes {value, params}). */
function headerText(parsed: ParsedMail, name: string): string | null {
  const line = parsed.headerLines.find((l) => l.key === name)?.line;
  if (!line) return null;
  return line.slice(line.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' ').trim();
}

/**
 * How the HTML refers to an attachment: its Content-ID (no angle brackets), and whether it is shown
 * inline (`cid:` in the HTML, or Content-Disposition inline). Empty when it is a plain file.
 */
export function inlineRef(a: ParsedMail['attachments'][number]): { contentId?: string; inline?: boolean } {
  const contentId = (a.cid ?? a.contentId ?? '').replace(/^<|>$/g, '').trim();
  const inline = a.related === true || a.contentDisposition === 'inline';
  return { ...(contentId ? { contentId } : {}), ...(inline ? { inline: true } : {}) };
}

export function detailHeaders(parsed: ParsedMail): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of DETAIL_HEADERS) {
    const v = headerText(parsed, name);
    if (v !== null) out[name] = v;
  }
  return out;
}

export function referencesOf(parsed: ParsedMail): string[] {
  return parsed.references
    ? (Array.isArray(parsed.references) ? parsed.references : String(parsed.references).split(/\s+/)).filter(Boolean)
    : [];
}

/**
 * The JSON shape of one message. Threading headers are returned in full:
 * `references` lists every Message-ID of the conversation (a forwarded or
 * re-threaded reply often names the original only there, not in
 * In-Reply-To), and `replyTo` is where the sender wants answers to go
 * (assistants, shared inboxes, "please contact my colleague" setups).
 *
 * The display strings (`from`, `to`, `cc`, `replyTo`) stay for existing
 * callers; the structured lists next to them are what a program should read.
 * `threadId` and `folder` come from the provider (`meta`) and are null when
 * the caller did not look them up.
 */
export function messageDetailOf(
  id: string,
  parsed: ParsedMail,
  warmup: boolean,
  meta: MessageMeta | null = null,
): Record<string, unknown> {
  return {
    id,
    threadId: meta?.threadId ?? null,
    folder: meta?.folder ?? null,
    // Fetching by id is deliberate, so warmup mail is returned — flagged.
    warmup,
    from: parsed.from?.text ?? null,
    to: addressText(parsed.to),
    cc: addressText(parsed.cc),
    replyTo: parsed.replyTo?.text || null,
    fromAddress: firstAddress(parsed.from),
    toList: addressList(parsed.to),
    ccList: addressList(parsed.cc),
    replyToList: addressList(parsed.replyTo),
    subject: parsed.subject ?? null,
    date: parsed.date?.toISOString() ?? null,
    messageId: parsed.messageId ?? null,
    inReplyTo: parsed.inReplyTo ?? null,
    references: referencesOf(parsed),
    headers: detailHeaders(parsed),
    text: parsed.text ?? null,
    html: parsed.html || null,
    attachments: parsed.attachments.map((a, index) => ({
      id: String(index),
      filename: a.filename ?? `attachment-${index}`,
      contentType: a.contentType,
      size: a.size,
      ...inlineRef(a),
    })),
  };
}
