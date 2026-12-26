import { sql } from 'drizzle-orm';
import type { Db } from '../../../db/client';
import type { AuthUser } from '../../../../shared/types';
import type { TemplateSet } from '../../../email/system-templates';
import { rejectNul } from '../../../repo/cursor';
import { BadRequestError, NotFoundError, StaleWriteError } from '../../../repo/errors';
import { emitEvent, jsonbObject } from '../../catalog/events';
import { ID, newId } from '../ids';
import { renderItemChanged, type AccessLink } from '../mailer';
import { mailView, readOrder, type OrderRead } from './orders';

export interface ChangeItemInput {
  orderLineId: string;
  variantId: string;
  qty: number;
  baseRevision: number;
  notify: boolean;
  note: string | null;
  photoIds: string[];
}

const itemName = (title: string, options: Record<string, string>) =>
  [title, ...Object.values(options).filter(Boolean)].join(' · ');

/**
 * Swap some or all of a line for another item on a paid online order.
 *
 * The price paid stays exactly as it was, so no total, refund or discount moves.
 * One statement, gated on `go`: the lines, both stock counts, the timeline and
 * the email all happen or none do.
 */
export async function changeOrderItem(
  db: Db,
  orderId: string,
  input: ChangeItemInput,
  actor: AuthUser,
  mail: { link: AccessLink | null; templates: TemplateSet },
  now: number = Date.now(),
): Promise<OrderRead> {
  const read = await readOrder(db, orderId);
  if (!read) throw new NotFoundError(orderId);
  if (read.order.revision !== input.baseRevision) {
    throw new StaleWriteError(input.baseRevision, read.order.revision);
  }
  const line = read.lines.find((l) => l.id === input.orderLineId);
  if (!line) throw new BadRequestError('orderLineId');
  if (read.order.source !== 'online' || !['paid', 'partially_refunded'].includes(read.order.status)) {
    throw new BadRequestError('order_closed');
  }
  if (input.qty > line.qty - line.fulfilledQty) throw new BadRequestError('already_packed');
  if (input.variantId === line.variantId) throw new BadRequestError('same_item');

  const found = await db.execute(sql`
    SELECT v.id, v.sku, v.option_values, v.image_id, p.title, p.box_mode, p.cover_image_id,
           (SELECT op.box_mode FROM shop_variants ov JOIN shop_products op ON op.id = ov.product_id
             WHERE ov.id = ${line.variantId}) AS old_box_mode,
           (SELECT COALESCE(NULLIF(ov.image_id, ''), op.cover_image_id)
              FROM shop_variants ov JOIN shop_products op ON op.id = ov.product_id
             WHERE ov.id = ${line.variantId}) AS old_image_id
      FROM shop_variants v JOIN shop_products p ON p.id = v.product_id
     WHERE v.id = ${input.variantId} AND p.deleted_at IS NULL`);
  const next = found.rows[0];
  if (!next) throw new BadRequestError('variantId');
  if (next.box_mode != null || next.old_box_mode != null) throw new BadRequestError('mystery_box');

  const photoIds = input.notify ? [...new Set(input.photoIds)] : [];
  if (photoIds.length > 0) {
    const ready = await db.execute(sql`
      SELECT count(*) AS n FROM images
       WHERE committed_at IS NOT NULL
         AND id IN (${sql.join(photoIds.map((id) => sql`${id}`), sql`, `)})`);
    if (Number(ready.rows[0]?.n) !== photoIds.length) throw new BadRequestError('photoIds');
  }

  const options = (next.option_values ?? {}) as Record<string, string>;
  const imageId = next.image_id == null ? null : String(next.image_id);
  const shownImage = imageId || (next.cover_image_id == null ? null : String(next.cover_image_id));
  const oldImage = line.imageId || (next.old_image_id == null ? null : String(next.old_image_id));
  const whole = input.qty === line.qty;
  const moved = whole ? line.lineTotal : Math.round((line.lineTotal * input.qty) / line.qty);
  const from = `${input.qty} × ${itemName(line.title, line.optionValues)}`;
  const to = `${input.qty} × ${itemName(String(next.title), options)}`;
  const newLineId = whole ? line.id : newId(ID.orderLine);

  const swapped = {
    title: itemName(String(next.title), options),
    sku: String(next.sku),
    qty: input.qty,
    lineTotal: moved,
    imageId: shownImage,
  };
  const view = mailView(read);
  const lines = view.lines.flatMap((l, i) => {
    if (read.lines[i].id !== line.id) return [l];
    return whole
      ? [swapped]
      : [{ ...l, qty: line.qty - input.qty, lineTotal: line.lineTotal - moved }, swapped];
  });
  const send = input.notify && read.order.email !== '';
  const email = renderItemChanged(
    {
      ...view,
      lines,
      from,
      to,
      fromImageId: oldImage,
      toImageId: shownImage,
      note: rejectNul((input.note ?? '').trim(), 'note') || null,
      photoIds,
    },
    mail.link,
    mail.templates,
  );

  const res = await db.execute(sql`
    WITH ord AS (
      SELECT id, order_number FROM shop_orders
       WHERE id = ${orderId} AND revision = ${input.baseRevision}
         AND source = 'online' AND status IN ('paid', 'partially_refunded')
       FOR UPDATE
    ), ln AS (
      SELECT l.id FROM shop_order_lines l, ord
       WHERE l.id = ${line.id} AND l.order_id = ord.id AND l.variant_id = ${line.variantId}
         AND l.qty = ${line.qty} AND l.qty - l.fulfilled_qty >= ${input.qty}
       FOR UPDATE OF l
    ), stock AS (
      SELECT i.variant_id FROM shop_inventory i, ln
       WHERE i.variant_id = ${input.variantId} AND i.on_hand >= ${input.qty}
         AND (i.backorderable OR i.on_hand - i.reserved >= ${input.qty})
       FOR UPDATE OF i
    ), go AS (
      SELECT ord.id, ord.order_number, v.cost_minor, NULLIF(p.category, '') AS category
        FROM ord, ln, stock
        JOIN shop_variants v ON v.id = stock.variant_id
        JOIN shop_products p ON p.id = v.product_id
    ), upd AS (
      UPDATE shop_orders o SET revision = o.revision + 1 FROM go WHERE o.id = go.id RETURNING o.id
    ), ${
      whole
        ? sql`edit AS (
      UPDATE shop_order_lines l
         SET variant_id = ${input.variantId}, sku = ${String(next.sku)}, title = ${String(next.title)},
             option_values = ${JSON.stringify(options)}::jsonb, image_id = ${imageId}::text,
             unit_cost_minor = go.cost_minor, category_name = go.category,
             item_changes = l.item_changes + 1
        FROM go WHERE l.id = ${line.id}
      RETURNING 1
    )`
        : sql`edit AS (
      UPDATE shop_order_lines l
         SET qty = l.qty - ${input.qty}, line_total = l.line_total - ${moved},
             item_changes = l.item_changes + 1
        FROM go WHERE l.id = ${line.id}
      RETURNING 1
    ), added AS (
      INSERT INTO shop_order_lines (id, order_id, line_no, variant_id, sku, title, option_values,
                                    qty, unit_amount, line_total, image_id, unit_cost_minor, category_name)
      SELECT ${newLineId}, go.id,
             (SELECT max(line_no) + 1 FROM shop_order_lines WHERE order_id = go.id),
             ${input.variantId}, ${String(next.sku)}, ${String(next.title)}, ${JSON.stringify(options)}::jsonb,
             ${input.qty}::int, ${line.unitAmount}::int, ${moved}::int, ${imageId}::text, go.cost_minor, go.category
        FROM go
      RETURNING 1
    )`
    }, inv AS (
      UPDATE shop_inventory i
         SET on_hand = i.on_hand + d.delta, updated_at = ${now}
        FROM (VALUES (${line.variantId}::text, ${input.qty}::int),
                     (${input.variantId}::text, ${-input.qty}::int)) AS d(variant_id, delta), go
       WHERE i.variant_id = d.variant_id
      RETURNING i.variant_id, i.on_hand, d.delta
    ), ev AS (${emitEvent({
      from: sql`inv, go`,
      type: 'catalog.inventory.adjusted',
      subjectId: sql`inv.variant_id`,
      payload: jsonbObject({
        variantId: sql`inv.variant_id`,
        delta: sql`inv.delta`,
        onHand: sql`inv.on_hand`,
        reason: sql`'Order ' || go.order_number || ' item changed'`,
        actorId: sql`${actor.id}::text`,
      }),
      occurredAt: now,
    })}), timeline AS (
      INSERT INTO shop_order_events (id, order_id, type, message, occurred_at, actor_id)
      SELECT ${newId(ID.timeline)}, go.id, 'edited', ${`Item changed from ${from} to ${to}`}, ${now}, ${actor.id}
        FROM go
      RETURNING 1
    ), mail AS (
      INSERT INTO shop_order_email_intents
        (id, order_id, kind, to_email, subject, body, html, created_at, dedupe_key, image_ids)
      SELECT ${newId(ID.emailIntent)}, go.id, 'item_changed', ${email.to}, ${email.subject}, ${email.body},
             ${email.html ?? null}::text, ${now}, ${`item_changed:${orderId}:${input.baseRevision}`},
             ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(photoIds)}::jsonb))
        FROM go WHERE ${send}::boolean
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM upd) AS done, (SELECT count(*) FROM ln) AS line_ok`);

  if (Number(res.rows[0]?.done) !== 1) {
    if (Number(res.rows[0]?.line_ok) === 1) throw new BadRequestError('not_enough_stock');
    const after = await readOrder(db, orderId);
    throw new StaleWriteError(input.baseRevision, after?.order.revision ?? input.baseRevision);
  }
  const after = await readOrder(db, orderId);
  if (!after) throw new NotFoundError(orderId);
  return after;
}
