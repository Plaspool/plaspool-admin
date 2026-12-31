import { adminOrigin } from '../../admin-url';
import { button, esc, h1, p, shell } from '../../mail/brand';
import { getNotificationSettings } from '../../shop/notifications/repo';
import { resolveRecipients } from '../../shop/orders/staff-mail';
import { readPageLink } from '../../../shared/marketing/page-link';
import type { Db } from '../../db/client';
import type { Mailer } from '../../mail/port';
import type { Promotion, PromotionGrant } from './repo';

/** Tells the team somebody is waiting to join. Never throws: the application is already saved. */
export async function mailStaffAboutApplication(
  db: Db,
  mailer: Mailer,
  promotion: Promotion,
  grant: PromotionGrant,
): Promise<void> {
  try {
    const settings = await getNotificationSettings(db);
    if (settings === null) return;
    const recipients = await resolveRecipients(db, settings.orderRecipients, settings.notifyTeam, 'marketing');
    const url = `${adminOrigin(process.env.APP_ORIGINS?.split(',')[0])}/#/promotions/${promotion.id}/members?tab=pending`;
    const subject = `New application: ${promotion.name}`;
    const line = `${grant.customerEmail} wants to join. Say yes or no when you're ready.`;
    const answers = promotion.evidenceFields
      .filter((field) => grant.evidence[field.key])
      .map((field) => {
        const value = grant.evidence[field.key]!;
        return { label: field.label, value, link: field.kind === 'link' ? readPageLink(value) : null };
      });
    const message = {
      subject,
      text: [line, ...answers.map((a) => `${a.label}: ${a.value}`), `Review it: ${url}`].join('\n\n'),
      html: shell({
        title: subject,
        body: h1(subject) + p(esc(line)) + answers
          .map((a) =>
            a.link
              ? p(`<strong>${esc(a.link.siteName)}</strong><br><a href="${esc(a.link.url)}">${esc(a.link.who)}</a>`)
              : p(`<strong>${esc(a.label)}</strong><br>${esc(a.value)}`),
          )
          .join('') + button('Review it', url),
      }),
    };
    const results = await Promise.allSettled(recipients.map((to) => mailer.send({ to, ...message })));
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed > 0) console.error(`[promotions] ${failed} application emails failed`);
  } catch (cause: unknown) {
    console.error('[promotions] application email failed', cause instanceof Error ? cause.name : 'unknown');
  }
}
