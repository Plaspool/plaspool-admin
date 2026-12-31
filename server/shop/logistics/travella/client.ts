import type { TravellaEnv } from '../config';
import { LogisticsError } from '../port';
import { globalFetch } from '../../../fetch';

export interface TravellaClientOptions {
  fetchImpl?: typeof fetch;
  /**
   * TEN SECONDS, not the eight `TerminalClient` and `FezClient` settle for, and
   * the number is measured rather than chosen for symmetry. Travella answers a
   * sequential quote in 2.9–3.7 s and four CONCURRENT quotes in
   * 4.1 / 5.8 / 7.7 / 9.2 s from a Lagos workstation (2026-12-17, ~95 calls).
   * A shorter budget does not make a slow courier fast; it makes a healthy
   * courier look `provider_unavailable` on the request that queued behind
   * another one, which is the worse failure because it is not reproducible.
   */
  timeoutMs?: number;
  /** Injectable clock, kept for parity with the other two clients. */
  now?: () => number;
}

/** What a caller gets back: the parsed body, plus the mode the response names. */
export interface TravellaResponse {
  body: Record<string, unknown>;
  status: number;
  /** `test` | `live`, straight off the response — Travella's only honest mode signal. */
  mode: string | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/**
 * Every network call the Travella adapter makes goes through here, and every
 * failure leaves as a `LogisticsError` — never a raw `fetch` rejection, never a
 * bare provider body.
 *
 * FOUR CONTRACT LIES MEASURED AGAINST THEIR API, which together are the reason
 * this client is not a copy of `terminal/client.ts`:
 *
 * 1. **Success is not the status.** `POST /wallet/verify-funding` answers HTTP
 *    200 with `{"success":false,"status":404}` inside. So `success === false` is
 *    a failure even on a 2xx, and a client that only looked at `res.ok` would
 *    report a refusal as an answer.
 * 2. **Errors are not always JSON.** An unmatched route answers 404 as
 *    `text/html`, 6,586 bytes of Laravel debug page. `res.json()` would throw
 *    and surface as `bad_response` with the transport detail lost, so the
 *    content type is sniffed before anything is parsed.
 * 3. **401 and 403 mean different things here.** 401 is `No token provided` —
 *    the route wants the dashboard bearer that an API key can never carry, which
 *    is a statement about OUR configuration. 403 is the key being wrong or
 *    revoked. Collapsing them would send an operator to reset a credential that
 *    is fine, looking for the route that is not.
 * 4. **`402` is a real refusal with a number attached.** `INSUFFICIENT_WALLET_BALANCE`
 *    carries `requiredBalance` / `currentBalance`. It is not an outage and no
 *    retry helps; it is Travella declining to spend what we do not have.
 *
 * THE KEY NEVER APPEARS IN A THROWN MESSAGE. It goes in one header and nowhere
 * else — not a URL, not a log line, not an error. The messages surfaced below
 * are Travella's own words about OUR request.
 */
export class TravellaClient {
  readonly #env: TravellaEnv;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  /**
   * The last `mode` this client saw on any response, and the only thing that
   * answers `ProviderDiagnostics.environment` for a courier whose base URL is
   * identical in both modes. Memoised rather than re-read per call because
   * asking `GET /wallet` on every quote to learn a value that cannot change
   * inside a process would be one 2 s round trip added to everything.
   *
   * `null` until a response says. `sandbox` is what a caller falls back to:
   * guessing "live" and being wrong puts a real debit behind an operator's
   * click, guessing "sandbox" and being wrong only makes the label too cautious.
   */
  #mode: string | null = null;

  constructor(env: TravellaEnv, opts: TravellaClientOptions = {}) {
    this.#env = env;
    this.#fetch = opts.fetchImpl ?? globalFetch;
    this.#timeout = opts.timeoutMs ?? 10_000;
  }

  /** `test` / `live` as the courier last reported it, or null if nothing has answered yet. */
  get mode(): string | null { return this.#mode; }

  /**
   * `x-api-key` and nothing else. Travella also accepts an `authorization:
   * Bearer` — but only for the dashboard routes a key cannot reach, and sending
   * a key where a token is wanted earns the same 401 as sending nothing, which
   * would make a misroute look like a dead credential.
   */
  #headers(idempotencyKey: string | null): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-api-key': this.#env.apiKey,
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    };
  }

  async call(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    opts: { body?: unknown; idempotencyKey?: string } = {},
  ): Promise<TravellaResponse> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#env.baseUrl}${path}`, {
        method,
        headers: this.#headers(opts.idempotencyKey ?? null),
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch (err) {
      /* The same three-way split the other two clients make, for the same reason:
         this is the one place the key goes onto the wire, so a credential pasted
         with a trailing newline is a request that never left — not a courier that
         is down. `server/shop/logistics/imports.test.ts` keeps `node:*` and
         `globalFetch` as the only exits from this folder. */
      const name = err instanceof Error ? err.name : '';
      const message = err instanceof Error ? err.message : '';
      throw new LogisticsError(
        'provider_unavailable',
        name === 'TimeoutError' || name === 'AbortError'
          ? 'Travella timed out'
          : /invalid header|invalid url|iso-8859-1/i.test(message)
            ? 'Travella request was refused before sending — a configured credential or base URL holds a character that cannot go in an HTTP header'
            : 'Travella could not be reached',
      );
    }

    const mode = str(res.headers.get('x-travella-mode')) ?? str(res.headers.get('travella-mode'));
    if (mode) this.#mode = mode;

    /* Lie #2: decide by content type, never by hoping. Laravel's debug page is
       HTML and would throw inside `.json()`, taking the status with it. */
    const isJson = /json/i.test(res.headers.get('content-type') ?? '');
    let body: Record<string, unknown> | null = null;
    if (isJson) {
      try {
        const parsed: unknown = await res.json();
        body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
    }

    if (res.status === 401) {
      /* Lie #3, first half: no credential this client can send was recognised. */
      throw new LogisticsError(
        'not_configured',
        this.#message(body) ?? 'Travella did not recognise the API key for this endpoint',
        { status: 401, detail: body ?? null },
      );
    }
    if (res.status === 403) {
      throw new LogisticsError(
        'provider_rejected',
        this.#message(body) ?? 'Travella refused the API key',
        { status: 403, detail: body ?? null },
      );
    }
    if (res.status === 402) {
      throw new LogisticsError(
        'provider_rejected',
        this.#message(body) ?? 'Travella refused: the wallet balance is too low for this call',
        { status: 402, detail: body },
      );
    }
    if (res.status === 429) {
      /* Never reached on this account (5,000/day budget), so the shape is
         defensive rather than measured: `Retry-After` is documented but unseen. */
      const retryAfter = str(res.headers.get('retry-after'));
      throw new LogisticsError('provider_unavailable', retryAfter
        ? `Travella is rate-limiting us — retry after ${retryAfter}s`
        : 'Travella is rate-limiting us', { status: 429 });
    }
    if (res.status >= 500) {
      throw new LogisticsError('provider_unavailable', this.#message(body) ?? 'Travella is unavailable', { status: res.status });
    }
    if (!body) {
      throw new LogisticsError('bad_response', `Travella answered ${method} ${path} with no JSON (${res.status})`, { status: res.status });
    }

    /* Lie #1, and the reason a 200 is not enough. Note the shape varies:
       `verify-funding` nests the HTTP idea under `status`, the top-level
       `error`/`message` pair is the ordinary one. */
    const said = str(body.mode) ?? str((body.wallet as Record<string, unknown> | undefined)?.mode);
    if (!mode && said) this.#mode = said;
    if (body.success === false) {
      throw new LogisticsError(
        res.status === 200 ? 'provider_rejected' : 'bad_response',
        this.#message(body) ?? `Travella refused the request (${res.status})`,
        { status: res.status, detail: body },
      );
    }
    if (!res.ok) {
      /* THE WHOLE BODY goes on the error, as `terminal/client.ts` does with its
         envelope, and not just the field names. A caller needs more than "a 400
         happened": §4.4's recovery — a quote already converted — is only
         recognisable because the 400 carries `packageId` inside it, and
         discarding the body to make `detail` prettier would throw away the one
         failure this courier lets us repair. */
      throw new LogisticsError(
        'provider_rejected',
        this.#message(body) ?? `Travella refused the request (${res.status})`,
        { status: res.status, detail: body },
      );
    }

    return { body, status: res.status, mode };
  }

  /**
   * Travella's own sentence about our request, if it sent one. `error` is their
   * machine code (`INSUFFICIENT_WALLET_BALANCE`) and is prefixed so an operator
   * searching their docs lands on the right page; `message` is the human half.
   */
  #message(body: Record<string, unknown> | null): string | null {
    if (!body) return null;
    const code = str(body.error);
    const message = str(body.message);
    if (code && message) return `${code}: ${message}`;
    if (message) return message;
    /* A validation failure carries no top-level message, only `errors[]`. */
    const fields = this.#fields(body);
    if (fields) return `Travella rejected the request: ${fields.join(', ')}`;
    return code;
  }

  /** The field names a 400 complained about, as `{field,msg,message}` entries. */
  #fields(body: Record<string, unknown> | null): string[] | null {
    if (!body || !Array.isArray(body.errors)) return null;
    const names = (body.errors as unknown[])
      .map((issue) => (issue && typeof issue === 'object' ? str((issue as Record<string, unknown>).field) : null))
      .filter((name): name is string => name !== null);
    return names.length > 0 ? [...new Set(names)] : null;
  }
}
