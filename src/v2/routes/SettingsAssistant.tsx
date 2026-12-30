import { useCallback, useState } from 'react';
import { Check, Copy, ExternalLink, Plus } from 'lucide-react';
import { apiFetch } from '../../data/api';
import { assistantApps, assistantIdFor, type AssistantApp } from '../lib/assistants';
import { shortDate } from '../lib/format';
import { useAsync } from '../lib/useAsync';
import { Card } from '../ui/Card';
import { McpMark } from '../ui/McpMark';
import { Modal } from '../ui/Modal';
import { PageHeader } from '../ui/Page';
import { Checkbox } from '../ui/Field';
import { Banner, Button } from '../ui/primitives';
import { useToast } from '../ui/Toast';

interface Connection {
  clientId: string;
  name: string;
  connectedAt: number;
}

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

  if (!error && list.length === 0) return null;

  return (
    <Card title="Connected">
      {error ? (
        <Banner tone="critical" title="Couldn’t load your connections" action={<Button onClick={reload}>Try again</Button>}>
          Check your connection.
        </Banner>
      ) : (
        list.map((connection) => (
          <div key={connection.clientId} className="mcp__conn">
            <img src={`/assistants/${assistantIdFor(connection.name)}.svg`} alt="" width={24} height={24} />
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

function Changes() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const { data, reload } = useAsync((signal) => apiFetch<{ fullWrite: boolean }>('/mcp-settings', { signal }), []);

  async function change(fullWrite: boolean) {
    setBusy(true);
    try {
      await apiFetch('/mcp-settings', { method: 'PUT', body: { fullWrite } });
      toast.show(fullWrite ? 'It can now make changes' : 'It now gives you a link instead');
      reload();
    } catch {
      toast.show('Couldn’t change that. Only an admin can.', 'critical');
    } finally {
      setBusy(false);
    }
  }

  if (!data) return null;
  return (
    <Card title="Making changes">
      <Checkbox
        label="Let it make changes itself"
        hint={
          data.fullWrite
            ? 'It can write and publish posts, change prices and codes, refund and delete. It asks you first every time.'
            : 'Now, it gives you a link that shows you where to press.'
        }
        checked={data.fullWrite}
        disabled={busy}
        onChange={(next) => void change(next)}
      />
    </Card>
  );
}

function SetupModal({ app, onClose }: { app: AssistantApp; onClose: () => void }) {
  return (
    <Modal
      title={`Connect ${app.name}`}
      onClose={onClose}
      footer={
        app.open ? (
          <a
            className="btn btn--primary btn--lg"
            href={app.open.href}
            {...(app.open.href.startsWith('https:') ? { target: '_blank', rel: 'noreferrer' } : {})}
          >
            {app.open.label}
            <ExternalLink aria-hidden="true" />
          </a>
        ) : undefined
      }
    >
      <div className="stack">
        {app.copy.map((c) => (
          <CopyRow key={c.label} label={c.label} text={c.text} />
        ))}
        <ol className="mcp__steps">
          {app.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </div>
    </Modal>
  );
}

export default function SettingsAssistant() {
  const apps = assistantApps('plaspool-admin', `${window.location.origin}/mcp`);
  const [picked, setPicked] = useState<string | null>(null);
  const close = useCallback(() => setPicked(null), []);
  const app = apps.find((a) => a.id === picked);

  return (
    <div className="page">
      <PageHeader
        icon={<McpMark />}
        title="AI assistant"
        backTo="/settings"
        backLabel="Settings"
        subtitle="Ask about orders and stock from the assistant you already use. You approve anything that moves money."
      />
      <Connections />
      <Changes />
      <Card>
        <div className="mcp__apps">
          {apps.map((a) => (
            <button key={a.id} type="button" className="mcp__app" onClick={() => setPicked(a.id)}>
              <img src={`/assistants/${a.id}.svg`} alt="" width={24} height={24} />
              <span className="pick__title">{a.name}</span>
              <Plus aria-hidden="true" />
            </button>
          ))}
        </div>
      </Card>
      {app ? <SetupModal app={app} onClose={close} /> : null}
    </div>
  );
}
