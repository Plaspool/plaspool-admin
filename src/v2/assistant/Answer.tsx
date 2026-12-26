import type { ReactNode } from 'react';

/** Bold, bullets and paragraphs, which is all the assistant is asked to write. Words fade in one after another when `fresh`. */
export function Answer({ text, fresh }: { text: string; fresh: boolean }) {
  let word = 0;
  const words = (part: string): ReactNode =>
    fresh
      ? part.split(/(\s+)/).map((w, i) =>
          w.trim() ? (
            <span key={i} className="lp-word" style={{ animationDelay: `${Math.min(word++ * 22, 1800)}ms` }}>
              {w}
            </span>
          ) : (
            w
          ),
        )
      : part;
  const inline = (line: string) =>
    line.split(/(\*\*[^*]+\*\*)/).map((part, i) =>
      part.startsWith('**') && part.endsWith('**') && part.length > 4 ? <strong key={i}>{words(part.slice(2, -2))}</strong> : <span key={i}>{words(part)}</span>,
    );

  const out: ReactNode[] = [];
  let items: string[] = [];
  const flush = () => {
    if (!items.length) return;
    out.push(
      <ul key={out.length}>
        {items.map((item, i) => (
          <li key={i}>{inline(item)}</li>
        ))}
      </ul>,
    );
    items = [];
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const bullet = /^(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      items.push(bullet[1]!);
      continue;
    }
    flush();
    if (line) out.push(<p key={out.length}>{inline(line.replace(/^#+\s*/, ''))}</p>);
  }
  flush();
  return <div className="lp-text">{out}</div>;
}
