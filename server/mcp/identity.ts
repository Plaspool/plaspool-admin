import type { AuthUser } from '../../shared/types';
import type { Db } from '../db/client';
import type { Customer } from '../shop/cart/identity/customers';

export interface InternalIdentity {
  db: Db;
  user?: AuthUser;
  customer?: Customer;
}

/* Keyed by the Request object itself, so nothing arriving over the network can claim an identity. */
const identities = new WeakMap<Request, InternalIdentity>();

export function grantIdentity(request: Request, identity: InternalIdentity): Request {
  identities.set(request, identity);
  return request;
}

export function internalIdentity(request: Request): InternalIdentity | undefined {
  return identities.get(request);
}
