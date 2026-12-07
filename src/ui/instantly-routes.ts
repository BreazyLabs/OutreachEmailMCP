/**
 * Instantly page: connect the workspace's Instantly account, see each
 * mailbox on both sides, set sending volume, add missing mailboxes.
 */

import type { FastifyInstance } from 'fastify';
import { guard, guardPost, baseLocals } from './helpers.js';
import {
  addToInstantly,
  emailsWithTag,
  instantlyOverview,
  instantlySettingsView,
  missingFromInstantly,
  removeInstantly,
  saveInstantlySettings,
  setLimits,
  syncInstantly,
} from '../instantly/sync.js';
import { INSTANTLY_STATUS, INSTANTLY_WARMUP_STATUS } from '../instantly/client.js';

type Body = Record<string, unknown>;
const PAGE = '/ui/instantly';
const str = (v: unknown) => (v === undefined || v === null ? '' : String(v)).trim();
const list = (v: unknown): string[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
const back = (kind: 'notice' | 'error', text: string) => `${PAGE}?${kind}=${encodeURIComponent(text.slice(0, 600))}`;
const errText = (err: unknown) => String(err instanceof Error ? err.message : err);

/** "" = leave as is; "-" = stop managing; a number = set it. */
function limitField(v: unknown, max: number): number | null | undefined {
  const s = str(v);
  if (!s) return undefined;
  if (s === '-') return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`"${s}" is not a whole number between 0 and ${max}`);
  return n;
}

function summarize(results: { email: string; ok: boolean; error?: string }[], verb: string): { kind: 'notice' | 'error'; text: string } {
  const ok = results.filter((r) => r.ok).length;
  const bad = results.filter((r) => !r.ok);
  return {
    kind: bad.length && !ok ? 'error' : 'notice',
    text: `${ok} mailbox${ok === 1 ? '' : 'es'} ${verb}.${bad.length ? ` ${bad.length} failed — ${bad[0]!.email}: ${bad[0]!.error}` : ''}`,
  };
}

export function registerInstantlyUiRoutes(app: FastifyInstance): void {
  app.get('/ui/instantly', async (req, reply) => {
    const session = guard(req, reply);
    if (!session) return;
    const orgId = session.org.id;
    const settings = instantlySettingsView(orgId);
    const rows = settings.connected ? instantlyOverview(orgId) : [];
    return reply.view('instantly.ejs', {
      ...baseLocals(req, session),
      page: 'instantly',
      settings,
      rows,
      missing: settings.connected ? missingFromInstantly(orgId) : [],
      tags: [...new Set(rows.flatMap((r) => r.tags))].sort(),
      statusLabel: INSTANTLY_STATUS,
      warmupLabel: INSTANTLY_WARMUP_STATUS,
    });
  });

  app.post<{ Body: Body }>('/ui/instantly/settings', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    const b = req.body ?? {};
    try {
      const first = !instantlySettingsView(session.org.id).connected;
      await saveInstantlySettings(session.org.id, {
        apiKey: str(b.apiKey) || undefined,
        autoPause: !!b.autoPause,
        autoReconnect: !!b.autoReconnect,
        manageWarmup: !!b.manageWarmup,
        manageLimits: !!b.manageLimits,
      });
      if (first) await syncInstantly(session.org.id).catch(() => null);
      return reply.redirect(back('notice', first ? 'Instantly connected and synced.' : 'Settings saved.'));
    } catch (err) {
      return reply.redirect(back('error', `Instantly: ${errText(err)}`));
    }
  });

  app.post('/ui/instantly/remove', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    removeInstantly(session.org.id);
    return reply.redirect(back('notice', 'Instantly disconnected. Nothing was changed in Instantly itself.'));
  });

  app.post('/ui/instantly/sync', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    try {
      const s = await syncInstantly(session.org.id);
      if (!s) return reply.redirect(back('error', 'A sync is already running, or Instantly is not connected.'));
      const text = `Synced ${s.matched} of ${s.listed} Instantly mailboxes. ${s.actions.length} change${s.actions.length === 1 ? '' : 's'}${s.actions.length ? `: ${s.actions.slice(0, 3).join('; ')}${s.actions.length > 3 ? '…' : ''}` : ''}.${s.errors.length ? ` ${s.errors.length} error(s): ${s.errors[0]}` : ''}`;
      return reply.redirect(back(s.errors.length ? 'error' : 'notice', text));
    } catch (err) {
      return reply.redirect(back('error', `Sync failed: ${errText(err)}`));
    }
  });

  app.post<{ Body: Body }>('/ui/instantly/limits', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    const b = req.body ?? {};
    try {
      const dailyLimit = limitField(b.dailyLimit, 10_000);
      const sendingGap = limitField(b.sendingGap, 1440);
      if (dailyLimit === undefined && sendingGap === undefined) return reply.redirect(back('error', 'Enter a daily limit or a sending gap.'));
      const tag = str(b.tag);
      const emails = tag ? emailsWithTag(session.org.id, tag) : list(b.emails);
      if (!emails.length) return reply.redirect(back('error', tag ? `No Instantly mailbox carries the tag "${tag}".` : 'Tick at least one mailbox.'));
      const r = summarize(await setLimits(session.org.id, emails, { dailyLimit, sendingGap }), 'updated');
      return reply.redirect(back(r.kind, r.text));
    } catch (err) {
      return reply.redirect(back('error', errText(err)));
    }
  });

  app.post<{ Body: Body }>('/ui/instantly/add', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    const b = req.body ?? {};
    const ids = list(b.accountIds);
    if (!ids.length) return reply.redirect(back('error', 'Tick at least one mailbox to add.'));
    try {
      const dailyLimit = limitField(b.dailyLimit, 10_000) ?? undefined;
      const results = await addToInstantly(session.org.id, ids, { dailyLimit });
      await syncInstantly(session.org.id).catch(() => null);
      const r = summarize(results, 'added to Instantly');
      return reply.redirect(back(r.kind, r.text));
    } catch (err) {
      return reply.redirect(back('error', errText(err)));
    }
  });
}
