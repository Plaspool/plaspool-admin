import { useState } from 'react';
import { Check, Copy, ExternalLink, Eye, MousePointerClick, PenLine, Sparkles } from 'lucide-react';
import { apiFetch } from '../../data/api';
import { getSession } from '../../data/session';
import { isAdminRole } from '../../../shared/roles';
import { assistantApps } from '../lib/assistants';
import { shortDate } from '../lib/format';
import { useAsync } from '../lib/useAsync';
import { Card } from '../ui/Card';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Button } from '../ui/primitives';
import { useToast } from '../ui/Toast';

interface Connection {
  clientId: string;
  name: string;
  connectedAt: number;
}

const USES = [
  { icon: <Eye />, title: 'Ask about the store', body: 'Orders, stock, customers and sales, in plain words.' },
  { icon: <PenLine />, title: 'Get small jobs done', body: 'Tidy product wording and move 3D print jobs along.' },
  {
    icon: <MousePointerClick />,
    title: 'Be guided through money',
    body: 'Refunds, prices and discounts come back as a link that shows you what to press. You always press it.',
  },
];

function CopyRow({ label, text }: { label: string; text: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  return (
    <div className="mcp__copy">
      <div className="mcp__copytext">
        <span className="mcp__copylabel">{label}</span>
        <code>{text}</code>
      </div>
      <Button
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={() =>
          void navigator.clipboard.writeText(text).then(
            () => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 2000);
            },
            () => toast.show('Couldn’t copy. Select the text instead.', 'critical'),
          )
        }
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

function Connections() {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const { data, error, reload } = useAsync(
    (signal) => apiFetch<{ connections: Connection[] }>('/mcp-connections/admin', { signal }),
    [],
  );
  const list = data?.connections ?? [];

  async function disconnect(connection: Connection) {
    setBusy(connection.clientId);
    try {
      await apiFetch(`/mcp-connections/admin/${encodeURIComponent(connection.clientId)}`, { method: 'DELETE' });
      toast.show(`${connection.name} disconnected`);
      reload();
    } catch {
      toast.show('Couldn’t disconnect it. Try again.', 'critical');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card title="Connected to your account" action={list.length > 0 ? <Badge tone="ok">{list.length}</Badge> : undefined}>
      {error ? (
        <Banner tone="critical" title="Couldn’t load your connections" action={<Button onClick={reload}>Try again</Button>}>
          Check your connection.
        </Banner>
      ) : data && list.length === 0 ? (
        <p className="muted">Nothing yet. An app shows up here once you choose Allow.</p>
      ) : (
        list.map((connection) => (
          <div key={connection.clientId} className="mcp__conn">
            <div>
              <div className="pick__title">{connection.name}</div>
              <div className="muted">Connected {shortDate(connection.connectedAt)}</div>
            </div>
            <Button busy={busy === connection.clientId} onClick={() => void disconnect(connection)}>
              Disconnect
            </Button>
          </div>
        ))
      )}
    </Card>
  );
}

export default function SettingsAssistant() {
  const apps = assistantApps('plaspool-admin', `${window.location.origin}/mcp`);
  const [picked, setPicked] = useState(apps[0]!.id);
  const app = apps.find((a) => a.id === picked) ?? apps[0]!;
  const session = getSession();
  const role = 'user' in session ? session.user?.role : undefined;
  const examples = [
    'Which orders still need to be sent out?',
    'What is running low on stock?',
    ...(role && isAdminRole(role) ? ['Refund ₦2,000 on my latest order. The customer got the wrong colour.'] : []),
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<Sparkles />}
        title="AI assistant"
        backTo="/settings"
        backLabel="Settings"
        subtitle="Run the store by asking. Connect Claude, ChatGPT or another assistant once and it works from there."
      />

      <Card>
        <div className="mcp__uses">
          {USES.map((use) => (
            <div key={use.title} className="mcp__use">
              <span className="mcp__useicon" aria-hidden="true">
                {use.icon}
              </span>
              <h2 className="pick__title">{use.title}</h2>
              <p className="muted">{use.body}</p>
            </div>
          ))}
        </div>
      </Card>

      <Card title="Connect your assistant">
        <div className="mcp__apps" role="group" aria-label="Choose your app">
          {apps.map((a) => (
            <button
              key={a.id}
              type="button"
              className={a.id === app.id ? 'mcp__app is-on' : 'mcp__app'}
              aria-pressed={a.id === app.id}
              onClick={() => setPicked(a.id)}
            >
              <span className="pick__title">{a.name}</span>
              <span className="muted">{a.hint}</span>
            </button>
          ))}
        </div>
        <div className="stack">
          {app.snippets.map((s) => (
            <CopyRow key={`${app.id}-${s.label}`} label={s.label} text={s.text} />
          ))}
          <ol className="mcp__steps">
            {app.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          {app.open ? (
            <div>
              <a
                className="btn btn--primary btn--lg"
                href={app.open.href}
                {...(app.open.href.startsWith('https:') ? { target: '_blank', rel: 'noreferrer' } : {})}
              >
                {app.open.label}
                <ExternalLink aria-hidden="true" />
              </a>
            </div>
          ) : null}
        </div>
      </Card>

      <Card title="Then try asking">
        {examples.map((text) => (
          <CopyRow key={text} label="Example" text={text} />
        ))}
      </Card>

      <Connections />
    </div>
  );
}
