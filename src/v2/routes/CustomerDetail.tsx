import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { Package, Users } from 'lucide-react';
import { shopApi } from '../../data/api-shop';
import { useAsync } from '../lib/useAsync';
import { humanise, money, orderTone, shortDate } from '../lib/format';
import { Card } from '../ui/Card';
import { Defs } from '../ui/Defs';
import { StoredImg } from '../ui/Img';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Loading, Stars } from '../ui/primitives';
import { ReviewCell } from './customers/ReviewCell';

export default function CustomerDetail() {
  const email = useParams().email ?? '';
  const { data, error, loading } = useAsync((signal) => shopApi.getCustomer(email, signal), [email]);
  const [askedAt, setAskedAt] = useState<number | null>(null);

  if (!data) {
    return (
      <div className="page">
        <PageHeader icon={<Users />} title={email} backTo="/customers" backLabel="Customers" />
        {loading ? <Loading what="this customer" /> : null}
        {error ? (
          <Banner tone="critical" title="Couldn’t load this customer">
            {error}
          </Banner>
        ) : null}
      </div>
    );
  }

  const { orders, reviews } = data;
  const buyer = { ...data.buyer, reviewAskedAt: askedAt ?? data.buyer.reviewAskedAt };
  const place = [buyer.city, buyer.region].filter(Boolean).join(', ');

  return (
    <div className="page">
      <PageHeader
        icon={<Users />}
        title={buyer.displayName || buyer.email}
        subtitle={`Customer since ${shortDate(buyer.firstOrderAt)}`}
        backTo="/customers"
        backLabel="Customers"
      />

      <div className="form2">
        <div className="form2__main">
          <Card title="Orders">
            <div className="cust__orders">
              {orders.map((order) => (
                <article key={order.id} className="cust__order">
                  <header className="cust__head">
                    <a className="idcell__title" href={`#/orders/${order.id}`}>
                      {order.orderNumber}
                    </a>
                    <Badge tone={orderTone(order.status)}>{humanise(order.status)}</Badge>
                    <span className="muted">{shortDate(order.placedAt)}</span>
                    <strong className="num cust__total">{money(order.grandTotal, order.currency)}</strong>
                  </header>
                  <ul className="cust__lines">
                    {order.lines.map((line, i) => (
                      <li key={i} className="cust__line">
                        <span className="idcell__thumb" aria-hidden="true">
                          {line.imageId ? <StoredImg id={line.imageId} /> : <Package />}
                        </span>
                        <span className="idcell__text">
                          <span>{line.title}</span>
                          {line.options ? <span className="idcell__meta">{line.options}</span> : null}
                        </span>
                        <span className="num muted cust__total">× {line.qty}</span>
                      </li>
                    ))}
                  </ul>
                </article>
              ))}
            </div>
            {buyer.orderCount > orders.length ? (
              <p className="field__hint">Showing the newest {orders.length} of {buyer.orderCount}.</p>
            ) : null}
          </Card>
        </div>

        <div className="form2__side">
          <Card title="Summary">
            <Defs
              rows={[
                { label: 'Orders', value: buyer.orderCount },
                { label: 'Paid', value: buyer.paidCount },
                { label: 'Spent', value: money(buyer.totalSpent, buyer.currency), total: true },
              ]}
            />
          </Card>
          <Card title="Contact">
            <Defs
              rows={[
                { label: 'Email', value: <a href={`mailto:${buyer.email}`}>{buyer.email}</a> },
                ...(buyer.phone
                  ? [{ label: 'Phone', value: <a href={`tel:${buyer.phone}`}>{buyer.phone}</a> }]
                  : []),
                ...(place ? [{ label: 'Area', value: place }] : []),
                { label: 'Account', value: buyer.customerId ? 'Registered' : 'Guest' },
              ]}
            />
          </Card>
          <Card title="Reviews" action={<ReviewCell buyer={buyer} onAsked={setAskedAt} />}>
            {reviews.length === 0 ? (
              <p className="field__hint">No reviews from them yet.</p>
            ) : (
              <div className="cust__orders">
                {reviews.map((review) => (
                  <article key={review.id} className="cust__order">
                    <header className="cust__head">
                      <Stars value={review.rating} />
                      {review.status === 'approved' ? null : <Badge>{humanise(review.status)}</Badge>}
                      <span className="muted cust__total">{shortDate(review.createdAt)}</span>
                    </header>
                    <p className="cust__review">{review.body}</p>
                    <span className="idcell__meta">{review.productTitle ?? review.productSlug}</span>
                  </article>
                ))}
              </div>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
