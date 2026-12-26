import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plug } from 'lucide-react';
import { apiFetch } from '../../data/api';
import { useAsync } from '../lib/useAsync';
import { Banner, Button } from '../ui/primitives';
import { Card } from '../ui/Card';
import { PageHeader } from '../ui/Page';

const FIELDS = [
  'client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource',
] as const;

/** Consent for an assistant that wants to connect to the admin MCP server. */
export default function Connect() {
  const [query] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const params = Object.fromEntries(FIELDS.flatMap((f) => (query.get(f) ? [[f, query.get(f)!]] : [])));
  const clientId = params.client_id ?? '';
  const client = useAsync(
    (signal) => apiFetch<{ name: string }>(`/oauth/admin/client/${encodeURIComponent(clientId)}`, { signal }),
    [clientId],
  );

  const framed = window.top !== window;
  let returnsTo = '';
  try {
    returnsTo = new URL(params.redirect_uri ?? '').host;
  } catch {
    /* The server refuses a bad address; there is just no name to show for it. */
  }

  async function answer(allow: boolean) {
    setBusy(true);
    setError(false);
    try {
      const { redirectTo } = await apiFetch<{ redirectTo: string }>('/mcp-consent/admin', {
        method: 'POST',
        body: { params, allow },
      });
      window.location.assign(redirectTo);
    } catch {
      setError(true);
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <PageHeader icon={<Plug />} title="Connect an assistant" />
      {framed || client.error || error ? (
        <Banner tone="critical" title="This request can’t be approved">
          Start the connection again from your assistant.
        </Banner>
      ) : null}
      {!framed && client.data ? (
        <Card title={`Let ${client.data.name} use this admin as you?`}>
          <p>It can read the store, edit product wording and move print jobs along.</p>
          <p>It can’t refund, change prices or create discounts. For those it gives you a guided link.</p>
          <p className="muted">Returns to {returnsTo}. Only allow this if you just started it. You can disconnect it in Settings, AI assistant.</p>
          <div className="row">
            <Button tone="primary" size="lg" busy={busy} onClick={() => void answer(true)}>
              Allow
            </Button>
            <Button size="lg" disabled={busy} onClick={() => void answer(false)}>
              Don’t allow
            </Button>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
