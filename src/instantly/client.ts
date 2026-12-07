/**
 * Instantly API v2, the account endpoints only.
 * https://developer.instantly.ai/api-reference/account
 *
 * Instantly cannot change an account's IMAP/SMTP login after it is created
 * (PATCH takes no host/port/username/password), so the gateway keeps the
 * login stable instead (see accounts/provider-switch.ts) and only steers state:
 * pause/resume, mark fixed, warmup on/off, daily limit and sending gap.
 */

export const INSTANTLY_STATUS: Record<number, string> = {
  1: 'Active',
  2: 'Paused',
  3: 'Maintenance',
  [-1]: 'Connection error',
  [-2]: 'Soft bounce error',
  [-3]: 'Sending error',
};
export const INSTANTLY_WARMUP_STATUS: Record<number, string> = {
  1: 'On',
  0: 'Off',
  [-1]: 'Banned',
  [-2]: 'Spam folder unknown',
  [-3]: 'Suspended',
};
/** provider_code 1: Instantly talks IMAP/SMTP to whatever host it was given (the gateway). */
export const PROVIDER_CUSTOM = 1;

export interface InstantlyAccountView {
  email: string;
  first_name?: string;
  last_name?: string;
  provider_code: number;
  status?: number;
  warmup_status: number;
  daily_limit?: number | null;
  sending_gap?: number;
  stat_warmup_score?: number | null;
  status_message?: Record<string, unknown> | null;
  setup_pending?: boolean;
  timestamp_updated?: string;
}

export interface NewInstantlyAccount {
  email: string;
  first_name: string;
  last_name: string;
  provider_code: 1;
  imap_host: string;
  imap_port: number;
  imap_username: string;
  imap_password: string;
  smtp_host: string;
  smtp_port: number;
  smtp_username: string;
  smtp_password: string;
  daily_limit?: number;
  sending_gap?: number;
}

export class InstantlyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type FetchFn = typeof fetch;

export class InstantlyClient {
  constructor(
    private readonly apiKey: string,
    private readonly base = 'https://api.instantly.ai/api/v2',
    private readonly fetchFn: FetchFn = (...a) => fetch(...a),
  ) {}

  private async call<T>(method: string, path: string, body?: unknown, attempt = 0): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (attempt < 2) return this.call(method, path, body, attempt + 1);
      throw new InstantlyError(`Instantly unreachable: ${String(err)}`, 0);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1) * (res.status === 429 ? 3 : 1)));
      return this.call(method, path, body, attempt + 1);
    }
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as { message?: string; error?: string };
        message = j.message || j.error || message;
      } catch {
        /* not JSON */
      }
      throw new InstantlyError(`Instantly ${method} ${path.split('?')[0]}: ${res.status} ${message}`, res.status);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** A cheap authenticated call, to check a key. */
  async ping(): Promise<void> {
    await this.call('GET', '/accounts?limit=1');
  }

  /** Every account in the Instantly workspace. */
  async listAccounts(): Promise<InstantlyAccountView[]> {
    const out: InstantlyAccountView[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 200; page++) {
      const q = new URLSearchParams({ limit: '100' });
      if (cursor) q.set('starting_after', cursor);
      const r = await this.call<{ items: InstantlyAccountView[]; next_starting_after?: string | null }>('GET', `/accounts?${q}`);
      out.push(...(r.items ?? []));
      if (!r.next_starting_after || !r.items?.length) break;
      cursor = r.next_starting_after;
    }
    return out;
  }

  getAccount(email: string) {
    return this.call<InstantlyAccountView>('GET', `/accounts/${encodeURIComponent(email)}`);
  }
  pause(email: string) {
    return this.call<InstantlyAccountView>('POST', `/accounts/${encodeURIComponent(email)}/pause`);
  }
  resume(email: string) {
    return this.call<InstantlyAccountView>('POST', `/accounts/${encodeURIComponent(email)}/resume`);
  }
  markFixed(email: string) {
    return this.call<InstantlyAccountView>('POST', `/accounts/${encodeURIComponent(email)}/mark-fixed`);
  }
  patch(email: string, fields: { daily_limit?: number; sending_gap?: number }) {
    return this.call<InstantlyAccountView>('PATCH', `/accounts/${encodeURIComponent(email)}`, fields);
  }
  create(account: NewInstantlyAccount) {
    return this.call<InstantlyAccountView>('POST', '/accounts', account);
  }
  /** Background job in Instantly; up to 100 addresses per call. */
  async setWarmup(emails: string[], on: boolean): Promise<void> {
    for (let i = 0; i < emails.length; i += 100) {
      await this.call('POST', `/accounts/warmup/${on ? 'enable' : 'disable'}`, { emails: emails.slice(i, i + 100) });
    }
  }
}
