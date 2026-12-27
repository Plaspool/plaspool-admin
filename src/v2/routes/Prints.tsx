import { Suspense, lazy, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Box, Download } from 'lucide-react';
import { printsApi, type PrintJob, type PrintStage } from '../../data/api-prints';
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
import { Modal } from '../ui/Modal';
import type { ModelSize } from '../ui/ModelViewer';
import { Badge, Banner, Button, ButtonLink, EmptyState, type BadgeTone } from '../ui/primitives';
import { useToast } from '../ui/Toast';

const ModelViewer = lazy(() => import('../ui/ModelViewer'));

const STAGE: Record<PrintStage, { label: string; tone: BadgeTone }> = {
  awaiting_file: { label: 'Waiting for file', tone: 'neutral' },
  submitted: { label: 'Needs a price', tone: 'warn' },
  quoted: { label: 'Price sent', tone: 'info' },
  paid: { label: 'Paid', tone: 'warn' },
  printing: { label: 'Printing', tone: 'info' },
  done: { label: 'Ready to ship', tone: 'warn' },
  shipped: { label: 'Shipped', tone: 'ok' },
  delivered: { label: 'Delivered', tone: 'ok' },
  declined: { label: 'Declined', tone: 'critical' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

type Queue = 'submitted' | 'quoted' | 'paid' | 'printing' | 'done' | 'shipped' | 'all';
const QUEUES: Queue[] = ['submitted', 'quoted', 'paid', 'printing', 'done', 'shipped', 'all'];
const inQueue = (queue: Queue) => (print: PrintJob) =>
  queue === 'all' || print.stage === queue || (queue === 'shipped' && print.stage === 'delivered');

function StageBadge({ print }: { print: PrintJob }) {
  const { label, tone } = STAGE[print.stage];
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
  { key: 'status', header: 'Status', render: (p) => <StageBadge print={p} /> },
  { key: 'price', header: 'Price', numeric: true, render: (p) => (p.quoteAmount === null ? '' : money(p.quoteAmount, 'NGN')) },
  { key: 'needed', header: 'Needed by', render: (p) => p.spec.neededBy ?? '' },
  { key: 'created', header: 'Asked', render: (p) => shortDate(p.createdAt) },
];

export function Prints() {
  const { data, error, loading, reload } = useAsync((signal) => printsApi.list(signal), []);
  const [picked, setPicked] = useState<Queue | null>(null);
  const items = data?.items ?? [];
  /* Opens on the first queue with work in it. */
  const queue = picked ?? QUEUES.find((q) => q !== 'quoted' && q !== 'shipped' && items.some(inQueue(q))) ?? 'all';
  const rows = items.filter(inQueue(queue));

  return (
    <div className="page">
      <PageHeader
        icon={<Box />}
        title="3D prints"
        subtitle="Price, print and ship what customers asked for."
        actions={
          <ButtonLink size="lg" to="/settings/prints">
            Settings
          </ButtonLink>
        }
      />
      {error ? (
        <Banner tone="critical" title="Couldn’t load the prints" action={<Button onClick={reload}>Try again</Button>}>
          Check your connection.
        </Banner>
      ) : (
        <DataTable
          caption="3D print requests"
          columns={COLUMNS}
          /* Work queues run oldest first, so nobody waits behind a newer job. */
          rows={queue === 'all' || queue === 'shipped' ? rows : [...rows].reverse()}
          rowKey={(p) => p.id}
          hrefFor={(p) => `/prints/${p.id}`}
          loading={loading}
          tabs={{
            value: queue,
            onChange: setPicked,
            tabs: QUEUES.map((q) => {
              const label = q === 'all' ? 'All' : STAGE[q].label;
              const count = items.filter(inQueue(q)).length;
              return { value: q, label: count > 0 && q !== 'all' ? `${label} (${count})` : label };
            }),
          }}
          failed={Boolean(error)}
          empty={
            <EmptyState
              icon={<Box />}
              title={queue === 'all' ? 'No print requests yet' : 'Nothing here'}
              body={queue === 'all' ? 'They land here when a customer asks for one.' : 'Jobs move here as they progress.'}
            />
          }
        />
      )}
    </div>
  );
}

/* Grams per cubic centimetre. */
const DENSITY: Record<string, number> = { PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21 };
const MAX_PREVIEW_BYTES = 60 * 1024 * 1024;

function ModelCard({ print }: { print: PrintJob }) {
  const [size, setSize] = useState<ModelSize | null>(null);
  const name = print.fileName ?? '';
  if (!print.hasFile || !/\.(stl|3mf|obj)$/i.test(name) || (print.fileSize ?? 0) > MAX_PREVIEW_BYTES) return null;
  const density = DENSITY[print.spec.material.toUpperCase()] ?? 1.24;
  return (
    <Card title="Preview">
      <Suspense fallback={<div className="model3d" />}>
        <ModelViewer key={print.id} name={name} load={() => printsApi.model(print.id)} onSize={setSize} />
      </Suspense>
      {size ? (
        <Defs
          rows={[
            { label: 'Model size, read as mm', value: [size.x, size.y, size.z].map((n) => n.toFixed(1)).join(' x ') },
            { label: 'Weight if solid, each', value: `${Math.round(size.volume * density)} g` },
          ]}
        />
      ) : null}
    </Card>
  );
}

function StaffNote({ print }: { print: PrintJob }) {
  const toast = useToast();
  const [saved, setSaved] = useState(print.staffNote);
  const [note, setNote] = useState(print.staffNote);
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      await printsApi.saveNote(print.id, note.trim());
      setSaved(note);
      toast.show('Note saved');
    } catch {
      toast.show('Couldn’t save the note. Try again.', 'critical');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Team note">
      <TextArea
        label="Only your team sees this"
        rows={3}
        value={note}
        maxLength={4000}
        placeholder="Printer, filament used, settings"
        onChange={(e) => setNote(e.target.value)}
      />
      {note !== saved ? (
        <Button busy={busy} onClick={() => void save()}>
          Save note
        </Button>
      ) : null}
    </Card>
  );
}

function DeclineModal({ print, onClose, onDone }: { print: PrintJob; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  async function decline() {
    setBusy(true);
    try {
      await printsApi.move(print.id, 'declined', note.trim());
      onDone();
    } catch {
      toast.show('Couldn’t decline this print. Reload and try again.', 'critical');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Decline ${print.spec.name}?`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="primary" busy={busy} onClick={() => void decline()}>
            Decline and email them
          </Button>
        </>
      }
    >
      <TextArea
        label="Why (the customer sees this)"
        rows={3}
        value={note}
        maxLength={1000}
        placeholder="The walls are too thin to print."
        onChange={(e) => setNote(e.target.value)}
      />
    </Modal>
  );
}

function QuoteCard({ print, onDone }: { print: PrintJob; onDone: () => void }) {
  const toast = useToast();
  const [price, setPrice] = useState(print.quoteAmount === null ? '' : String(print.quoteAmount / 100));
  const [weight, setWeight] = useState(print.quoteWeight === null ? '' : String(print.quoteWeight));
  const [days, setDays] = useState(print.leadDays === null ? '' : String(print.leadDays));
  const [note, setNote] = useState(print.quoteNote ?? '');
  const [error, setError] = useState<{ price?: string; weight?: string; days?: string }>({});
  const [busy, setBusy] = useState(false);

  async function send() {
    const parsed = parseMajor(price, 'NGN');
    const grams = Number(weight);
    const lead = days.trim() === '' ? null : Number(days);
    const next = {
      ...(parsed.ok && parsed.minor >= 100 ? {} : { price: 'Enter a price.' }),
      ...(Number.isInteger(grams) && grams > 0 && grams <= 100_000 ? {} : { weight: 'Enter the weight in whole grams.' }),
      ...(lead === null || (Number.isInteger(lead) && lead > 0 && lead <= 180) ? {} : { days: 'Enter whole days, up to 180.' }),
    };
    setError(next);
    if (!parsed.ok || Object.keys(next).length > 0) return;
    setBusy(true);
    try {
      await printsApi.quote(print.id, {
        amountMinor: parsed.minor,
        weightGrams: grams,
        ...(lead === null ? {} : { leadDays: lead }),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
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
        hint="For the whole job. Delivery and discounts are worked out when they pay."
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
      <AffixField
        label="Ready in (optional)"
        suffix="days"
        inputMode="numeric"
        value={days}
        error={error.days}
        hint="Counted from payment."
        onChange={(e) => setDays(e.target.value)}
      />
      <TextArea label="Note to the customer" rows={2} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
      <Button tone="primary" size="lg" busy={busy} data-spotlight="print-send" onClick={() => void send()}>
        Send price
      </Button>
    </Card>
  );
}

const sizeText = (bytes: number | null) => (bytes === null ? '' : bytes < 1024 * 1024 ? ` (${Math.ceil(bytes / 1024)} KB)` : ` (${(bytes / 1024 / 1024).toFixed(1)} MB)`);

export function PrintDetail() {
  const { id = '' } = useParams();
  const toast = useToast();
  const { data, error, reload } = useAsync((signal) => printsApi.get(id, signal), [id]);
  const session = getSession();
  const role = 'user' in session ? session.user?.role : undefined;
  const [declining, setDeclining] = useState(false);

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
  const open = !paid && ['awaiting_file', 'submitted', 'quoted'].includes(print.status);
  const canPrice = !paid && (print.status === 'submitted' || print.status === 'quoted');

  async function move(status: 'printing' | 'done') {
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
        titleBadge={<StageBadge print={print} />}
        subtitle={`${print.reference} · ${dateTime(print.createdAt)}`}
        backTo="/prints"
        backLabel="3D prints"
        actions={
          <>
            {open ? (
              <Button size="lg" onClick={() => setDeclining(true)}>
                Decline
              </Button>
            ) : null}
            {print.stage === 'paid' ? (
              <Button tone="primary" size="lg" onClick={() => void move('printing')}>
                Start printing
              </Button>
            ) : null}
            {print.stage === 'printing' ? (
              <Button tone="primary" size="lg" onClick={() => void move('done')}>
                Ready to ship
              </Button>
            ) : null}
            {print.stage === 'done' && print.orderId ? (
              <ButtonLink tone="primary" size="lg" to={`/orders/${print.orderId}`}>
                Ship the order
              </ButtonLink>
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
          <ModelCard print={print} />
          {canPrice && role && isAdminRole(role) ? <QuoteCard key={print.quoteAmount} print={print} onDone={reload} /> : null}
        </div>
        <div className="form2__side">
          <Card title="Customer">
            <Defs
              rows={[
                { label: 'Email', value: print.customerEmail ?? 'None' },
                { label: 'Deliver to', value: shortAddress(print.address) },
                ...(print.quoteAmount === null ? [] : [{ label: 'Price', value: money(print.quoteAmount, 'NGN') }]),
                ...(print.orderNumber ? [{ label: 'Order', value: <Link to={`/orders/${print.orderId}`}>{print.orderNumber}</Link> }] : []),
              ]}
            />
          </Card>
          <StaffNote key={print.id} print={print} />
        </div>
      </div>
      {declining ? (
        <DeclineModal
          print={print}
          onClose={() => setDeclining(false)}
          onDone={() => {
            setDeclining(false);
            reload();
          }}
        />
      ) : null}
    </div>
  );
}
