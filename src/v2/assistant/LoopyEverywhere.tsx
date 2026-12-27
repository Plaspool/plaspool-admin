import { useCallback, useEffect, useRef, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { PanelRight } from 'lucide-react';
import { ASSISTANT_NAME, QUESTION_MAX, type LoopyGuide } from '../../../shared/assistant';
import { useAnalyticsFilter, useCan } from '../ui/analytics';
import { startGuide } from '../shell/Spotlight';
import { AskAbout } from './AskAbout';
import { StartGuide } from './blocks';
import { Floater } from './Floater';
import { onTouch } from './keyboard';
import { Loopy } from './Loopy';
import { morph } from './morph';
import { Panel, type Draft } from './Panel';
import { usePlace } from './place';
import { readScreen } from './screen';
import { useAssistant } from './useAssistant';

const EXPLAIN = 'Explain this in simple words.';
/** Below this the panel covers the page instead of sitting beside it. Matches assistant.css. */
const COVERS = '(max-width: 75rem)';

/** Lives in the shell, so a chat carries on from screen to screen. */
export function LoopyEverywhere() {
  const canAnalytics = useCan('analytics');
  const { filter } = useAnalyticsFilter();
  const { days, category, source, discount } = filter;
  const { pathname } = useLocation();
  const onAnalytics = pathname.startsWith('/analytics') && canAnalytics;
  const place = usePlace();
  const assistant = useAssistant(() => ({
    ...(onAnalytics ? { days, category, source, discount } : {}),
    path: pathname.slice(0, 200),
    screen: document.querySelector('.main .page__titletext')?.textContent?.trim().slice(0, 120) || undefined,
    text: readScreen(),
  }));
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const [settled, setSettled] = useState(false);
  const [draft, setDraft] = useState<Draft>({ text: '', quote: null });
  const input = useRef<HTMLTextAreaElement>(null);
  const focus = () => {
    if (!onTouch()) input.current?.focus({ preventScroll: true });
  };

  /* A link inside an answer leads to a page the panel may be covering. */
  useEffect(() => {
    setWide(false);
    if (window.matchMedia(COVERS).matches) setOpen(false);
  }, [pathname]);

  const guide = useCallback((id: string, steps: LoopyGuide) => {
    setWide(false);
    if (window.matchMedia(COVERS).matches) setOpen(false);
    startGuide({ id, ...steps });
  }, []);

  if (!assistant.usage?.enabled) return null;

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
      /* Puts the keyboard away, so the answer gets the whole screen. */
      if (onTouch()) input.current?.blur();
      void assistant.ask(text, quote);
    }
    show();
  };
  const send = () => {
    const text = draft.text.trim() || (draft.quote ? EXPLAIN : '');
    if (text && !blocked) ask(text, draft.quote);
  };

  return (
    <StartGuide.Provider value={guide}>
      <AskAbout
        hover={onAnalytics}
        onAsk={(quote) => ask(EXPLAIN, quote)}
        onQuote={(quote) => {
          setDraft((was) => ({ ...was, quote }));
          show();
        }}
      />
      {open ? (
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
      ) : onAnalytics && !place.hidden ? (
        <form
          className={settled ? 'lp-dock' : 'lp-dock is-new'}
          onSubmit={(event) => {
            event.preventDefault();
            if (draft.text.trim() || draft.quote) send();
            else show();
          }}
        >
          <Loopy size={32} busy={assistant.busy} />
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
      ) : (
        <Floater busy={assistant.busy} onOpen={show} />
      )}
    </StartGuide.Provider>
  );
}

/** Leaves room under the analytics pages for the bar. */
export function AnalyticsArea() {
  return (
    <div className={useCan('analytics') ? 'lp-area' : undefined}>
      <Outlet />
    </div>
  );
}
