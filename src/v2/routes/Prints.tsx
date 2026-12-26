import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { Box, Download } from 'lucide-react';
import { printsApi, type PrintJob, type PrintStatus } from '../../data/api-prints';
import { parseMajor } from '../../data/api-shop';
import { getSession } from '../../data/session';
import { isAdminRole } from '../../../shared/roles';
import { useAsync } from '../lib/useAsync';
import { dateTime, money, shortAddress, shortDate } from '../lib/format';
import { Card } from '../ui/Card';
import { DataTable, IdCell, type Column } from '../ui/DataTable';
import { Defs } from '../ui/Defs';
import { AffixField, MoneyField, TextArea } from '../ui/Field';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Button, EmptyState, type BadgeTone } from '../ui/primitives';
import { useToast } from '../ui/Toast';

const STATUS: Record<PrintStatus, { label: string; tone: BadgeTone }> = {
  awaiting_file: { label: 'Waiting for file', tone: 'neutral' },
  submitted: { label: 'Needs a price', tone: 'warn' },
  quoted: { label: 'Price sent', tone: 'info' },
  printing: { label: 'Printing', tone: 'info' },
  done: { label: 'Done', tone: 'ok' },
  declined: { label: 'Declined', tone: 'critical' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

function StatusBadge({ print }: { print: PrintJob }) {
  const paid = print.status === 'quoted' && print.orderNumber !== null;
  const { label, tone } = paid ? { label: 'Paid', tone: 'ok' as const } : STATUS[print.status];
  return <Badge tone={tone}>{label}</Badge>;
}

const COLUMNS: Column<PrintJob>[] = [
  {
    key: 'job',
    header: 'Job',
    primary: true,
    render: (p) => <IdCell title={p.spec.name} href={`/prints/${p.id}`} meta={p.reference} />,
  },
  { key: 'spec', header: 'Print', render: (p) => `${p.spec.quantity} x ${p.spec.colour} ${p.spec.material}` },
  { key: 'customer', header: 'Customer', render: (p) => p.customerEmail ?? 'No email' },
  { key: 'status', header: 'Status', render: (p) => <StatusBadge print={p} /> },
  { key: 'price', header: 'Price', numeric: true, render: (p) => (p.quoteAmount === null ? '' : money(p.quoteAmount, 'NGN')) },
  { key: 'created', header: 'Asked', render: (p) => shortDate(p.createdAt) },
];

export function Prints() {
  const { data, error, loading, reload } = useAsync((signal) => printsApi.list(signal), []);
  return (
    <div className="page">
      <PageHeader icon={<Box />} title="3D prints" subtitle="Custom prints customers asked for." />
      {error ? (
        <Banner tone="critical" title="Couldn’t load the prints" action={<Button onClick={reload}>Try again</Button>}>
          Check your connection.
        </Banner>
      ) : (
        <DataTable
          caption="3D print requests"
          columns={COLUMNS}
          rows={data?.items ?? []}
          rowKey={(p) => p.id}
          hrefFor={(p) => `/prints/${p.id}`}
          loading={loading}
          empty={<EmptyState icon={<Box />} title="No print requests yet" body="They land here when a customer asks for one." />}
        />
      )}
    </div>
  );
}

function QuoteCard({ print, onDone }: { print: PrintJob; onDone: () => void }) {
  const toast = useToast();
  const [price, setPrice] = useState(print.quoteAmount === null ? '' : String(print.quoteAmount / 100));
  const [weight, setWeight] = useState('');
  const [note, setNote] = useState(print.quoteNote ?? '');
  const [error, setError] = useState<{ price?: string; weight?: string }>({});
  const [busy, setBusy] = useState(false);

  async function send() {
    const parsed = parseMajor(price, 'NGN');
    const grams = Number(weight);
    const next = {
      ...(parsed.ok && parsed.minor >= 100 ? {} : { price: 'Enter a price.' }),
      ...(Number.isInteger(grams) && grams > 0 && grams <= 100_000 ? {} : { weight: 'Enter the weight in whole grams.' }),
    };
    setError(next);
    if (!parsed.ok || Object.keys(next).length > 0) return;
    setBusy(true);
    try {
      await printsApi.quote(print.id, { amountMinor: parsed.minor, weightGrams: grams, ...(note.trim() ? { note: note.trim() } : {}) });
      toast.show('Price sent');
      onDone();
    } catch {
      toast.show('Couldn’t send the price. Reload and try again.', 'critical');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={print.status === 'quoted' ? 'Change the price' : 'Price this job'}>
      <MoneyField
        label="Price"
        currency="NGN"
        value={price}
        error={error.price}
        hint="For the whole job. Delivery is added at checkout."
        data-spotlight="print-price"
        onChange={(e) => setPrice(e.target.value)}
      />
      <AffixField
        label="Packed weight"
        suffix="g"
        inputMode="numeric"
        value={weight}
        error={error.weight}
        hint="Sets the delivery fee."
        data-spotlight="print-weight"
        onChange={(e) => setWeight(e.target.value)}
      />
      <TextArea label="Note to the customer" rows={2} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
      <Button tone="primary" size="lg" busy={busy} data-spotlight="print-send" onClick={() => void send()}>
        Send price
      </Button>
    </Card>
  );
}

const sizeText = (bytes: number | null) => (bytes === null ? '' : ` (${(bytes / 1024 / 1024).toFixed(1)} MB)`);

export function PrintDetail() {
  const { id = '' } = useParams();
  const toast = useToast();
  const { data, error, reload } = useAsync((signal) => printsApi.get(id, signal), [id]);
  const session = getSession();
  const role = 'user' in session ? session.user?.role : undefined;

  if (error) {
    return (
      <div className="page">
        <PageHeader icon={<Box />} title="3D print" backTo="/prints" backLabel="3D prints" />
        <Banner tone="critical" title="Couldn’t load this print" action={<Button onClick={reload}>Try again</Button>}>
          Check your connection.
        </Banner>
      </div>
    );
  }
  if (!data) return null;

  const { print, downloadUrl } = data;
  const { spec } = print;
  const paid = print.orderNumber !== null;
  const canPrice = !paid && (print.status === 'submitted' || print.status === 'quoted');

  async function move(status: 'printing' | 'done' | 'declined') {
    try {
      await printsApi.move(print.id, status);
      reload();
    } catch {
      toast.show('Couldn’t update this print. Reload and try again.', 'critical');
    }
  }

  return (
    <div className="page">
      <PageHeader
        icon={<Box />}
        title={spec.name}
        titleBadge={<StatusBadge print={print} />}
        subtitle={`${print.reference} · ${dateTime(print.createdAt)}`}
        backTo="/prints"
        backLabel="3D prints"
        actions={
          <>
            {!paid && ['awaiting_file', 'submitted', 'quoted'].includes(print.status) ? (
              <Button size="lg" onClick={() => void move('declined')}>
                Decline
              </Button>
            ) : null}
            {paid && print.status === 'quoted' ? (
              <Button tone="primary" size="lg" onClick={() => void move('printing')}>
                Start printing
              </Button>
            ) : null}
            {print.status === 'printing' ? (
              <Button tone="primary" size="lg" onClick={() => void move('done')}>
                Mark done
              </Button>
            ) : null}
          </>
        }
      />
      <div className="form2">
        <div className="form2__main">
          <div data-spotlight="print-files">
            <Card title="The job">
              <Defs
                rows={[
                  {
                    label: 'Model',
                    value: downloadUrl ? (
                      <a href={downloadUrl}>
                        <Download aria-hidden="true" size={14} /> {print.fileName}
                        {sizeText(print.fileSize)}
                      </a>
                    ) : spec.modelUrl ? (
                      <a href={spec.modelUrl} target="_blank" rel="noreferrer noopener">
                        {spec.modelUrl}
                      </a>
                    ) : (
                      'Not uploaded yet'
                    ),
                  },
                  { label: 'Quantity', value: spec.quantity },
                  { label: 'Material', value: `${spec.colour} ${spec.material}` },
                  { label: 'Size', value: spec.size },
                  { label: 'Strength', value: spec.strength },
                  { label: 'Finish', value: spec.quality },
                  ...(spec.purpose ? [{ label: 'Used for', value: spec.purpose }] : []),
                  ...(spec.neededBy ? [{ label: 'Needed by', value: spec.neededBy }] : []),
                  ...(spec.notes ? [{ label: 'Notes', value: spec.notes }] : []),
                ]}
              />
            </Card>
          </div>
          {canPrice && role && isAdminRole(role) ? <QuoteCard key={print.quoteAmount} print={print} onDone={reload} /> : null}
        </div>
        <div className="form2__side">
          <Card title="Customer">
            <Defs
              rows={[
                { label: 'Email', value: print.customerEmail ?? 'None' },
                { label: 'Deliver to', value: shortAddress(print.address) },
                ...(print.quoteAmount === null ? [] : [{ label: 'Price', value: money(print.quoteAmount, 'NGN') }]),
                ...(print.orderNumber ? [{ label: 'Order', value: print.orderNumber }] : []),
              ]}
            />
          </Card>
        </div>
      </div>
    </div>
  );
}
