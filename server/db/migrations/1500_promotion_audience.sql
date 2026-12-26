-- Who a programme is aimed at, as well as who holds a grant.
--
-- A GRANT IS PERMISSION AND AN AUDIENCE IS AIM, and this migration adds the second
-- without weakening the first. Before it, the only route to an automatic offer was a
-- `marketing_promotion_grants` row somebody wrote by hand or by approving an
-- application, so a programme could never reach "every customer", "everyone who has
-- ordered", or "the people sitting on an abandoned basket" without being seeded
-- person by person. The resolver now offers a discount when EITHER is true, and a
-- grant still means what it always meant: a promise made to a named person, which is
-- what the reward ledger and the audit trail are built on.
--
-- `audience_id` IS NULLABLE AND DEFAULTS TO NULL, which is "no audience", so every
-- programme written before this migration keeps behaving exactly as it did. No
-- backfill runs. The pair is judged at checkout in `promotions/port.ts`, not by a
-- trigger, because the answer depends on who is asking.
--
-- NO FOREIGN KEY, matching `marketing_banners.audience_id` and
-- `marketing_audience_members.audience_id`: the shape is constrained here and the
-- existence of the bucket is refused by the route, which can say "that audience no
-- longer exists" and route the operator back to the picker. A RESTRICT key would turn
-- deleting a bucket into a 500 on a screen that has no way to explain it.
--
-- `has_basket_not_ordered` is the eighth rule and the only new one. It is the
-- retention play the other seven cannot express — a nudge aimed at people whose basket
-- is open and who have never paid for anything, which `has_basket` alone would widen
-- to every returning customer sitting on a half-built order.
ALTER TABLE marketing_promotions
  ADD COLUMN IF NOT EXISTS audience_id text;
--> statement-breakpoint
ALTER TABLE marketing_promotions
  ADD CONSTRAINT marketing_promotions_audience_id_ck
  CHECK (audience_id IS NULL OR (audience_id <> '' AND audience_id = btrim(audience_id)));
--> statement-breakpoint
-- Only the aimed programmes are ever scanned, and the checkout read is the one that
-- does it. A full index would carry every unaimed programme for a predicate that
-- never selects one.
CREATE INDEX IF NOT EXISTS marketing_promotions_audience_idx
  ON marketing_promotions (audience_id) WHERE audience_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE marketing_audiences
  DROP CONSTRAINT marketing_audiences_kind_ck;
--> statement-breakpoint
ALTER TABLE marketing_audiences
  ADD CONSTRAINT marketing_audiences_kind_ck CHECK (
    kind IN ('everyone','signed_in','signed_in_not_educator','subscribed','not_subscribed',
             'has_basket','has_ordered','has_basket_not_ordered'));
