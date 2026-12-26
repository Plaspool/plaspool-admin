import { createContext, useContext, useMemo } from 'react';
import { Check, Footprints } from 'lucide-react';
import type { AssistantBlock, DaysBlock, DonutBlock, LoopyGuide } from '../../../shared/assistant';
import { useGuideDone } from '../shell/guides-done';
import { EChart } from '../ui/EChart';
import { BarList, cssColour, dayAxes, dayLabel, esc, naira, plural, tooltipRow } from '../ui/analytics';

const STEPS_LISTED = 6;

/** Starts a guide on the page, and gets the panel out of its way where the two would overlap. */
export const StartGuide = createContext<(id: string, guide: LoopyGuide) => void>(() => undefined);

function ShowMe({ id, guide }: { id: string; guide: LoopyGuide }) {
  const start = useContext(StartGuide);
  if (useGuideDone(id)) {
    return (
      <button type="button" className="lp-show is-done" disabled>
        <Check size={15} aria-hidden="true" /> Done
      </button>
    );
  }
  return (
    <button type="button" className="lp-show" onClick={() => start(id, guide)}>
      <Footprints size={15} aria-hidden="true" /> Show me
    </button>
  );
}

const SLICES = ['#2e2a6b', '#ff8a4c', '#0c7a52', '#b26b00', '#8e1f0b', '#7d78b8', '#8a8782'];

function Days({ block }: { block: DaysBlock }) {
  const option = useMemo(() => {
    const line = block.days.length > 45;
    return {
      tooltip: {
        trigger: 'axis',
        confine: true,
        formatter: (params: unknown) => {
          const i = (Array.isArray(params) ? (params[0] as { dataIndex: number }) : (params as { dataIndex: number })).dataIndex;
          const d = block.days[i];
          if (!d) return '';
          return `<div style="font-weight:600;margin-bottom:4px">${esc(dayLabel(d.day))} · ${plural(d.orders, 'order')}</div>${tooltipRow('Customers paid', naira(d.paid), true)}`;
        },
      },
      grid: { left: 4, right: 12, top: 12, bottom: 4, containLabel: true },
      ...dayAxes(block.days.map((d) => d.day), true),
      series: [
        {
          type: line ? 'line' : 'bar',
          showSymbol: false,
          barMaxWidth: 20,
          itemStyle: { color: cssColour('--accent', '#2e2a6b'), borderRadius: line ? 0 : [4, 4, 0, 0] },
          areaStyle: line ? { opacity: 0.1 } : undefined,
          data: block.days.map((d) => d.paid / 100),
        },
      ],
    };
  }, [block]);
  return <EChart option={option} height="13rem" ariaLabel={`${block.title}, ${block.period}, in naira.`} />;
}

function Donut({ block }: { block: DonutBlock }) {
  const option = useMemo(
    () => ({
      tooltip: {
        trigger: 'item',
        confine: true,
        formatter: (p: unknown) => {
          const row = block.rows[(p as { dataIndex: number }).dataIndex];
          return row ? `${esc(row.name)}: ${esc(row.value)}` : '';
        },
      },
      series: [
        {
          type: 'pie',
          radius: ['58%', '88%'],
          label: { show: false },
          labelLine: { show: false },
          itemStyle: { borderColor: '#ffffff', borderWidth: 2 },
          data: block.rows.map((r, i) => ({ name: r.name, value: r.size, itemStyle: { color: SLICES[i % SLICES.length] } })),
        },
      ],
    }),
    [block],
  );
  return (
    <>
      <EChart option={option} height="9rem" ariaLabel={`${block.title}, ${block.period}.`} />
      <dl className="lp-rows">
        {block.rows.map((r, i) => (
          <div key={r.name}>
            <dt>
              <span aria-hidden="true" style={{ color: SLICES[i % SLICES.length] }}>●</span> {r.name}
            </dt>
            <dd className="num">{r.value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function Body({ id, block }: { id: string; block: AssistantBlock }) {
  switch (block.kind) {
    case 'days':
      return <Days block={block} />;
    case 'donut':
      return <Donut block={block} />;
    case 'bars':
      return <BarList rows={block.rows.map((r, i) => ({ key: `${i}-${r.name}`, ...r }))} />;
    case 'table':
      return (
        <div className="lp-table">
          <table>
            <thead>
              <tr>
                {block.columns.map((c) => (
                  <th key={c.label} scope="col" className={c.numeric ? 'is-num' : undefined}>
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) => (
                    <td key={j} className={block.columns[j]?.numeric ? 'is-num num' : undefined}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'guide':
      return (
        <div className="lp-guide">
          {block.guide.steps.length <= STEPS_LISTED ? (
            <ol>
              {block.guide.steps.map((s, i) => (
                <li key={i}>{s.title}</li>
              ))}
            </ol>
          ) : null}
          <ShowMe id={id} guide={block.guide} />
          <span className="lp-guide__promise">{plural(block.guide.steps.length, 'step')}. You make the change yourself.</span>
        </div>
      );
    case 'todo':
      return (
        <ul className="lp-todo">
          {block.rows.map((r) => (
            <li key={r.title}>
              <span>
                <strong>{r.title}</strong>
                {r.detail}
              </span>
              {r.guide ? <ShowMe id={`${id}:${r.title}`} guide={r.guide} /> : null}
            </li>
          ))}
        </ul>
      );
    case 'stats':
      return (
        <dl className="lp-rows">
          {block.rows.map((r) => (
            <div key={r.label} className={r.total ? 'is-total' : undefined}>
              <dt>{r.label}</dt>
              <dd className="num">
                {r.change ? <span className="lp-change">{r.change}</span> : null}
                {r.value}
              </dd>
            </div>
          ))}
        </dl>
      );
  }
}

export function Block({ id, block }: { id: string; block: AssistantBlock }) {
  return (
    <section className="lp-block">
      <h3>{block.title}</h3>
      {block.period ? <p className="lp-block__period">{block.period}</p> : null}
      <Body id={id} block={block} />
      {block.note ? <p className="lp-block__note">{block.note}</p> : null}
    </section>
  );
}
