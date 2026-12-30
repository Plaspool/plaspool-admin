import { button, esc, h1, p, shell } from '../../mail/brand';
import { resendMailer } from '../../mail/resend';
import { storefrontOrigin } from '../../shop/storefront-url';
import type { Db } from '../../db/client';
import { getPromotion } from './repo';
import type { Promotion, PromotionGrant } from './repo';

interface Letter {
  subject: string;
  lines: string[];
  label: string;
  path: string;
}

function approved(promotion: Promotion, email: string): Letter {
  const now = Date.now();
  const on =
    promotion.status === 'active' &&
    (promotion.startsAt === null || promotion.startsAt <= now) &&
    (promotion.endsAt === null || promotion.endsAt > now);
  if (promotion.purpose === 'affiliate') {
    return {
      subject: 'You are a PlaSpool affiliate',
      lines: ['Good news. We read your application and said yes.', `Sign in with ${email} to get your link and see your points.`],
      label: 'Get your link',
      path: '/affiliates',
    };
  }
  if (promotion.purpose === 'educator') {
    return {
      subject: 'You are approved for the educator discount',
      lines: [
        'Good news. We read your application and said yes.',
        on
          ? `Sign in with ${email} and your discount comes off at checkout. You do not need a code.`
          : `Your discount is not on just yet. Once it starts, sign in with ${email} and it comes off at checkout.`,
      ],
      label: on ? 'Start shopping' : 'See your discount',
      path: on ? '/store' : '/educators',
    };
  }
  return {
    subject: `You are in: ${promotion.name}`,
    lines: ['Good news. We read your application and said yes.', `Sign in with ${email} whenever you shop with us.`],
    label: 'Go to the shop',
    path: '/store',
  };
}

function declined(promotion: Promotion): Letter {
  const name = promotion.purpose === 'educator' ? 'the educator discount' : promotion.name;
  return {
    subject: `Your application for ${name}`,
    lines: [
      `Thank you for applying for ${name}. We read your application, and we cannot approve it right now.`,
      'If you think we missed something, send us a message and we will take another look.',
    ],
    label: 'Send us a message',
    path: '/contact',
  };
}

/** Never throws: the decision is already saved, and a failed email must not undo or hide it. */
export async function mailApplicant(db: Db, grant: PromotionGrant): Promise<void> {
  try {
    if (grant.status !== 'approved' && grant.status !== 'rejected') return;
    const promotion = await getPromotion(db, grant.promotionId);
    if (!promotion) return;
    const letter = grant.status === 'approved' ? approved(promotion, grant.customerEmail) : declined(promotion);
    const url = `${storefrontOrigin()}${letter.path}`;
    await resendMailer().send({
      to: grant.customerEmail,
      subject: letter.subject,
      text: [...letter.lines, `${letter.label}: ${url}`].join('\n\n'),
      html: shell({
        title: letter.subject,
        body: h1(letter.subject) + letter.lines.map((line) => p(esc(line))).join('') + button(letter.label, url),
      }),
    });
  } catch (cause: unknown) {
    console.error('[promotions] applicant email failed', cause instanceof Error ? cause.name : 'unknown');
  }
}
