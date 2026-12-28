import { useState } from 'react';
import { Box, ChevronDown, Trash2 } from 'lucide-react';
import { printsApi, type PrintSettings } from '../../data/api-prints';
import { getSession } from '../../data/session';
import { isAdminRole } from '../../../shared/roles';
import { useAsync } from '../lib/useAsync';
import { Card } from '../ui/Card';
import { AffixField, Segmented, TextField, Toggle } from '../ui/Field';
import { PageHeader } from '../ui/Page';
import { Banner, Button, Loading } from '../ui/primitives';
import { SaveBar } from '../ui/SaveBar';
import { useToast } from '../ui/Toast';

type Material = PrintSettings['materials'][number];
type Colour = PrintSettings['colours'][number];
type Draft = Omit<PrintSettings, 'maxFileMb' | 'maxSize' | 'revision'> & { maxFileMb: string; maxSize: string[] };

const PAGE_HINT: Record<PrintSettings['page'], string> = {
  hidden: 'Off the shop completely: no page and no links. Jobs in the queue carry on.',
  open: 'Customers can see the page and ask for a print.',
  paused: 'Customers can see the page, but can’t send new requests. Jobs in the queue carry on.',
};
const SIDES = ['Length', 'Width', 'Height'];

const draftOf = ({ revision: _revision, ...s }: PrintSettings): Draft => ({
  ...s,
  maxFileMb: String(s.maxFileMb),
  maxSize: s.maxSize?.map(String) ?? ['', '', ''],
});
const swap = <T,>(list: T[], at: number, next: Partial<T>) => list.map((x, i) => (i === at ? { ...x, ...next } : x));
const taken = (list: { name: string }[], name: string) => list.some((x) => x.name.toLowerCase() === name.trim().toLowerCase());

function AddRow({ label, placeholder, list, swatch, onAdd }: {
  label: string;
  placeholder: string;
  list: { name: string }[];
  swatch?: boolean;
  onAdd: (name: string, hex: string) => void;
}) {
  const [name, setName] = useState('');
  const [hex, setHex] = useState('#241d52');
  const exists = taken(list, name);
  const add = () => {
    if (!name.trim() || exists) return;
    onAdd(name.trim(), hex);
    setName('');
  };
  return (
    <div className="stock-add">
      {swatch ? (
        <input type="color" aria-label="Shade" className="stock-add__shade" value={hex} onChange={(e) => setHex(e.target.value)} />
      ) : null}
      <TextField
        label={label}
        value={name}
        maxLength={swatch ? 60 : 40}
        placeholder={placeholder}
        error={exists ? 'Already on the list.' : undefined}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          add();
        }}
      />
      <Button onClick={add} disabled={!name.trim() || exists}>Add</Button>
    </div>
  );
}

function MaterialRow({ material, colours, onChange, onRemove }: {
  material: Material;
  colours: Colour[];
  onChange: (next: Partial<Material>) => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const offered = colours.filter((c) => c.on);
  const has = (name: string) => !material.without.includes(name);
  const count = offered.filter((c) => has(c.name)).length;
  return (
    <li className="stock-row">
      <div className="stock-row__main">
        <Toggle label={material.name} checked={material.on} onChange={(on) => onChange({ on })} />
        {material.on ? (
          <Button tone="plain" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
            {count === offered.length ? 'All colours' : `${count} of ${offered.length} colours`}
            <ChevronDown aria-hidden="true" className={open ? 'stock-turn is-open' : 'stock-turn'} />
          </Button>
        ) : (
          <Button tone="plain" iconOnly aria-label={`Remove ${material.name}`} onClick={onRemove}>
            <Trash2 aria-hidden="true" />
          </Button>
        )}
      </div>
      {material.on && open ? (
        <div className="stock-chips" role="group" aria-label={`Colours for ${material.name}`}>
          {offered.map((c) => (
            <button
              key={c.name}
              type="button"
              aria-pressed={has(c.name)}
              className="stock-chip"
              onClick={() =>
                onChange({ without: has(c.name) ? [...material.without, c.name] : material.without.filter((w) => w !== c.name) })
              }
            >
              <span className="stock-dot" style={{ background: c.hex }} aria-hidden="true" />
              {c.name}
            </button>
          ))}
        </div>
      ) : null}
    </li>
  );
}

function Form({ initial }: { initial: PrintSettings }) {
  const toast = useToast();
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(() => draftOf(initial));
  const [saving, setSaving] = useState(false);
  const patch = (next: Partial<Draft>) => setDraft((was) => ({ ...was, ...next }));
  const { materials, colours } = draft;

  const mb = Number(draft.maxFileMb);
  const mbError = Number.isInteger(mb) && mb >= 1 && mb <= 95 ? undefined : 'Enter 1 to 95.';
  const sides = draft.maxSize.map(Number);
  const noLimit = draft.maxSize.every((side) => side.trim() === '');
  const sizeError = noLimit || sides.every((n) => n >= 10 && n <= 3000) ? undefined : 'Fill in all three, 10 to 3000 mm.';
  const noMaterial = !draft.notSure && !materials.some((m) => m.on);
  const noColour = !draft.otherColours && !colours.some((c) => c.on);
  const nothing = draft.page === 'open' && (noMaterial || noColour);

  async function save() {
    setSaving(true);
    try {
      const { settings } = await printsApi.saveSettings({
        ...draft,
        turnaround: draft.turnaround.trim(),
        materials: materials.map((m) => ({ ...m, without: m.without.filter((w) => colours.some((c) => c.name === w)) })),
        maxFileMb: mb,
        maxSize: noLimit ? null : (sides as [number, number, number]),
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
      <Card title="3D printing page">
        <Segmented
          label="On the shop"
          value={draft.page}
          options={[
            { value: 'hidden', label: 'Hidden' },
            { value: 'open', label: 'Open' },
            { value: 'paused', label: 'Paused' },
          ]}
          hint={PAGE_HINT[draft.page]}
          onChange={(page) => patch({ page })}
        />
        {nothing ? (
          <Banner tone="critical" title={noMaterial ? 'Turn on at least one material' : 'Turn on at least one colour'}>
            Customers have nothing to pick.
          </Banner>
        ) : null}
      </Card>

      <Card title="Materials">
        <ul className="stock">
          {materials.map((material, i) => (
            <MaterialRow
              key={material.name}
              material={material}
              colours={colours}
              onChange={(next) => patch({ materials: swap(materials, i, next) })}
              onRemove={() => patch({ materials: materials.filter((_, at) => at !== i) })}
            />
          ))}
        </ul>
        <AddRow
          label="Add a material"
          placeholder="Silk PLA"
          list={materials}
          onAdd={(name) => patch({ materials: [...materials, { name, on: true, without: [] }] })}
        />
        <Toggle label="Let customers pick “Not sure”" checked={draft.notSure} onChange={(notSure) => patch({ notSure })} />
      </Card>

      <Card title="Colours">
        <ul className="stock stock--grid">
          {colours.map((colour, i) => (
            <li key={colour.name} className="stock-row">
              <div className="stock-row__main">
                <Toggle
                  label={
                    <span className="stock-name">
                      <span className="stock-dot" style={{ background: colour.hex }} aria-hidden="true" />
                      {colour.name}
                    </span>
                  }
                  checked={colour.on}
                  onChange={(on) => patch({ colours: swap(colours, i, { on }) })}
                />
                {colour.on ? null : (
                  <Button
                    tone="plain"
                    iconOnly
                    aria-label={`Remove ${colour.name}`}
                    onClick={() => patch({ colours: colours.filter((_, at) => at !== i) })}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
        <AddRow
          label="Add a colour"
          placeholder="Navy blue"
          list={colours}
          swatch
          onAdd={(name, hex) => patch({ colours: [...colours, { name, hex, on: true }] })}
        />
        <Toggle
          label="Let customers ask for a colour that isn’t listed"
          checked={draft.otherColours}
          onChange={(otherColours) => patch({ otherColours })}
        />
      </Card>

      <Card title="Limits">
        <div>
          <span className="field__label">Biggest print (optional)</span>
          <div className="stock-size">
            {SIDES.map((side, i) => (
              <AffixField
                key={side}
                label={side}
                suffix="mm"
                inputMode="numeric"
                value={draft.maxSize[i]}
                onChange={(e) => patch({ maxSize: draft.maxSize.map((was, at) => (at === i ? e.target.value : was)) })}
              />
            ))}
          </div>
          <p className={sizeError ? 'field__error' : 'field__hint'}>
            {sizeError ?? 'Bigger models can still be sent. We tell the customer it may be printed in parts.'}
          </p>
        </div>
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
          hint="Shown on the print form."
          onChange={(e) => patch({ turnaround: e.target.value })}
        />
      </Card>
      <SaveBar
        when={JSON.stringify(draft) !== JSON.stringify(draftOf(saved))}
        saving={saving}
        disabled={Boolean(mbError || sizeError || nothing)}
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
      <PageHeader icon={<Box />} title="3D printing" subtitle="Show or hide the page, and set what you have in stock." backTo="/settings" backLabel="Settings" />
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
