import { Hono } from 'hono';
import { z } from 'zod';
import { readPageLink } from '../../../shared/marketing/page-link';
import { UnauthenticatedError, pathParam, readJson, str } from '../../middleware/errors';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import { currentDb } from '../../app-env';
import { foldEmail } from '../ledger/repo';
import { NO_POINTS_CUSTOMER } from '../ledger/customer';
import { applyForGrant, getPromotionByKey, listGrantsForEmail, listJoinablePromotions } from './repo';
import { mailStaffAboutApplication } from './staff-mail';
import { execCtx } from '../../shop/prints/routes';
import { resendMailer } from '../../mail/resend';
import type { Mailer } from '../../mail/port';
import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv } from '../../app-env';
import type { EvidenceField, Promotion, PromotionGrant } from './repo';

/**
 * A shopper's promotions — `/me/promotions` and `/me/promotions/:key/apply`.
 *
 * The card is deliberately thinner than the admin's row. `reward_bps` is what the
 * business pays an affiliate out of a sale, `discount_code_id` and the offer literal
 * are the automatic code the shopper never types, `seeded` and `revision` are the
 * operator's business. None of them answers a customer's question, and a discount
 * code printed on an account page reads as something to type — which the resolution
 * gate would then refuse as `not_found`.
 *
 * THE SAME TWO PORTS AS `/me/points`, THE SAME REASON (spec D9): the session belongs
 * to Cart, so it is injected rather than imported, and absent means 401.
 */

const NO_STORE = 'private, no-store';

const ApplyBody = z
  .object({
    evidence: z
      .record(str().min(1).max(40), str().trim().max(2000))
      .refine((value) => Object.keys(value).length <= 12, 'evidence')
      .optional(),
  })
  .strict();

/**
 * The admin's questions, asked of the applicant.
 *
 * `evidence_fields` is JSONB on purpose (D12), so the only place a required answer can
 * be enforced is here. An unknown key is refused rather than stored, because an answer
 * with no question is a value nobody will ever read again — and a required field left
 * blank is a rejection the reviewer would only have to write.
 */
function evidenceAnswers(
  fields: EvidenceField[],
  answers: Record<string, string>,
): Record<string, string> {
  const known = new Set(fields.map((field) => field.key));
  for (const key of Object.keys(answers)) {
    if (!known.has(key)) throw new BadRequestError(`evidence.${key}`);
  }
  const out: Record<string, string> = {};
  for (const field of fields) {
    const value = (answers[field.key] ?? '').trim();
    if (value === '') {
      if (field.required) throw new BadRequestError(`evidence.${field.key}`);
      continue;
    }
    if (field.kind === 'link') {
      const link = readPageLink(value);
      if (!link) throw new BadRequestError(`evidence.${field.key}`);
      out[field.key] = link.url;
      continue;
    }
    out[field.key] = value;
  }
  return out;
}

function card(promotion: Promotion, grant: PromotionGrant | undefined) {
  return {
    key: promotion.key,
    name: promotion.name,
    description: promotion.description,
    purpose: promotion.purpose,
    joinMode: promotion.joinMode,
    startsAt: promotion.startsAt,
    endsAt: promotion.endsAt,
    evidenceFields: promotion.evidenceFields,
    grant: grant === undefined ? null : grantCard(grant),
  };
}

/** A grant on its own, for the history a shopper keeps after a campaign closes. */
function grantCard(grant: PromotionGrant) {
  return {
    key: grant.promotionKey,
    name: grant.promotionName,
    purpose: grant.purpose,
    status: grant.status,
    source: grant.source,
    createdAt: grant.createdAt,
    decidedAt: grant.decidedAt,
  };
}

export interface CustomerPromotionDeps {
  customer?: (c: Context<AppEnv>) => Promise<{ id: string; email: string | null } | null>;
  cors?: MiddlewareHandler<AppEnv>;
  mailer?: Mailer;
}

export function createCustomerPromotionRoutes(
  deps: CustomerPromotionDeps = {},
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const resolver = deps.customer ?? NO_POINTS_CUSTOMER;

  if (deps.cors) routes.use('/me/promotions/*', deps.cors);

  async function shopper(c: Context<AppEnv>): Promise<{ id: string; email: string }> {
    const customer = await resolver(c);
    if (!customer || customer.email === null || customer.email === '') {
      throw new UnauthenticatedError();
    }
    return { id: customer.id, email: foldEmail(customer.email) };
  }

  routes.get('/me/promotions', async (c) => {
    const customer = await shopper(c);
    const db = currentDb(c);
    const now = Date.now();
    const [promotions, grants] = await Promise.all([
      listJoinablePromotions(db, now),
      listGrantsForEmail(db, customer.email),
    ]);
    const mine = new Map(grants.map((grant) => [grant.promotionId, grant]));
    c.header('cache-control', NO_STORE);
    return c.json({
      promotions: promotions.map((promotion) => card(promotion, mine.get(promotion.id))),
      grants: grants.map(grantCard),
    });
  });

  routes.post('/me/promotions/:key/apply', async (c) => {
    const customer = await shopper(c);
    const key = pathParam(c, 'key');
    const body = await readJson(c, ApplyBody);
    const db = currentDb(c);
    const promotion = await getPromotionByKey(db, key);
    if (!promotion) throw new NotFoundError(key);
    const grant = await applyForGrant(
      db,
      {
        promotionKey: promotion.key,
        email: customer.email,
        evidence: evidenceAnswers(promotion.evidenceFields, body.evidence ?? {}),
        source: 'customer',
        actorType: 'customer',
        actorId: customer.id,
        status: promotion.joinMode === 'auto' ? 'approved' : 'pending',
      },
      { actorId: customer.id, now: Date.now() },
    );
    if (grant.status === 'pending') {
      const mail = mailStaffAboutApplication(db, deps.mailer ?? resendMailer(), promotion, grant);
      execCtx(c)?.waitUntil(mail);
    }
    return c.json({ grant }, 201);
  });

  return routes;
}
