import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Outlet, useLocation } from 'react-router-dom';
import { PanelRight } from 'lucide-react';
import { ASSISTANT_NAME, QUESTION_MAX } from '../../../shared/assistant';
import { useAnalyticsFilter, useCan } from '../ui/analytics';
import { AskAbout } from './AskAbout';
import { Loopy } from './Loopy';
import { morph } from './morph';
import { Panel, type Draft } from './Panel';
import { useAssistant } from './useAssistant';

const EXPLAIN = 'Explain this in simple words.';
/** Below this the panel covers the page instead of sitting beside it. Matches assistant.css. */
const COVERS = '(max-width: 75rem)';

function Assistant({ area }: { area: RefObject<HTMLDivElement | null> }) {
  const { filter } = useAnalyticsFilter();
  const { days, category, source, discount } = filter;
  const { pathname } = useLocation();
  const assistant = useAssistant({ days, category, source, discount });
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const [settled, setSettled] = useState(false);
  const [draft, setDraft] = useState<Draft>({ text: '', quote: null });
  const input = useRef<HTMLTextAreaElement>(null);
  const focus = () => input.current?.focus({ preventScroll: true });

  /* A link inside an answer leads to a page the panel may be covering. */
  useEffect(() => {
    setWide(false);
    if (window.matchMedia(COVERS).matches) setOpen(false);
  }, [pathname]);

  if (!assistant.usage?.enabled) return null;
  const shell = document.querySelector('.shell');
  if (!shell) return null;

  const show = () => {
    if (open) focus();
    else morph(() => setOpen(true), focus);
  };
  const hide = () =>
    morph(() => {
      setOpen(false);
      setWide(false);
      setSettled(true);
    });

  const blocked = assistant.busy || assistant.full || assistant.spent;
  const ask = (text: string, quote: string | null) => {
    if (blocked) setDraft({ text, quote });
    else {
      setDraft({ text: '', quote: null });
      void assistant.ask(text, quote);
    }
    show();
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
          show();
        }}
      />
      {createPortal(
        open ? (
          <Panel
            assistant={assistant}
            draft={draft}
            setDraft={setDraft}
            input={input}
            wide={wide}
            onWide={() => morph(() => setWide((v) => !v))}
            onSend={send}
            onAsk={(question) => ask(question, null)}
            onClose={hide}
          />
        ) : (
          <form
            className={settled ? 'lp-dock' : 'lp-dock is-new'}
            onSubmit={(event) => {
              event.preventDefault();
              if (draft.text.trim() || draft.quote) send();
              else show();
            }}
          >
            <Loopy size={26} busy={assistant.busy} />
            <input
              value={draft.text}
              maxLength={QUESTION_MAX}
              placeholder={`Ask ${ASSISTANT_NAME} about your sales`}
              aria-label={`Ask ${ASSISTANT_NAME} about your sales`}
              onChange={(event) => setDraft((was) => ({ ...was, text: event.target.value }))}
            />
            <span className="lp-dock__line" aria-hidden="true" />
            <button type="button" className="lp-icon" aria-label={`Open ${ASSISTANT_NAME}`} title={`Open ${ASSISTANT_NAME}`} onClick={show}>
              <PanelRight size={18} aria-hidden="true" />
            </button>
          </form>
        ),
        shell,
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
