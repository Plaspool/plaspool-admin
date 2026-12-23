import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Users } from 'lucide-react';
import {
  marketingApi,
  type Audience,
  type AudienceKind,
} from '../../data/api-marketing';
import { ApiError } from '../../data/errors';
import { KIND_COPY, KIND_OPTIONS } from '../../routes/marketing/audience-kinds';
import { humanise, shortDate } from '../lib/format';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Button, EmptyState } from '../ui/primitives';
import { DataTable, IdCell, type Column } from '../ui/DataTable';
import { SelectField, TextArea, TextField } from '../ui/Field';
import { MenuItem, MenuSeparator, Menu } from '../ui/Menu';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';

/**
 * AUDIENCES — `/content/audiences`. The saved buckets a popup can be aimed at.
 *
 * A bucket is a RULE, and the named addresses are a handful added on top of it.
 * `memberCount` counts only the named ones, so a rule bucket that reaches every
 * signed-in customer reads `0` here. That is the one thing on this screen an
 * operator can get wrong and then aim a campaign at nobody, so every surface
 * that shows the number says which half it is.
 *
 * THE EDITOR LOADS THE LIST, NOT THE ROW. `listAudiences` omits `members` — a
 * list carrying every address in every bucket is a customer directory handed to
 * a browser — so opening a row fetches that row's detail.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function splitMembers(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

export default function Audiences() {
  const toast = useToast();
  const [rows, setRows] = useState<Audience[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<'closed' | 'new' | Audience>('closed');
  const [removing, setRemoving] = useState<Audience | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      setRows(await marketingApi.listAudiences(signal));
      setLoadError(null);
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      setLoadError(cause instanceof Error && cause.message ? cause.message : 'Something went wrong.');
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const adopt = (next: Audience) =>
    setRows((list) =>
      list === null
        ? list
        : list.some((a) => a.id === next.id)
          ? list.map((a) => (a.id === next.id ? next : a))
          : [...list, next].sort((x, y) => x.name.localeCompare(y.name)),
    );

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (rows ?? []).filter(
      (a) =>
        !q ||
        a.name.toLowerCase().includes(q) ||
        KIND_COPY[a.kind].label.toLowerCase().includes(q),
    );
  }, [rows, search]);

  async function remove(audience: Audience) {
    try {
      await marketingApi.deleteAudience(audience.id, audience.revision);
      setRows((list) => (list === null ? list : list.filter((a) => a.id !== audience.id)));
      setRemoving(null);
      toast.show(`“${audience.name}” deleted`);
    } catch (cause) {
      toast.show(
        cause instanceof ApiError && cause.status === 409
          ? 'Banners still aim at this bucket. Un-aim them first.'
          : cause instanceof Error && cause.message
            ? cause.message
            : 'Something went wrong.',
        'critical',
      );
      setRemoving(null);
      void load();
    }
  }

  const columns: Column<Audience>[] = [
    {
      key: 'audience',
      header: 'Bucket',
      primary: true,
      render: (a) => (
        <IdCell
          thumb={<Users aria-hidden="true" />}
          title={a.name}
          meta={`${KIND_COPY[a.kind].label} — ${KIND_COPY[a.kind].help}`}
        />
      ),
    },
    {
      key: 'kind',
      mobile: 'keep',
      header: 'Rule',
      label: 'Rule',
      tight: true,
      render: (a) => <Badge tone="info">{humanise(a.kind)}</Badge>,
    },
    {
      key: 'named',
      header: 'Named',
      label: 'Named',
      numeric: true,
      render: (a) => <span className="num">{a.memberCount}</span>,
    },
    {
      key: 'banners',
      header: 'Banners',
      label: 'Banners',
      numeric: true,
      render: (a) => <span className="num">{a.bannerCount}</span>,
    },
    {
      key: 'updated',
      header: 'Updated',
      label: 'Updated',
      render: (a) => <span className="muted">{shortDate(a.updatedAt)}</span>,
    },
    {
      key: 'act',
      pin: true,
      header: <span className="sr">Actions</span>,
      label: 'Actions',
      tight: true,
      render: (a) => (
        <Menu
          chrome="bare"
          buttonLabel={`Actions for ${a.name}`}
          label={
            <span className="btn btn--plain btn--icon" style={{ display: 'inline-grid', placeItems: 'center' }}>
              <Users aria-hidden="true" />
            </span>
          }
        >
          {(close) => (
            <>
              <MenuItem
                onSelect={() => {
                  close();
                  setEditing(a);
                }}
              >
                Edit bucket…
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                critical
                onSelect={() => {
                  close();
                  setRemoving(a);
                }}
              >
                Delete
              </MenuItem>
            </>
          )}
        </Menu>
      ),
    },
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<Users />}
        title="Audiences"
        subtitle="Saved buckets of shoppers. Only a popup can be aimed at one."
        actions={
          <Button tone="primary" size="lg" onClick={() => setEditing('new')}>
            <Plus aria-hidden="true" />
            Create bucket
          </Button>
        }
      />

      {loadError ? (
        <Banner
          tone="critical"
          title="Couldn’t load buckets"
          action={<Button onClick={() => void load()}>Retry</Button>}
        >
          {loadError}
        </Banner>
      ) : null}

      <DataTable
        caption="Audience buckets"
        columns={columns}
        rows={shown}
        rowKey={(a) => a.id}
        onRowClick={(a) => setEditing(a)}
        loading={rows === null && !loadError}
        search={{ value: search, placeholder: 'Filter buckets', onChange: setSearch }}
        empty={
          <EmptyState
            icon={<Users />}
            title={search ? 'No buckets match' : 'No buckets yet'}
            body={
              search
                ? undefined
                : 'A bucket is a rule — signed in, subscribed, has an open basket — plus any addresses you name on top of it.'
            }
            actions={
              search ? (
                <Button onClick={() => setSearch('')}>Clear filter</Button>
              ) : (
                <Button tone="primary" onClick={() => setEditing('new')}>
                  <Plus aria-hidden="true" />
                  Create bucket
                </Button>
              )
            }
          />
        }
        footer={null}
      />

      {editing !== 'closed' ? (
        <BucketModal
          audience={editing === 'new' ? null : editing}
          onClose={() => setEditing('closed')}
          onDone={(next) => {
            adopt(next);
            setEditing('closed');
          }}
        />
      ) : null}

      {removing !== null ? (
        <Modal
          title={`Delete “${removing.name}”?`}
          onClose={() => setRemoving(null)}
          footer={
            <>
              <Button onClick={() => setRemoving(null)}>Keep it</Button>
              <Button tone="critical" onClick={() => void remove(removing)}>
                Delete bucket
              </Button>
            </>
          }
        >
          <div className="stack">
            <p>
              The rule and any addresses named on it go with it. Banners that were aimed at it stay
              aimed at nothing.
            </p>
            {removing.bannerCount > 0 ? (
              <Banner tone="warn" title={`${removing.bannerCount} banner(s) aim at this bucket`}>
                Delete will be refused until each one is set back to Everyone or archived.
              </Banner>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

function BucketModal({
  audience,
  onClose,
  onDone,
}: {
  audience: Audience | null;
  onClose: () => void;
  onDone: (next: Audience) => void;
}) {
  const toast = useToast();
  const creating = audience === null;

  const [detail, setDetail] = useState<Audience | null>(audience);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState(audience?.name ?? '');
  const [kind, setKind] = useState<AudienceKind>(audience?.kind ?? 'everyone');
  const [members, setMembers] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (audience === null) return;
    let stale = false;
    marketingApi
      .getAudience(audience.id)
      .then((found) => {
        if (stale) return;
        setDetail(found);
        setMembers((found.members ?? []).join('\n'));
      })
      .catch((cause: unknown) => {
        if (stale) return;
        setLoadError(cause instanceof Error && cause.message ? cause.message : 'The bucket didn’t load.');
      });
    return () => {
      stale = true;
    };
  }, [audience]);

  const listed = splitMembers(members);
  const suspects = listed.filter((line) => !EMAIL_RE.test(line));

  async function commit() {
    setError(null);
    const trimmed = name.trim();
    if (trimmed === '') {
      setError('Give the bucket a name.');
      return;
    }
    if (trimmed.length > 120) {
      setError('A bucket name is at most 120 characters.');
      return;
    }
    if (listed.length > 500) {
      setError('Five hundred addresses is the most one bucket holds.');
      return;
    }
    if (suspects.length > 0) {
      setError(`These lines aren’t email addresses: ${suspects.slice(0, 3).join(', ')}`);
      return;
    }

    setBusy(true);
    try {
      if (creating || detail === null) {
        const created = await marketingApi.createAudience(
          listed.length === 0 ? { name: trimmed, kind } : { name: trimmed, kind, members: listed },
        );
        toast.show(`“${created.name}” created`);
        onDone(created);
      } else {
        // members is always sent: absent would leave the list alone, and an empty
        // box here genuinely means "remove everybody".
        const next = await marketingApi.patchAudience(detail.id, {
          expectedRevision: detail.revision,
          name: trimmed,
          kind,
          members: listed,
        });
        toast.show(`“${next.name}” saved`);
        onDone(next);
      }
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : 'Something went wrong.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={creating ? 'Create bucket' : `Edit “${audience.name}”`}
      onClose={onClose}
      wide
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="primary" busy={busy} onClick={() => void commit()}>
            {creating ? 'Create bucket' : 'Save bucket'}
          </Button>
        </>
      }
    >
      <div className="stack">
        {loadError ? <Banner tone="critical" title="Couldn’t load this bucket">{loadError}</Banner> : null}
        <TextField
          label="Name"
          value={name}
          maxLength={120}
          placeholder="Educators — not yet verified"
          autoFocus
          onChange={(e) => setName(e.target.value)}
        />
        <SelectField label="Who is in it" value={kind} onChange={(e) => setKind(e.target.value as AudienceKind)}>
          {KIND_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </SelectField>
        <span className="field__hint">{KIND_COPY[kind].help}</span>
        <TextArea
          label="Named addresses"
          rows={5}
          value={members}
          spellCheck={false}
          hint={`One per line, added on top of the rule. ${listed.length} entered, 500 is the most.`}
          onChange={(e) => setMembers((e.target as HTMLTextAreaElement).value)}
        />
        {error ? (
          <span className="field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </Modal>
  );
}
