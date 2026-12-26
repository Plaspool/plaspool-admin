import { useRef, useState } from 'react';
import { Outlet } from 'react-router-dom';
import { PanelRight } from 'lucide-react';
import { ASSISTANT_NAME } from '../../../shared/assistant';
import { useAnalyticsFilter, useCan } from '../ui/analytics';
import { AskAbout } from './AskAbout';
import { Loopy } from './Loopy';
import { Panel, type Draft } from './Panel';
import { useAssistant } from './useAssistant';

const EXPLAIN = 'Explain this in simple words.';

function Assistant({ area }: { area: React.RefObject<HTMLDivElement | null> }) {
  const { filter } = useAnalyticsFilter();
  const { days, category, source, discount } = filter;
  const assistant = useAssistant({ days, category, source, discount });
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>({ text: '', quote: null });
  const input = useRef<HTMLTextAreaElement>(null);
  const focus = () => window.setTimeout(() => input.current?.focus());

  if (!assistant.usage?.enabled) return null;

  const blocked = assistant.busy || assistant.full || assistant.spent;
  const ask = (text: string, quote: string | null) => {
    setOpen(true);
    if (blocked) setDraft({ text, quote });
    else {
      setDraft({ text: '', quote: null });
      void assistant.ask(text, quote);
    }
    focus();
  };
  const send = () => {
    const text = draft.text.trim() || (draft.quote ? EXPLAIN : '');
    if (text && !blocked) ask(text, draft.quote);
  };

  return (
    <>
      <AskAbout
        area={area}
        onAsk={(quote) => ask(EXPLAIN, quote)}
        onQuote={(quote) => {
          setDraft((was) => ({ ...was, quote }));
          setOpen(true);
          focus();
        }}
      />
      {open ? (
        <Panel
          assistant={assistant}
          draft={draft}
          setDraft={setDraft}
          input={input}
          onSend={send}
          onAsk={(question) => ask(question, null)}
          onClose={() => setOpen(false)}
        />
      ) : (
        <form
          className="lp-dock"
          onSubmit={(event) => {
            event.preventDefault();
            if (draft.text.trim()) send();
            else setOpen(true);
          }}
        >
          <Loopy size={28} busy={assistant.busy} />
          <input
            value={draft.text}
            maxLength={500}
            placeholder={`Ask ${ASSISTANT_NAME} about your sales`}
            aria-label={`Ask ${ASSISTANT_NAME} about your sales`}
            onChange={(event) => setDraft((was) => ({ ...was, text: event.target.value }))}
          />
          <button type="button" className="lp-icon" aria-label={`Open ${ASSISTANT_NAME}`} title={`Open ${ASSISTANT_NAME}`} onClick={() => { setOpen(true); focus(); }}>
            <PanelRight size={17} aria-hidden="true" />
          </button>
        </form>
      )}
    </>
  );
}

/** Wraps the analytics pages only, so the bar, the panel and the hover menu exist nowhere else. */
export function AnalyticsWithAssistant() {
  const area = useRef<HTMLDivElement>(null);
  const allowed = useCan('analytics');
  return (
    <>
      <div ref={area} className={allowed ? 'lp-area' : undefined}>
        <Outlet />
      </div>
      {allowed ? <Assistant area={area} /> : null}
    </>
  );
}
