-- Photos staff attach to an order email. An emailed photo has to stay public
-- and must never be collected as an orphan, so the ids live with the email.
ALTER TABLE shop_order_email_intents
  ADD COLUMN image_ids text[] NOT NULL DEFAULT '{}';
--> statement-breakpoint
CREATE INDEX shop_order_email_intents_image_ids_idx
  ON shop_order_email_intents USING gin (image_ids) WHERE image_ids <> '{}';
--> statement-breakpoint
-- The first, text-only wording gets the pictures too, unless staff edited it.
UPDATE email_templates
   SET html = replace(html, $html$<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="b-soft" style="margin:2px 0 20px 0;background:#e9e7f3;border:1px solid #b8b2d6;border-radius:10px">
    <tr><td class="b-pad" style="padding:15px 18px">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td class="b-ink3" style="padding:4px 14px 4px 0;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;font-size:12px;letter-spacing:0.04em;text-transform:uppercase;color:#64604f;white-space:nowrap;vertical-align:top">Before</td>
      <td class="b-ink" style="padding:4px 0;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;font-size:14px;font-weight:600;color:#16150f;vertical-align:top">{{changed_from}}</td>
    </tr>
<tr>
      <td class="b-ink3" style="padding:4px 14px 4px 0;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;font-size:12px;letter-spacing:0.04em;text-transform:uppercase;color:#64604f;white-space:nowrap;vertical-align:top">Now</td>
      <td class="b-ink" style="padding:4px 0;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;font-size:14px;font-weight:600;color:#16150f;vertical-align:top">{{changed_to}}</td>
    </tr></table>
    </td></tr>
  </table>$html$, '{{change_panel}}'),
       "text" = replace("text", E'Before: {{changed_from}}\nNow: {{changed_to}}\n', E'{{change_panel}}\n')
 WHERE system_key = 'order.item_changed' AND updated_by IS NULL;
