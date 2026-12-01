/**
 * Build a forward of a message this mailbox holds.
 *
 * Pure: takes the parsed original and the caller's input, returns nodemailer
 * options for the send path. The result follows what Gmail and Outlook do,
 * so the forward reads naturally in any client: `Fwd: <subject>`, the
 * caller's preface, then a "Forwarded message" block naming From, Date,
 * Subject, To (and Cc) above the original body. `References` carries the
 * original's chain plus its own Message-ID, so a reply to the forward can be
 * tied back; there is no `In-Reply-To`, because a forward starts a new
 * conversation with someone else.
 */

import type Mail from 'nodemailer/lib/mailer/index.js';
import type { AddressObject, ParsedMail } from 'mailparser';
import { referencesOf } from '../api/message-detail.js';

export interface ForwardInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  /** Preface written above the forwarded block. */
  text?: string;
  html?: string;
  subject?: string;
  messageId?: string;
  includeAttachments: boolean;
}

export const FORWARD_MARKER = '---------- Forwarded message ---------';
const MAX_REFERENCES = 100;

/** `Fwd: <subject>` unless the subject already carries a forward prefix. */
export function forwardSubject(subject: string | null | undefined): string {
  const s = (subject ?? '').trim();
  if (/^(fwd?|fw)\s*:/i.test(s)) return s;
  return s ? `Fwd: ${s}` : 'Fwd:';
}

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function addressText(value: AddressObject | AddressObject[] | undefined): string | null {
  if (!value) return null;
  const text = (Array.isArray(value) ? value.map((v) => v.text) : [value.text]).filter(Boolean).join(', ');
  return text || null;
}

/** The original's Date header as written, else the parsed date. */
function dateText(original: ParsedMail): string | null {
  const line = original.headerLines.find((l) => l.key === 'date')?.line;
  if (line) return line.slice(line.indexOf(':') + 1).trim();
  return original.date ? original.date.toUTCString() : null;
}

/** Crude HTML → text for originals that carry no text part. */
function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The From / Date / Subject / To (/ Cc) lines of the forwarded block. */
export function forwardHeaderLines(original: ParsedMail): [string, string][] {
  const lines: [string, string][] = [];
  const push = (k: string, v: string | null) => {
    if (v) lines.push([k, v]);
  };
  push('From', original.from?.text ?? null);
  push('Date', dateText(original));
  push('Subject', original.subject ?? null);
  push('To', addressText(original.to));
  push('Cc', addressText(original.cc));
  return lines;
}

export function buildForward(original: ParsedMail, input: ForwardInput, from: string): Mail.Options {
  const headerLines = forwardHeaderLines(original);
  const originalText = original.text ?? (original.html ? htmlToText(original.html) : '');
  const prefaceText = input.text ?? (input.html ? htmlToText(input.html) : '');

  const text = [
    prefaceText,
    '',
    FORWARD_MARKER,
    ...headerLines.map(([k, v]) => `${k}: ${v}`),
    '',
    originalText,
  ]
    .join('\n')
    .replace(/^\n+/, '');

  // An HTML part only when either side has one; a plain-text forward of a
  // plain-text mail stays plain text (cold-outreach mailboxes care).
  let html: string | undefined;
  if (input.html !== undefined || original.html) {
    const prefaceHtml =
      input.html ?? (prefaceText ? `<div>${escapeHtml(prefaceText).replace(/\n/g, '<br>')}</div>` : '');
    const block = headerLines.map(([k, v]) => `${k}: ${escapeHtml(v)}<br>`).join('');
    const body = original.html
      ? original.html
      : `<div style="white-space:pre-wrap">${escapeHtml(originalText)}</div>`;
    html =
      `${prefaceHtml}<br><div class="oem_forward">${FORWARD_MARKER}<br>${block}<br>` +
      `${body}</div>`;
  }

  const chain = [...referencesOf(original), ...(original.messageId ? [original.messageId] : [])];
  const references = [...new Set(chain)].slice(-MAX_REFERENCES);

  return {
    from,
    to: input.to,
    cc: input.cc ?? [],
    bcc: input.bcc ?? [],
    subject: input.subject ?? forwardSubject(original.subject),
    text,
    ...(html !== undefined ? { html } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(references.length ? { references } : {}),
    attachments: input.includeAttachments
      ? original.attachments.map((a) => ({
          filename: a.filename,
          contentType: a.contentType,
          content: a.content,
          // inline images keep their cid so the forwarded HTML still shows them
          ...(a.cid ? { cid: a.cid } : {}),
          ...(a.contentDisposition === 'inline' ? { contentDisposition: 'inline' as const } : {}),
        }))
      : [],
  };
}
