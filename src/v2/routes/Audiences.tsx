import { useCallback, useEffect, useMemo, useState } from 'react';
import { MoreHorizontal, Plus, Users } from 'lucide-react';
import {
  marketingApi,
  type Audience,
  type AudienceKind,
} from '../../data/api-marketing';
import { ApiError } from '../../data/errors';
import { KIND_COPY, KIND_OPTIONS } from '../../routes/marketing/audience-kinds';
import { everyoneWords, launchApi, peopleWords, reachWords, type AudienceReach } from '../data/launch';
import { shortDate } from '../lib/format';
import { useAsync } from '../lib/useAsync';
import { PageHeader } from '../ui/Page';
import { Banner, Button, EmptyState } from '../ui/primitives';
import { DataTable, IdCell, type Column } from '../ui/DataTable';
import { SelectField, TextArea, TextField } from '../ui/Field';
import { MenuItem, MenuSeparator, Menu } from '../ui/Menu';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function splitMembers(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function usedBy(a: Audience): string {
  const bits = [
    a.promotionCount > 0 ? `${a.promotionCount} promotion${a.promotionCount === 1 ? '' : 's'}` : '',
    a.bannerCount > 0 ? `${a.bannerCount} banner${a.bannerCount === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return bits.join(', ') || 'Nothing yet';
}

export default function Audiences() {
  const toast = useToast();
  const [counted, setCounted] = useState(0);
  const reach = useAsync((signal) => launchApi.reach(signal), [counted]).data ?? null;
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
          ? 'A promotion or banner still uses this audience. Change that first.'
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
      header: 'Audience',
      primary: true,
      render: (a) => (
        <IdCell
          thumb={<Users aria-hidden="true" />}
          title={a.name}
          meta={KIND_COPY[a.kind].help}
        />
      ),
    },
    {
      key: 'reach',
      mobile: 'keep',
      header: 'People',
      render: (a) => (
        <span className="reach">
          <Users aria-hidden="true" />
          {reachWords(a, reach) ?? 'Counting…'}
        </span>
      ),
    },
    {
      key: 'used',
      header: 'Used by',
      render: (a) => <span className="muted">{usedBy(a)}</span>,
    },
    {
      key: 'named',
      header: 'Emails added',
      numeric: true,
      render: (a) => <span className="num">{a.memberCount}</span>,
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
              <MoreHorizontal aria-hidden="true" />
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
                Edit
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
        subtitle="Groups of customers. Use them for promotions and popups."
        actions={
          <Button tone="primary" size="lg" onClick={() => setEditing('new')}>
            <Plus aria-hidden="true" />
            New audience
          </Button>
        }
      />

      {loadError ? (
        <Banner
          tone="critical"
          title="Couldn’t load audiences"
          action={<Button onClick={() => void load()}>Retry</Button>}
        >
          {loadError}
        </Banner>
      ) : null}

      <DataTable
        caption="Audiences"
        columns={columns}
        rows={shown}
        rowKey={(a) => a.id}
        onRowClick={(a) => setEditing(a)}
        loading={rows === null && !loadError}
        search={{ value: search, placeholder: 'Search audiences', onChange: setSearch }}
        failed={Boolean(loadError)}
        empty={
          <EmptyState
            icon={<Users />}
            title={search ? 'No audiences match' : 'No audiences yet'}
            body={
              search
                ? undefined
                : 'An audience is a group, like people who bought before. You can add emails to it too.'
            }
            actions={
              search ? (
                <Button onClick={() => setSearch('')}>Clear filter</Button>
              ) : (
                <Button tone="primary" onClick={() => setEditing('new')}>
                  <Plus aria-hidden="true" />
                  New audience
                </Button>
              )
            }
          />
        }
        footer={null}
      />

      {editing !== 'closed' ? (
        <AudienceModal
          audience={editing === 'new' ? null : editing}
          onClose={() => setEditing('closed')}
          reach={reach}
          onDone={(next) => {
            adopt(next);
            setCounted((n) => n + 1);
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
                Delete
              </Button>
            </>
          }
        >
          <div className="stack">
            <p>
              This can’t be undone. Your customers are not affected.
            </p>
            {removing.bannerCount + removing.promotionCount > 0 ? (
              <Banner tone="warn" title={`Used by ${usedBy(removing)}`}>
                Pick another audience there first.
              </Banner>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

function AudienceModal({
  audience,
  reach,
  onClose,
  onDone,
}: {
  audience: Audience | null;
  reach: AudienceReach | null;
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
        setLoadError(cause instanceof Error && cause.message ? cause.message : 'The audience didn’t load.');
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
      setError('Give the audience a name.');
      return;
    }
    if (trimmed.length > 120) {
      setError('Keep the name under 120 characters.');
      return;
    }
    if (listed.length > 500) {
      setError('You can add 500 emails at most.');
      return;
    }
    if (suspects.length > 0) {
      setError(`These are not emails: ${suspects.slice(0, 3).join(', ')}`);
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
      title={creating ? 'New audience' : `Edit “${audience.name}”`}
      onClose={onClose}
      wide
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="primary" busy={busy} onClick={() => void commit()}>
            {creating ? 'New audience' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="stack">
        {loadError ? <Banner tone="critical" title="Couldn’t load this audience">{loadError}</Banner> : null}
        <TextField
          label="Name"
          value={name}
          maxLength={120}
          placeholder="Repeat customers"
          autoFocus
          onChange={(e) => setName(e.target.value)}
        />
        <SelectField label="Who is in it" value={kind} onChange={(e) => setKind(e.target.value as AudienceKind)}>
          {KIND_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
              {reach?.kinds[o.value] === undefined ? '' : ` (${reach.kinds[o.value]!.toLocaleString('en-NG')})`}
            </option>
          ))}
        </SelectField>
        <span className="field__hint">{KIND_COPY[kind].help}</span>
        {reach ? (
          <span className="reach">
            <Users aria-hidden="true" />
            {kind === 'everyone' ? everyoneWords(reach.kinds.everyone) : peopleWords(reach.kinds[kind] ?? 0)}
          </span>
        ) : null}
        <TextArea
          label="Also include these emails (optional)"
          rows={5}
          value={members}
          spellCheck={false}
          hint={listed.length > 0 ? `${listed.length} of 500` : 'One per line.'}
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
