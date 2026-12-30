import { adminOrigin } from '../../admin-url';
import { button, esc, h1, p, shell } from '../../mail/brand';
import { resendMailer } from '../../mail/resend';
import { getNotificationSettings } from '../../shop/notifications/repo';
import { resolveRecipients } from '../../shop/orders/staff-mail';
import { storefrontOrigin } from '../../shop/storefront-url';
import { formatMoney, money } from '../../../shared/commerce/money';
import type { Db } from '../../db/client';
import type { Payout } from './repo';

async function send(to: string[], a: { subject: string; lines: string[]; label: string; url: string }): Promise<void> {
  const message = {
    subject: a.subject,
    text: [...a.lines, `${a.label}: ${a.url}`].join('\n\n'),
    html: shell({ title: a.subject, body: h1(a.subject) + a.lines.map((l) => p(esc(l))).join('') + button(a.label, a.url) }),
  };
  const results = await Promise.allSettled(to.map((one) => resendMailer().send({ to: one, ...message })));
  if (results.some((r) => r.status === 'rejected')) console.error('[affiliates] an email failed');
}

const amount = (payout: Payout) => formatMoney(money(payout.amountMinor, 'NGN'));
const quiet = () => console.error('[affiliates] email failed');

export async function mailPayoutAsked(db: Db, payout: Payout): Promise<void> {
  try {
    const settings = await getNotificationSettings(db);
    if (settings === null) return;
    await send(await resolveRecipients(db, settings.orderRecipients, settings.notifyTeam, 'marketing'), {
      subject: `Payout request: ${amount(payout)}`,
      lines: [`${payout.name ?? payout.email} asked to be paid for ${payout.points} affiliate points.`],
      label: 'See the request',
      url: `${adminOrigin(process.env.APP_ORIGINS?.split(',')[0])}/#/promotions/affiliates`,
    });
  } catch {
    quiet();
  }
}

export async function mailPayoutDecided(payout: Payout): Promise<void> {
  try {
    const paid = payout.status === 'paid';
    await send([payout.email], {
      subject: paid ? `We sent you ${amount(payout)}` : 'About your payout request',
      lines: paid
        ? [`Your affiliate payout is on its way to your ${payout.bankName} account ending ${payout.accountNumber.slice(-4)}.`]
        : [`We could not pay out ${amount(payout)} this time, so your points are back in your account.`, ...(payout.note ? [payout.note] : [])],
      label: 'See your points',
      url: `${storefrontOrigin()}/affiliates`,
    });
  } catch {
    quiet();
  }
}
