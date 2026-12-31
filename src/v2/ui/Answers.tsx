import { ExternalLink } from 'lucide-react';
import { readPageLink } from '../../../shared/marketing/page-link';
import { SiteIcon } from './SiteIcon';

export interface Question {
  key: string;
  label: string;
  kind: string;
}

/** What someone wrote when they applied. An address becomes one big button that opens it. */
export function Answers({ questions, answers }: { questions: Question[]; answers: Record<string, string> }) {
  const known = new Set(questions.map((q) => q.key));
  const all = [
    ...questions,
    ...Object.keys(answers)
      .filter((key) => !known.has(key))
      .map((key) => ({ key, label: key, kind: 'text' })),
  ].filter((q) => answers[q.key]);
  if (all.length === 0) return null;
  const manyLinks = all.filter((q) => q.kind === 'link').length > 1;

  return (
    <div className="ans">
      {all.map((q) => {
        const value = answers[q.key]!;
        const link = q.kind === 'email' ? null : readPageLink(value);
        if (link && (q.kind === 'link' || /^https?:\/\//i.test(value))) {
          return (
            <div key={q.key}>
              {manyLinks || q.kind !== 'link' ? <span className="ans__label">{q.label}</span> : null}
              <a className="ans__link" href={link.url} target="_blank" rel="noopener noreferrer nofollow">
                <span className="ans__site">
                  <SiteIcon site={link.site} />
                </span>
                <span className="ans__who">
                  <strong>{link.who}</strong>
                  <span>Open {link.site === 'website' ? 'website' : `on ${link.siteName}`}</span>
                </span>
                <ExternalLink aria-hidden="true" />
              </a>
            </div>
          );
        }
        return (
          <div key={q.key}>
            <span className="ans__label">{q.label}</span>
            <p className="ans__text">{value}</p>
            {q.kind === 'link' ? <p className="ans__warn">This isn’t a link we can open. Ask them for the full address.</p> : null}
          </div>
        );
      })}
    </div>
  );
}
