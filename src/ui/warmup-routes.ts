/**
 * Dashboard routes for warmup: the pool page with search/filter/bulk
 * actions, workspace defaults, and the per-mailbox controls used by the
 * account page.
 */

import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { ZodError } from 'zod';
import { db, schema } from '../db/index.js';
import { config } from '../config.js';
import { guard, guardPost, baseLocals } from './helpers.js';
import {
  WARMUP_FIELDS,
  INSTANCE_DEFAULTS,
  parsePatch,
  patchFromForm,
  diffAgainstBaseline,
  resolveWarmupSettings,
  type WarmupSettingsPatch,
} from '../warmup/settings.js';
import { orgWarmupOverview } from '../warmup/stats.js';
import { applyAccountSettings, applyOrgSettings, clearAccountOverrides, runBulk } from '../warmup/api.js';
import { enableWarmup, disableWarmup, pauseWarmup, resumeWarmup, setPersona } from '../warmup/state.js';
import { llmStatus } from '../warmup/content/llm.js';
import { healthOf, orgHealth, HEALTH_LABELS } from '../warmup/health.js';
import { placementChartSvg, sparklineSvg, CHART_LEGEND } from './charts.js';
import { refreshDomainHealth } from '../warmup/dns-health.js';
import { logActivity } from '../observability/activity.js';
import { orgTagCounts, splitTagInput, setAccountTags } from '../accounts/tags.js';
import { accountsMissingNames, refreshAccountProfiles } from '../accounts/profile.js';
import { deleteAccount } from '../accounts/delete.js';
import { sendTestEmails, isAddress } from '../accounts/test-send.js';
import { SEQUENCER_LABELS } from '../export/accounts-csv.js';
import { instantlyByAccount, instantlySettingsView, syncInstantly } from '../instantly/sync.js';
import { INSTANTLY_STATUS, INSTANTLY_WARMUP_STATUS } from '../instantly/client.js';
import type { SessionContext } from './session.js';
import type { FastifyReply, FastifyRequest } from 'fastify';

const PAGE = '/ui';
const back = (kind: 'notice' | 'error', text: string, anchor = '') => `${PAGE}?${kind}=${encodeURIComponent(text)}${anchor}`;

/**
 * Everything the Mailboxes page renders: the warmup overview with health,
 * sparklines and the org chart, plus the per-mailbox series the page uses
 * to chart any selection client-side.
 */
export function mailboxesPageLocals(req: FastifyRequest, session: SessionContext) {
  const overview = orgWarmupOverview(session.org);
  const health = Object.fromEntries(overview.accounts.map((a) => [a.accountId, healthOf(a)]));
  const sparks = Object.fromEntries(
    overview.accounts.map((a) => [a.accountId, a.enabled ? sparklineSvg(overview.sparks[a.accountId] ?? []) : '']),
  );
  const instantlySettings = instantlySettingsView(session.org.id);
  const instantlyRows = instantlySettings.connected ? instantlyByAccount(session.org.id) : new Map();
  const domains = [...new Set(overview.accounts.map((a) => a.email.split('@')[1] ?? ''))].sort();
  return {
    ...baseLocals(req, session),
    page: 'dashboard',
    overview,
    health,
    orgHealth: orgHealth(overview.accounts),
    healthLabels: HEALTH_LABELS,
    sparks,
    domains,
    tags: orgTagCounts(session.org.id),
    missingNames: accountsMissingNames(session.org.id),
    instantly: {
      settings: instantlySettings,
      rows: Object.fromEntries(instantlyRows),
      statusLabel: INSTANTLY_STATUS,
      warmupLabel: INSTANTLY_WARMUP_STATUS,
    },
    sequencers: SEQUENCER_LABELS,
    chart: placementChartSvg(overview.daily, 30),
    chartLegend: CHART_LEGEND,
    fields: WARMUP_FIELDS,
    instanceDefaults: INSTANCE_DEFAULTS,
    orgValues: parsePatch(session.org.warmupDefaultsJson),
    orgResolved: resolveWarmupSettings(session.org, null).settings,
    engineEnabled: config.WARMUP_ENABLED,
    llm: llmStatus(),
    llmModel: config.WARMUP_LLM_MODEL,
    instanceCap: config.WARMUP_MAX_DAILY_PER_ACCOUNT,
    // What the selection panel needs per mailbox, as JSON for the page script.
    selectionData: JSON.stringify({
      accounts: overview.accounts.map((a) => ({
        id: a.accountId,
        email: a.email,
        provider: a.provider,
        status: a.accountStatus,
        tags: a.tags,
        firstName: a.names.firstName,
        lastName: a.names.lastName,
        namesSource: a.names.source,
        enabled: a.enabled,
        state: a.state,
        health: health[a.accountId],
        rampDay: a.rampDay,
        todaySent: a.todaySent,
        todayTarget: a.todayTarget,
        todayReceived: a.todayReceived,
        receiveLimit: a.receiveLimit,
        placement7d: a.placement7d,
        inboxRate7d: a.inboxRate7d,
        rescued7d: a.rescued7d,
        replies7d: a.repliesSent7d,
        forwards7d: a.forwards7d,
        receipts7d: a.receipts7d,
        throttlePercent: a.throttlePercent,
        pauseReason: a.pauseReason,
        lastEvent: a.lastEvent,
        pendingTasks: a.pendingTasks,
      })),
      series: overview.series,
    }),
  };
}

type Body = Record<string, unknown>;

const toList = (v: unknown): string[] =>
  v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)];

/** Bulk form → patch: blank = unchanged, "clear" checkbox = inherit. */
function patchFromBulkForm(body: Body): WarmupSettingsPatch {
  const patch = patchFromForm(body) as Record<string, unknown>;
  for (const field of WARMUP_FIELDS) {
    if (body[`clear_${field.key}`]) patch[field.key] = null;
  }
  return patch as WarmupSettingsPatch;
}

/** Pre-filled form → patch: every field is present, so a blank is a
 *  deliberate "inherit", and anything equal to the layer above is not
 *  stored as an override. */
function patchFromPrefilledForm(body: Body, baseline: typeof INSTANCE_DEFAULTS): WarmupSettingsPatch {
  const patch = patchFromForm(body) as Record<string, unknown>;
  for (const field of WARMUP_FIELDS) {
    if (body[field.key] === '') patch[field.key] = null;
  }
  return diffAgainstBaseline(patch as WarmupSettingsPatch, baseline);
}

function errorText(err: unknown): string {
  if (err instanceof ZodError) {
    return err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
  }
  return err instanceof Error ? err.message : String(err);
}

function ownedAccount(accountId: string, orgId: string) {
  return db
    .select()
    .from(schema.accounts)
    .where(and(eq(schema.accounts.id, accountId), eq(schema.accounts.orgId, orgId)))
    .get();
}

export function registerWarmupUiRoutes(app: FastifyInstance): void {
  // The warmup page merged into the Mailboxes page; old links keep working.
  app.get('/ui/warmup', async (_req, reply) => reply.redirect(PAGE, 301));

  app.post<{ Body: Body }>('/ui/warmup/bulk', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    const body = req.body ?? {};
    const accountIds = toList(body.accountIds);
    if (accountIds.length === 0) {
      return reply.redirect(back('error', 'Select at least one mailbox first.'));
    }
    const action = String(body.action ?? '');
    if (action === 'delete') {
      const owned = accountIds.map((id) => ownedAccount(id, session.org.id)).filter((a) => a !== undefined);
      for (const account of owned) deleteAccount(account.id);
      return reply.redirect(back('notice', `${owned.length} mailbox${owned.length === 1 ? '' : 'es'} disconnected.`));
    }
    if (action === 'test_send') {
      const to = String(body.test_to ?? '').trim();
      if (!isAddress(to)) return reply.redirect(back('error', 'Type the address the test emails should go to.'));
      const results = await sendTestEmails(session.org.id, accountIds, to);
      const ok = results.filter((r) => r.ok).length;
      const failed = results.filter((r) => !r.ok);
      const parts = [`${ok} test email${ok === 1 ? '' : 's'} queued to ${to}; each subject names the mailbox it came from. Check the inbox and the spam folder; the send log shows each result`];
      if (failed.length) parts.push(`${failed.length} skipped: ${failed.slice(0, 3).map((r) => `${r.email} (${r.error})`).join(', ')}${failed.length > 3 ? '…' : ''}`);
      return reply.redirect(back(ok ? 'notice' : 'error', parts.join(' · ') + '.'));
    }
    if (action === 'refresh_profile') {
      const results = await refreshAccountProfiles(session.org.id, accountIds);
      const ok = results.filter((r) => r.ok && r.names).length;
      const empty = results.filter((r) => r.ok && !r.names).length;
      const failed = results.filter((r) => !r.ok);
      const parts = [`${ok} name${ok === 1 ? '' : 's'} fetched from the provider`];
      if (empty) parts.push(`${empty} with no name on file (set them on the account page)`);
      if (failed.length) parts.push(`${failed.length} failed: ${failed[0]?.error ?? ''}`);
      return reply.redirect(back(failed.length === results.length ? 'error' : 'notice', parts.join(' · ') + '.'));
    }
    try {
      const settings = action === 'settings' ? (patchFromBulkForm(body) as Record<string, unknown>) : undefined;
      if (action === 'settings' && (!settings || Object.keys(settings).length === 0)) {
        return reply.redirect(back('error', 'Fill in at least one setting to apply.'));
      }
      const tags =
        action === 'tags'
          ? { add: splitTagInput(String(body.tags_add ?? '')), remove: toList(body.tags_remove) }
          : undefined;
      if (tags && tags.add.length + tags.remove.length === 0) {
        return reply.redirect(back('error', 'Type a tag to add, or tick one to remove.'));
      }
      const names = action === 'names' ? { firstName: String(body.names_first ?? ''), lastName: String(body.names_last ?? '') } : undefined;
      if (names && !names.firstName.trim() && !names.lastName.trim()) {
        return reply.redirect(back('error', 'Type a first or last name to set.'));
      }
      const { results } = runBulk(session.org.id, {
        accountIds,
        action: action === 'settings' ? undefined : (action as 'enable' | 'disable' | 'pause' | 'resume' | 'clear_overrides' | 'tags' | 'names'),
        settings,
        tags,
        names,
      });
      // Instantly's warmup follows the gateway's: push the change now, not at the next 5-minute pass.
      if (action === 'enable' || action === 'disable') void syncInstantly(session.org.id).catch(() => null);
      const failed = results.filter((r) => !r.ok);
      const verb =
        action === 'enable' ? 'enabled' : action === 'disable' ? 'disabled' : action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : action === 'tags' ? 'retagged' : action === 'names' ? 'renamed' : 'updated';
      const notice = failed.length
        ? `${results.length - failed.length} ${verb}, ${failed.length} failed: ${failed[0]?.error ?? ''}`
        : `${results.length} mailbox${results.length === 1 ? '' : 'es'} ${verb}.${action === 'enable' ? ' Today is planned within a minute.' : ''}`;
      return reply.redirect(back('notice', notice));
    } catch (err) {
      return reply.redirect(back('error', errorText(err)));
    }
  });

  app.post<{ Body: Body }>('/ui/warmup/defaults', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    const body = req.body ?? {};
    try {
      const defaults = patchFromPrefilledForm(body, INSTANCE_DEFAULTS) as Record<string, unknown>;
      const filterTag = String(body.filterTag ?? '').trim();
      applyOrgSettings(session.org.id, {
        defaults,
        poolScope: body.poolScope === 'org' ? 'org' : body.poolScope === 'instance' ? 'instance' : undefined,
        filterTag: filterTag && filterTag !== session.org.warmupFilterTag ? filterTag : undefined,
        tagEnabled: body._settingsForm ? Boolean(body.tagEnabled) : undefined,
        emitWebhooks: body._settingsForm ? Boolean(body.emitWebhooks) : undefined,
        showInSendLog: body._settingsForm ? Boolean(body.showInSendLog) : undefined,
      });
      return reply.redirect(back('notice', 'Workspace warmup defaults saved.', '#defaults'));
    } catch (err) {
      return reply.redirect(back('error', errorText(err), '#defaults'));
    }
  });

  app.post('/ui/warmup/dns/recheck', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    const checked = await refreshDomainHealth({ orgId: session.org.id, force: true });
    return reply.redirect(back('notice', `DNS re-checked for ${checked} domain${checked === 1 ? '' : 's'}.`));
  });

  app.post('/ui/warmup/defaults/reset', async (req, reply) => {
    const session = guardPost(req, reply);
    if (!session) return;
    db.update(schema.orgs).set({ warmupDefaultsJson: null }).where(eq(schema.orgs.id, session.org.id)).run();
    logActivity({ category: 'warmup', action: 'org-settings', status: 'ok', orgId: session.org.id, detail: 'reset to instance defaults' });
    return reply.redirect(back('notice', 'Workspace defaults reset to the instance defaults.', '#defaults'));
  });

  app.post<{ Params: { accountId: string; action: string } }>(
    '/ui/accounts/:accountId/warmup/:action',
    async (req, reply) => {
      const session = guardPost(req, reply);
      if (!session) return;
      const account = ownedAccount(req.params.accountId, session.org.id);
      if (!account) return reply.code(404).send('Unknown account');
      const accountPage = `/ui/accounts/${account.id}`;
      const body = (req.body ?? {}) as Body;
      try {
        switch (req.params.action) {
          case 'enable':
            enableWarmup(account.id);
            return reply.redirect(`${accountPage}?notice=` + encodeURIComponent('Warmup enabled. Today is planned within a minute.'));
          case 'disable':
            disableWarmup(account.id);
            return reply.redirect(`${accountPage}?notice=` + encodeURIComponent('Warmup disabled.'));
          case 'pause':
            pauseWarmup(account.id, 'Paused from the dashboard');
            return reply.redirect(`${accountPage}?notice=` + encodeURIComponent('Warmup paused. Received mail is still engaged with; no new conversations start.'));
          case 'resume':
            resumeWarmup(account.id);
            return reply.redirect(`${accountPage}?notice=` + encodeURIComponent('Warmup resumed.'));
          case 'settings': {
            const baseline = resolveWarmupSettings(session.org, null).settings;
            const patch = patchFromPrefilledForm(body, baseline) as Record<string, unknown>;
            applyAccountSettings(account.id, patch);
            return reply.redirect(`${accountPage}?notice=` + encodeURIComponent('Warmup settings saved for this mailbox.'));
          }
          case 'reset':
            clearAccountOverrides(account.id);
            return reply.redirect(`${accountPage}?notice=` + encodeURIComponent('Mailbox overrides cleared; workspace defaults apply.'));
          case 'tags': {
            const list = setAccountTags(account.id, splitTagInput(String(body.tags ?? '')));
            return reply.redirect(`${accountPage}?notice=` + encodeURIComponent(list.length ? `Tags saved: ${list.join(', ')}.` : 'Tags cleared.'));
          }
          case 'persona':
            setPersona(account.id, {
              firstName: String(body.firstName ?? '').trim() || undefined,
              lastName: String(body.lastName ?? '').trim() || null,
              role: String(body.role ?? '').trim() || null,
              company: String(body.company ?? '').trim() || null,
              signOff: String(body.signOff ?? '').trim() || null,
            });
            return reply.redirect(`${accountPage}?notice=` + encodeURIComponent('Persona saved.'));
          default:
            return reply.code(404).send('Unknown action');
        }
      } catch (err) {
        return reply.redirect(`${accountPage}?error=` + encodeURIComponent(errorText(err)));
      }
    },
  );
}
