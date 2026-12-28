import type { GiglEnv } from '../config';
import { LogisticsError } from '../port';
import { globalFetch } from '../../../fetch';

export interface GiglClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** GIGL answers 440, not 401, for a token it will not take. */
const TOKEN_REFUSED = new Set([401, 440]);

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

export class GiglClient {
  readonly #env: GiglEnv;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  #login: Promise<string> | null = null;

  constructor(env: GiglEnv, opts: GiglClientOptions = {}) {
    this.#env = env;
    this.#fetch = opts.fetchImpl ?? globalFetch;
    /* Prices were measured at 1.2 to 6.1 seconds on staging. */
    this.#timeout = opts.timeoutMs ?? 20_000;
  }

  /** The `data` half of GIGL's `{ message, apiId, status, data }` envelope. */
  async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const login = this.#token();
    const first = await this.#send(method, path, body, await login);
    if (!TOKEN_REFUSED.has(first.status)) return this.#read(first);
    if (this.#login === login) this.#login = null;
    return this.#read(await this.#send(method, path, body, await this.#token()));
  }

  #token(): Promise<string> {
    if (!this.#login) {
      const login = this.#signIn();
      this.#login = login;
      login.catch(() => { if (this.#login === login) this.#login = null; });
    }
    return this.#login;
  }

  async #signIn(): Promise<string> {
    const res = await this.#send('POST', '/login', { email: this.#env.email, password: this.#env.password }, null);
    if (res.status >= 500) throw new LogisticsError('provider_unavailable', 'GIGL is unavailable', { status: res.status });
    const token = str(rec(res.body.data)['access-token']);
    if (!token) throw new LogisticsError('provider_rejected', 'GIGL refused the login. Check the GIGL email and password.', { status: res.status });
    return token;
  }

  async #send(method: string, path: string, body: unknown, token: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#env.baseUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json', accept: 'application/json', ...(token ? { 'access-token': token } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      throw new LogisticsError(
        'provider_unavailable',
        name === 'TimeoutError' || name === 'AbortError' ? 'GIGL timed out' : 'GIGL could not be reached',
      );
    }
    let parsed: unknown = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    return { status: res.status, body: rec(parsed) };
  }

  #read(res: { status: number; body: Record<string, unknown> }): unknown {
    const message = str(res.body.message);
    if (res.status >= 500 || res.status === 429) throw new LogisticsError('provider_unavailable', 'GIGL is unavailable', { status: res.status });
    if (res.status >= 400) {
      throw new LogisticsError('provider_rejected', message && message !== 'Failure' ? message : 'GIGL refused the request', {
        status: res.status,
        detail: { apiId: str(res.body.apiId), message },
      });
    }
    if (!('data' in res.body)) throw new LogisticsError('bad_response', 'GIGL sent an answer we could not read', { status: res.status });
    return res.body.data;
  }
}
