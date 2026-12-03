import { describe, it, expect } from 'vitest';
import { simpleParser } from 'mailparser';
import { messageDetailOf } from '../api/message-detail.js';

const raw = (headers: string[], body = 'Hello') => Buffer.from([...headers, 'Content-Type: text/plain', '', body].join('\r\n'));

describe('messageDetailOf', () => {
  it('returns Reply-To and the full References chain', async () => {
    const parsed = await simpleParser(
      raw([
        'From: Jane Doe <jane@acme.com>',
        'To: Us <us@breazy.app>',
        'Cc: Henry de Vries <henry@acme.com>, ops@acme.com',
        'Reply-To: Henry de Vries <henry@acme.com>',
        'Subject: Re: Pilot',
        'Message-ID: <reply-1@acme.com>',
        'In-Reply-To: <fwd-1@acme.com>',
        'References: <cs-root@thread.breazyleads.com> <fwd-1@acme.com>',
      ]),
    );
    const detail = messageDetailOf('p-1', parsed, false);
    expect(detail.replyTo).toBe('"Henry de Vries" <henry@acme.com>');
    expect(detail.references).toEqual(['<cs-root@thread.breazyleads.com>', '<fwd-1@acme.com>']);
    expect(detail.inReplyTo).toBe('<fwd-1@acme.com>');
    expect(detail.cc).toBe('"Henry de Vries" <henry@acme.com>, ops@acme.com');
    expect(detail.to).toBe('"Us" <us@breazy.app>');
  });

  it('a forward that names the original only in References still carries it', async () => {
    const parsed = await simpleParser(
      raw(['From: henry@acme.com', 'To: us@breazy.app', 'Subject: Fwd: Pilot', 'Message-ID: <h-1@acme.com>', 'References: <cs-root@thread.breazyleads.com>']),
    );
    const detail = messageDetailOf('p-2', parsed, false);
    expect(detail.inReplyTo).toBeNull();
    expect(detail.references).toEqual(['<cs-root@thread.breazyleads.com>']);
  });

  it('absent headers are null / empty, never undefined', async () => {
    const parsed = await simpleParser(raw(['From: a@b.c', 'To: us@breazy.app', 'Subject: hi', 'Message-ID: <x@b.c>']));
    const detail = messageDetailOf('p-3', parsed, true);
    expect(detail).toMatchObject({ replyTo: null, references: [], inReplyTo: null, cc: null, warmup: true });
  });

  it('an inline image carries its Content-ID; a plain file does not', async () => {
    const mime = [
      'From: dion@acme.nl',
      'To: us@breazy.app',
      'Subject: Re: hi',
      'Message-ID: <m-1@acme.nl>',
      'Content-Type: multipart/mixed; boundary="mix"',
      '',
      '--mix',
      'Content-Type: multipart/related; boundary="rel"',
      '',
      '--rel',
      'Content-Type: text/html',
      '',
      '<p>Hoi</p><img src="cid:logo-1@acme.nl">',
      '--rel',
      'Content-Type: image/png; name="logo.png"',
      'Content-Disposition: inline; filename="logo.png"',
      'Content-ID: <logo-1@acme.nl>',
      'Content-Transfer-Encoding: base64',
      '',
      'iVBORw0KGgo=',
      '--rel--',
      '--mix',
      'Content-Type: application/pdf; name="plan.pdf"',
      'Content-Disposition: attachment; filename="plan.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERi0=',
      '--mix--',
    ].join('\r\n');
    const detail = messageDetailOf('p-9', await simpleParser(Buffer.from(mime)), false);
    expect(detail.attachments).toEqual([
      expect.objectContaining({ filename: 'logo.png', contentId: 'logo-1@acme.nl', inline: true }),
      expect.not.objectContaining({ contentId: expect.anything() }),
    ]);
  });
});

describe('inline images in the HTML', () => {
  it('with keepCidLinks the HTML keeps cid: links (no data: URLs)', async () => {
    const mime = [
      'From: dion@acme.nl',
      'To: us@breazy.app',
      'Subject: Re: hi',
      'Message-ID: <m-2@acme.nl>',
      'Content-Type: multipart/related; boundary="rel"',
      '',
      '--rel',
      'Content-Type: text/html',
      '',
      '<p>Hoi</p><img src="cid:logo-1@acme.nl">',
      '--rel',
      'Content-Type: image/png; name="logo.png"',
      'Content-Disposition: inline; filename="logo.png"',
      'Content-ID: <logo-1@acme.nl>',
      'Content-Transfer-Encoding: base64',
      '',
      'iVBORw0KGgo=',
      '--rel--',
    ].join('\r\n');
    const detail = messageDetailOf('p-10', await simpleParser(Buffer.from(mime), { keepCidLinks: true }), false);
    expect(detail.html).toContain('src="cid:logo-1@acme.nl"');
    expect(detail.html).not.toContain('data:image');
  });
});
