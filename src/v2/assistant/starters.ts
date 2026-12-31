import { useLocation } from 'react-router-dom';
import { useCan } from '../ui/analytics';

/** Four things worth asking on this screen, and never one this role cannot open. */
export function useStarters(): string[] {
  const { pathname } = useLocation();
  const [analytics, products, orders, marketing, content] = [useCan('analytics'), useCan('products'), useCan('orders'), useCan('marketing'), useCan('content')];
  const at = (path: string) => pathname.startsWith(path);
  const here: (string | false)[] = at('/products/prd_')
    ? [products && 'Is anything missing on this product?', products && 'Show me how to change its price', analytics && 'How well does this product sell?']
    : at('/orders/ord_')
      ? [orders && 'Sum up this order', orders && 'Show me how to send it out']
      : at('/orders')
        ? [orders && 'Which orders are paid but not sent?', orders && 'Show me how to record a sale']
        : at('/products')
          ? [products && 'Which products have no cost price?', products && 'Show me how to add a product', analytics && 'What is running out of stock?']
          : at('/promotions/affiliates')
            ? [marketing && 'Explain how affiliates earn now', marketing && 'Give affiliates 10 points for every ₦10,000 spent']
          : at('/promotions')
            ? [marketing && 'Which promotions are on now?', marketing && 'Show me how to make a discount code', analytics && 'Are discounts hurting my profit?']
            : at('/content')
              ? [content && 'Which posts are still drafts?', content && 'Show me how to write a post']
              : at('/analytics')
                ? [analytics && 'How are sales doing this month?', analytics && 'What are my best sellers?', analytics && 'Are discounts hurting my profit?']
                : [analytics && 'How are sales doing this month?', products && 'What is out of stock?', marketing && 'Which discount codes are active?'];
  const more = [analytics && 'Which day sold the most?', products && 'Which reviews are waiting for me?', orders && 'What are my latest orders?'];
  return ['What should I fix in my shop?', ...[...here, ...more].filter((s): s is string => Boolean(s))].slice(0, 4);
}
