import { useState } from 'react';
import { Box } from 'lucide-react';
import { printsApi, type PrintSettings } from '../../data/api-prints';
import { getSession } from '../../data/session';
import { isAdminRole } from '../../../shared/roles';
import { useAsync } from '../lib/useAsync';
import { Card } from '../ui/Card';
import { AffixField, TextField, Toggle } from '../ui/Field';
import { PageHeader } from '../ui/Page';
import { Banner, Button, Loading } from '../ui/primitives';
import { SaveBar } from '../ui/SaveBar';
import { useToast } from '../ui/Toast';

const draftOf = (s: PrintSettings) => ({
  enabled: s.enabled,
  maxFileMb: String(s.maxFileMb),
  materials: s.materials.join(', '),
  turnaround: s.turnaround,
});

function Form({ initial }: { initial: PrintSettings }) {
  const toast = useToast();
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(() => draftOf(initial));
  const [saving, setSaving] = useState(false);
  const patch = (next: Partial<typeof draft>) => setDraft((was) => ({ ...was, ...next }));

  const mb = Number(draft.maxFileMb);
  const mbError = Number.isInteger(mb) && mb >= 1 && mb <= 95 ? undefined : 'Enter 1 to 95.';
  const materials = [...new Set(draft.materials.split(',').map((m) => m.trim()).filter(Boolean))];
  const materialsError = materials.length === 0 ? 'Add at least one.' : undefined;

  async function save() {
    setSaving(true);
    try {
      const { settings } = await printsApi.saveSettings({
        enabled: draft.enabled,
        maxFileMb: mb,
        materials,
        turnaround: draft.turnaround.trim(),
        revision: saved.revision,
      });
      setSaved(settings);
      setDraft(draftOf(settings));
      toast.show('Saved');
    } catch {
      toast.show('Couldn’t save. Reload and try again.', 'critical');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Card title="Taking requests">
        <Toggle label="Customers can ask for a 3D print" checked={draft.enabled} onChange={(enabled) => patch({ enabled })} />
        <p className="field__hint">Off stops new requests only. Jobs already in the queue carry on.</p>
      </Card>
      <Card title="What you accept">
        <TextField
          label="Materials"
          value={draft.materials}
          error={materialsError}
          hint="Separate them with commas. Customers can also pick “Not sure”."
          onChange={(e) => patch({ materials: e.target.value })}
        />
        <AffixField
          label="Largest file"
          suffix="MB"
          inputMode="numeric"
          value={draft.maxFileMb}
          error={mbError}
          hint="Up to 95."
          onChange={(e) => patch({ maxFileMb: e.target.value })}
        />
        <TextField
          label="How long it takes (optional)"
          value={draft.turnaround}
          maxLength={120}
          placeholder="Usually ready in 3 to 5 days"
          hint="Shown on the shop’s 3D printing page."
          onChange={(e) => patch({ turnaround: e.target.value })}
        />
      </Card>
      <SaveBar
        when={JSON.stringify(draft) !== JSON.stringify(draftOf(saved))}
        saving={saving}
        disabled={Boolean(mbError || materialsError)}
        onDiscard={() => setDraft(draftOf(saved))}
        onSave={() => void save()}
      />
    </>
  );
}

export function SettingsPrints() {
  const { data, error, reload } = useAsync((signal) => printsApi.settings(signal), []);
  const session = getSession();
  const role = 'user' in session ? session.user?.role : undefined;
  return (
    <div className="page page--narrow">
      <PageHeader icon={<Box />} title="3D printing" subtitle="Turn requests on or off and set your limits." backTo="/settings" backLabel="Settings" />
      {error ? (
        <Banner tone="critical" title="Couldn’t load these settings" action={<Button onClick={reload}>Try again</Button>}>
          Check your connection.
        </Banner>
      ) : !data ? (
        <Loading what="settings" />
      ) : role && isAdminRole(role) ? (
        <Form initial={data.settings} />
      ) : (
        <Banner tone="info" title="You can’t change these">Ask the owner or a developer.</Banner>
      )}
    </div>
  );
}
