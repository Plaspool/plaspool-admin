import type { Hono } from 'hono';
import type { AppEnv } from '../app-env';
import { configuredOrigins } from '../middleware/origin';
import { ERA_HEADER } from '../../shared/commerce/era';
import { CART_COOKIE } from '../shop/cart/identity/cookies';
import { grantIdentity } from './identity';
import type { InternalIdentity } from './identity';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A refusal from one of our own routes, carrying the body the route answered with. */
export class CallError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown) {
    super(`request refused (${status}): ${JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
}

/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
export type Json = any;
export type Call = (method: Method, path: string, body?: unknown, cartId?: string) => Promise<Json>;

/**
 * Calls the app's own routes in-process as `identity`, so an MCP tool passes the
 * same validation, permissions and pricing as a click on the site.
 */
export function internalCaller(
  app: Hono<AppEnv>,
  identity: InternalIdentity,
  env: unknown,
  ctx: unknown,
  era: 'prelaunch' | 'launch' = 'launch',
): Call {
  return async (method, path, body, cartId) => {
    const headers: Record<string, string> = {
      origin: configuredOrigins()[0] ?? '',
      [ERA_HEADER]: era,
      'x-real-ip': `mcp:${identity.customer?.id ?? identity.user?.id ?? 'link'}`,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cartId) headers.cookie = `${CART_COOKIE}=${cartId}`;
    const request = new Request(`https://mcp.internal/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await app.fetch(grantIdentity(request, identity), env as never, ctx as never);
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text.slice(0, 500);
    }
    if (!res.ok) throw new CallError(res.status, data);
    return data;
  };
}

/** Freezes the cart and opens a payment with the gateway. The customer pays on the gateway's own page. */
export async function openPayment(
  call: Call,
  a: { cartId: string; email: string; country: string | null },
): Promise<{ url: string; amount: number; currency: string; totals: Json }> {
  const { totals } = await call('POST', '/shop/checkout/freeze', {}, a.cartId);
  const { cart } = await call('GET', '/shop/cart', undefined, a.cartId);
  const intent = await call('POST', '/shop/payments/intents', {
    checkoutId: a.cartId,
    email: a.email,
    idempotencyKey: `mcp-${a.cartId}-${cart.revision}`,
    ...(a.country ? { country: a.country } : {}),
  });
  return {
    url: intent.authorizationUrl,
    amount: intent.charged.amount,
    currency: intent.charged.currency,
    totals,
  };
}

export function moneyText(minor: number, currency = 'NGN'): string {
  return new Intl.NumberFormat('en-NG', { style: 'currency', currency }).format(minor / 100);
}
