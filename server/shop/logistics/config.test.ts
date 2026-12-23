import { afterEach, describe, expect, it } from 'vitest';
import { FEZ_LIVE_URL, FEZ_SANDBOX_URL, TERMINAL_LIVE_URL, TERMINAL_SANDBOX_URL, TRAVELLA_BASE_URL, environmentOf, logisticsEnv, resetLogisticsEnv } from './config';

const KEYS = ['FEZ_USER_ID', 'FEZ_PASSWORD', 'FEZ_SECRET_KEY', 'FEZ_BASE_URL', 'TERMINAL_SECRET_KEY', 'TERMINAL_BASE_URL', 'TRAVELLA_API_KEY', 'TRAVELLA_WEBHOOK_SECRET', 'TRAVELLA_BASE_URL', 'TRAVELLA_CHECKOUT_QUOTES'];
afterEach(() => { for (const k of KEYS) delete process.env[k]; resetLogisticsEnv(); });

describe('logisticsEnv', () => {
  /* The object is compared EXACTLY, so a fourth courier added to `LogisticsEnv`
     fails here rather than being quietly absent from the assertion. */
  it('reads nothing as "no courier configured" and never throws', () => {
    expect(logisticsEnv()).toEqual({ fez: null, terminal: null, travella: null });
  });
  it('treats an empty string as unset', () => {
    process.env.TERMINAL_SECRET_KEY = '';
    process.env.FEZ_USER_ID = 'u'; process.env.FEZ_PASSWORD = '';
    process.env.TRAVELLA_API_KEY = '';
    expect(logisticsEnv()).toEqual({ fez: null, terminal: null, travella: null });
  });
  it('defaults both base URLs to the sandbox', () => {
    process.env.FEZ_USER_ID = 'G-1'; process.env.FEZ_PASSWORD = 'pw';
    process.env.TERMINAL_SECRET_KEY = 'sk_test_x';
    const env = logisticsEnv();
    expect(env.fez).toEqual({ userId: 'G-1', password: 'pw', secretKey: null, baseUrl: FEZ_SANDBOX_URL });
    expect(env.terminal).toEqual({ secretKey: 'sk_test_x', baseUrl: TERMINAL_SANDBOX_URL });
  });
  it('names the live environment only for the live hosts, trailing slash or not', () => {
    expect(environmentOf(`${FEZ_LIVE_URL}/`, FEZ_LIVE_URL)).toBe('live');
    expect(environmentOf(FEZ_SANDBOX_URL, FEZ_LIVE_URL)).toBe('sandbox');
    expect(environmentOf(TERMINAL_LIVE_URL, TERMINAL_LIVE_URL)).toBe('live');
    expect(environmentOf(TERMINAL_SANDBOX_URL, TERMINAL_LIVE_URL)).toBe('sandbox');
  });
  it('trims a pasted credential so it can go into a header at all', () => {
    /* A secret installed from a shell pipe or an env dump keeps the line's
       terminator. `FEZ_PASSWORD` goes in a JSON body, where that is harmless;
       `FEZ_SECRET_KEY` goes in a header, where workerd refuses the request
       before it leaves. Both arrive through this one schema, so both are
       cleaned here rather than in each caller. */
    process.env.FEZ_USER_ID = 'G-1\r\n';
    process.env.FEZ_PASSWORD = ' pw ';
    process.env.FEZ_SECRET_KEY = 'secret\r';
    process.env.FEZ_BASE_URL = `  ${FEZ_LIVE_URL}\n`;
    expect(logisticsEnv().fez).toEqual({ userId: 'G-1', password: 'pw', secretKey: 'secret', baseUrl: FEZ_LIVE_URL });
  });
  it('memoises until reset', () => {
    process.env.FEZ_USER_ID = 'a'; process.env.FEZ_PASSWORD = 'b';
    expect(logisticsEnv().fez?.userId).toBe('a');
    process.env.FEZ_USER_ID = 'c';
    expect(logisticsEnv().fez?.userId).toBe('a');
    resetLogisticsEnv();
    expect(logisticsEnv().fez?.userId).toBe('c');
  });

  /* ═══ TRAVELLA, WHICH IS CONFIGURED DIFFERENTLY FROM THE OTHER TWO ═══ */

  it('builds from the API key alone, with the optional halves absent', () => {
    /* The webhook secret is optional for the same reason Fez's is: an adapter
       must exist so QUOTING works before anybody has registered a callback. */
    process.env.TRAVELLA_API_KEY = '567c3f68';
    expect(logisticsEnv().travella).toEqual({
      apiKey: '567c3f68',
      webhookSecret: null,
      baseUrl: TRAVELLA_BASE_URL,
      checkoutQuotes: false,
    });
  });

  it('has ONE host, so it cannot be classified by `environmentOf`', () => {
    /* A test key and a live key are both valid against api.travella.io — the
       sandbox is a property of the key, answered by `GET /wallet`. This asserts
       the reason Travella has no `TRAVELLA_LIVE_URL` to compare against rather
       than leaving the next reader to rediscover it. */
    expect(environmentOf(TRAVELLA_BASE_URL, TRAVELLA_BASE_URL)).toBe('live');
    expect(environmentOf(TRAVELLA_BASE_URL, 'https://api.travella.io/v1')).toBe('live');
  });

  it('defaults checkout quoting to OFF, because a quote costs ₦100', () => {
    process.env.TRAVELLA_API_KEY = 'k';
    expect(logisticsEnv().travella?.checkoutQuotes).toBe(false);
    process.env.TRAVELLA_CHECKOUT_QUOTES = 'true';
    resetLogisticsEnv();
    expect(logisticsEnv().travella?.checkoutQuotes).toBe(true);
    process.env.TRAVELLA_CHECKOUT_QUOTES = '0';
    resetLogisticsEnv();
    expect(logisticsEnv().travella?.checkoutQuotes).toBe(false);
  });

  it('trims a pasted API key so workerd will accept the header', () => {
    /* `x-api-key` is a header, and a trailing `\n` makes fetch refuse the
       request before a packet leaves — measured, and the reason `opt()` trims
       rather than merely rejecting blanks. */
    process.env.TRAVELLA_API_KEY = '  key\r\n';
    process.env.TRAVELLA_WEBHOOK_SECRET = ' sig ';
    process.env.TRAVELLA_BASE_URL = `  ${TRAVELLA_BASE_URL}/\n`;
    expect(logisticsEnv().travella).toEqual({
      apiKey: 'key',
      webhookSecret: 'sig',
      baseUrl: TRAVELLA_BASE_URL,
      checkoutQuotes: false,
    });
  });
});
