/**
 * Instantly on the Mailboxes page: the connection lives in a dialog there,
 * the per-mailbox actions in the selection bar. These routes back both and
 * send the browser back to the Mailboxes page.
 */

import type { FastifyInstance } from 'fastify';
import { guard, guardPost } from './helpers.js';
import {
  instantlyAction,
  instantlySettingsView,
  removeInstantly,
  saveInstantlySettings,
  syncInstantly,
  type ActionResult,
  type InstantlyAction,
} from '../instantly/sync.js';

type Body = Record<string, unknown>;
const PAGE = '/ui';
const str = (v: unknown) => (v === undefined || v === null ? '' : String(v)).trim();
const list = (v: unknown): string[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
const back = (kind: 'notice' | 'error', text: string, anchor = '') => `${PAGE}?${kind}=${encodeURIComponent(text.slice(0, 600))}${anchor}`;
const errText = (err: unknown) => String(err instanceof Error ? err.message : err);
const ACTIONS: InstantlyAction[] = ['add', 'reconnect', 'pause', 'resume', 'limits'];

/** "" = leave as is; "-" = stop managing; a number = set it. */
export function limitField(v: unknown, max: number): number | null | undefined {
  const s = str(v);
  if (!s) return undefined;
  if (s === '-') return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`"${s}" is not a whole number between 0 and ${max}`);
  return n;
}

const VERB: Record<InstantlyAction, string> = {
  add: 'added to Instantly',
  reconnect: 'checked in Instantly',
  pause: 'paused in Instantly',
  resume: 'resumed in Instantly',
  limits: 'given a new sending volume in Instantly',
};

export function summarizeActions(results: ActionResult[], action: InstantlyAction): { kind: 'notice' | 'error'; text: string } {
  const ok = results.filter((r) => r.ok);
  const bad = results.filter((r) => !r.ok);
  const parts = [`${ok.length} mailbox${ok.length === 1 ? '' : 'es'} ${VERB[action]}`];
  if (action === 'reconnect' && ok.length) {
    const fixed = ok.filter((r) => r.did && r.did !== 'nothing to fix');
    parts[0] = fixed.length ? `${fixed.length} fixed in Instantly (${fixed.slice(0, 3).map((r) => `${r.email}: ${r.did}`).join('; ')}${fixed.length > 3 ? '…' : ''})` : `${ok.length} already fine in Instantly`;
  }
  if (bad.length) {
    const gatewayDown = bad.filter((r) => (r.error ?? '').startsWith('the gateway cannot send'));
    const other = bad.filter((r) => !gatewayDown.includes(r));
    if (gatewayDown.length) parts.push(`${gatewayDown.length} skipped because the mailbox itself is disconnected here (${gatewayDown.slice(0, 3).map((r) => r.email).join(', ')}${gatewayDown.length > 3 ? '…' : ''}): reconnect it with its Google/Microsoft login first, Instantly then follows by itself`);
    if (other.length) parts.push(`${other.length} failed — ${other[0]!.email}: ${other[0]!.error}`);
  }
  return { kind: bad.length && !ok.length ? 'error' : 'notice', text: parts.join('. ') + '.' };
}

export function registerInstantlyUiRoutes(app: FastifyInstance): void {
  // The Instantly page merged into the Mailboxes page; old links open its dialog.
  app.get('/ui/instantly', async (req, reply) => {
    if (!guard(req, reply)) return;
    return reply.redirect(`${PAGE}#instantly`);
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
      return reply.redirect(back('notice', first ? 'Instantly connected and synced: the Instantly column shows each mailbox there.' : 'Instantly settings saved.'));
    } catch (err) {
      return reply.redirect(back('error', `Instantly: ${errText(err)}`, '#instantly'));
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

  // Selection-bar actions: the Mailboxes bulk form posts here with formaction.
  app.post<{ Body: Body }>('/ui/instantly/bulk', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    const b = req.body ?? {};
    const ids = list(b.accountIds);
    const action = str(b.action) as InstantlyAction;
    if (!ACTIONS.includes(action)) return reply.redirect(back('error', 'Unknown Instantly action.'));
    if (!ids.length) return reply.redirect(back('error', 'Select at least one mailbox first.'));
    try {
      const dailyLimit = limitField(b.ig_daily, 10_000);
      const sendingGap = limitField(b.ig_gap, 1440);
      if (action === 'limits' && dailyLimit === undefined && sendingGap === undefined) {
        return reply.redirect(back('error', 'Enter a daily limit or a sending gap.'));
      }
      const r = summarizeActions(await instantlyAction(session.org.id, ids, action, { dailyLimit, sendingGap }), action);
      return reply.redirect(back(r.kind, r.text));
    } catch (err) {
      return reply.redirect(back('error', errText(err)));
    }
  });
}
