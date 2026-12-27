import { useEffect, useState } from 'react';
import { MessageCircleQuestion } from 'lucide-react';
import { analyticsApi, type HeardFrom, type SurveySettings } from '../../data/api-shop-analytics';
import { getSession } from '../../data/session';
import { isAdminRole } from '../../../shared/roles';
import { useAsync } from '../lib/useAsync';
import { shortDate } from '../lib/format';
import { BarList, DaysField, NoAnalytics, Tiles, naira, percent, periodWords, plural, useAnalyticsFilter, useCan } from '../ui/analytics';
import { Card, Disclosure } from '../ui/Card';
import { DataTable, type Column } from '../ui/DataTable';
import { TextArea, TextField, Toggle } from '../ui/Field';
import { PageHeader } from '../ui/Page';
import { Banner, Button, EmptyState, Loading } from '../ui/primitives';
import { useToast } from '../ui/Toast';

function Survey({ initial }: { initial: SurveySettings }) {
  const toast = useToast();
  const session = getSession();
  const role = 'user' in session ? session.user?.role : undefined;
  const mayEdit = role !== undefined && isAdminRole(role);
  const [saved, setSaved] = useState(initial);
  const [question, setQuestion] = useState(initial.question);
  const [options, setOptions] = useState(initial.options.join('\n'));
  const [saving, setSaving] = useState(false);
  useEffect(() => setSaved(initial), [initial]);

  const list = options.split('\n').map((o) => o.trim()).filter(Boolean);
  const names = list.map((o) => o.toLowerCase());
  const problem =
    list.length < 2 || list.length > 12
      ? 'Give 2 to 12 answers.'
      : list.some((o) => o.length > 40)
        ? 'Keep each answer under 40 letters.'
        : new Set(names).size !== names.length || names.includes('something else')
          ? 'Each answer must be different. “Something else” is added for you.'
          : undefined;

  async function save(next: Partial<SurveySettings>, done: string) {
    setSaving(true);
    try {
      const { settings } = await analyticsApi.saveSurvey({ ...saved, ...next });
      setSaved(settings);
      toast.show(done);
    } catch {
      toast.show('Couldn’t save. Reload and try again.', 'critical');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Card>
        <Toggle
          label="Ask buyers where they heard about you"
          checked={saved.enabled}
          disabled={!mayEdit || saving}
          onChange={(enabled) => void save({ enabled }, enabled ? 'Switched on' : 'Switched off')}
        />
        <p className="an__note">
          A one-tap pop-up right after paying, and a small card on the orders page. Each email answers once.
          {mayEdit ? '' : ' Only the owner or a developer can change this.'}
        </p>
      </Card>
      {mayEdit ? (
        <Disclosure title="Question and answers" summary={saved.question}>
          <TextField label="Question" value={question} maxLength={120} onChange={(e) => setQuestion(e.target.value)} />
          <TextArea
            label="Answers, one per line"
            rows={9}
            value={options}
            error={problem}
            hint="“Something else” is always added at the end."
            onChange={(e) => setOptions((e.target as unknown as HTMLTextAreaElement).value)}
          />
          <div>
            <Button
              tone="primary"
              disabled={saving || Boolean(problem) || !question.trim()}
              onClick={() => void save({ question: question.trim(), options: list }, 'Saved')}
            >
              Save
            </Button>
          </div>
        </Disclosure>
      ) : null}
    </>
  );
}

type Answer = HeardFrom['latest'][number];

export default function AnalyticsHeardFrom() {
  const allowed = useCan('analytics');
  const state = useAnalyticsFilter();
  const { days } = state.filter;
  const { data, error, loading, reload } = useAsync(
    (signal) => (allowed ? analyticsApi.heardFrom(days, signal) : Promise.resolve(null)),
    [days, allowed],
  );
  if (!allowed) return <NoAnalytics title="How customers found you" />;

  const people = (data?.sources ?? []).reduce((n, s) => n + s.people, 0);
  const best = [...(data?.sources ?? [])].sort((a, b) => b.spent - a.spent)[0];
  const columns: Column<Answer>[] = [
    {
      key: 'answer',
      header: 'Answer',
      primary: true,
      render: (r) => (
        <span style={{ display: 'grid', gap: 2 }}>
          <strong>{r.answer}</strong>
          {r.detail ? <span className="muted">{r.detail}</span> : null}
        </span>
      ),
    },
    ...(data?.latest.some((r) => r.email)
      ? [{ key: 'email', header: 'Customer', label: 'Customer', mobile: 'keep', render: (r: Answer) => r.email } as Column<Answer>]
      : []),
    { key: 'when', header: 'When', label: 'When', mobile: 'keep', render: (r) => shortDate(r.answeredAt) },
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<MessageCircleQuestion />}
        backTo="/analytics"
        backLabel="Analytics"
        title="How customers found you"
        subtitle={`Answers from people who paid, ${periodWords(days)}.`}
        actions={<DaysField state={state} />}
      />
      {error ? (
        <Banner tone="critical" title="Couldn’t load answers" action={<Button onClick={reload}>Try again</Button>}>
          {error}
        </Banner>
      ) : !data ? (
        <Loading what="answers" />
      ) : (
        <>
          <Tiles
            days={days}
            loading={loading}
            tiles={[
              { label: 'Answers', value: people },
              { label: 'Buyers who answered', value: percent(data.answered, data.paid), hint: `${data.answered} of ${data.paid} shop buyers` },
              { label: 'Most common', value: data.sources[0]?.answer ?? '—' },
              { label: 'Spent the most', value: best && best.spent > 0 ? best.answer : '—', hint: best && best.spent > 0 ? naira(best.spent) : undefined },
            ]}
          />
          {data.sources.length > 0 ? (
            <Card title="Where they heard about you">
              <BarList
                rows={data.sources.map((s) => ({
                  key: s.answer,
                  name: s.answer,
                  size: s.people,
                  value: `${plural(s.people, 'person', 'people')} · ${percent(s.people, people)}`,
                  sub: `Spent ${naira(s.spent)} in ${plural(s.orders, 'order')}${s.returned ? ` · ${s.returned} came back` : ''}`,
                }))}
              />
              <p className="an__note">Spending is everything those buyers have ever paid, after refunds.</p>
            </Card>
          ) : null}
          <Survey initial={data.settings} />
          <DataTable
            caption="Latest answers"
            title="Latest answers"
            columns={columns}
            rows={data.latest}
            rowKey={(r) => `${r.answeredAt}-${r.email ?? r.answer}`}
            loading={loading}
            failed={Boolean(error)}
            empty={
              <EmptyState
                icon={<MessageCircleQuestion />}
                title="No answers yet"
                body={data.settings.enabled ? 'Buyers are asked right after they pay.' : 'Switch the question on to start.'}
              />
            }
          />
        </>
      )}
    </div>
  );
}
