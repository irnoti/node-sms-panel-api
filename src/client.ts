import { IrnotiApiError } from './errors.js';

export interface ClientOptions {
  /** `irn_live_…` or `irn_test_…`. */
  apiKey: string;
  /** Default `https://api.irnoti.com` (the client appends `/v1`). */
  baseUrl?: string;
  /** Per-request timeout in ms. Default 15000. */
  timeoutMs?: number;
  /** Extra attempts for network errors / 5xx on idempotent-safe calls (GET, or calls with an Idempotency-Key). Default 1. */
  retries?: number;
  fetch?: typeof fetch;
}

export type Query = Record<string, string | number | boolean | undefined | null>;

/** the only POST endpoints where the server deduplicates on Idempotency-Key. */
const IDEMPOTENT_PATHS = /^\/(sms\/(send|pattern|sos)|project-sms\/(send|pattern)|email\/send|botbuilder\/bots\/[^\/]+\/(send|otp)|number-banks\/send|video\/jobs)$/;

/** A 429 asking for a longer wait than this (seconds) is returned to the caller instead. */
const MAX_RETRY_AFTER = 10;

/** Low-level transport; use the typed resources on {@link Irnoti} instead. */
export class Transport {
  private readonly base: string;
  private readonly f: typeof fetch;
  constructor(private readonly o: ClientOptions) {
    if (!o.apiKey) throw new Error('irnoti: apiKey is required');
    this.base = (o.baseUrl ?? 'https://api.irnoti.com').replace(/\/+$/, '') + '/v1';
    this.f = o.fetch ?? fetch;
  }

  async request<T = unknown>(method: string, path: string, opts: { query?: Query; body?: unknown; headers?: Record<string, string>; form?: FormData } = {}): Promise<T> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Authorization: `Bearer ${this.o.apiKey}`, Accept: 'application/json', ...opts.headers };
    let body: BodyInit | undefined;
    if (opts.form) body = opts.form;
    else if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }

    // A network error or 5xx leaves the outcome unknown: only calls safe to repeat are sent again.
    const repeatable = method === 'GET' || method === 'HEAD' || ('Idempotency-Key' in headers && IDEMPOTENT_PATHS.test(path));
    const attempts = 1 + (this.o.retries ?? 1);
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await this.f(url, { method, headers, body, signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000) });
        // A rate-limited request never ran, so any method may be sent again.
        const after = res.headers.get('retry-after') ?? '';
        if (res.status === 429 && i < attempts - 1 && /^\d+$/.test(after) && Number(after) <= MAX_RETRY_AFTER) {
          await new Promise((done) => setTimeout(done, Number(after) * 1000));
          continue;
        }
        if (res.status >= 500 && repeatable && i < attempts - 1) { last = new IrnotiApiError(`HTTP ${res.status}`, res.status, ''); continue; }
        return await this.unwrap<T>(res);
      } catch (e) {
        if (e instanceof IrnotiApiError || !repeatable) throw e;
        last = e;
      }
    }
    throw last;
  }

  private async unwrap<T>(res: Response): Promise<T> {
    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    if (!res.ok) {
      const m = json?.message;
      const message = Array.isArray(m) ? m.join(' ') : typeof m === 'string' && m ? m : `irnoti API error (HTTP ${res.status})`;
      throw new IrnotiApiError(message, res.status, String(json?.code ?? ''), json?.details);
    }
    return json as T;
  }
}
