import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ArrowLeft, ArrowUp, Check, Copy, History, Maximize2, Minimize2, SquarePen, ThumbsDown, ThumbsUp, Trash2, X } from 'lucide-react';
import { ASSISTANT_NAME, QUESTIONS_PER_CHAT, QUESTION_MAX, type AssistantChat, type AssistantMessage } from '../../../shared/assistant';
import { assistantApi } from '../../data/api-assistant';
import { Answer, streamMs } from './Answer';
import { Block } from './blocks';
import { Feedback } from './Feedback';
import { onTouch, useKeyboardRoom } from './keyboard';
import { Loopy } from './Loopy';
import { useStarters } from './starters';
import type { Assistant } from './useAssistant';
import { chatWhen, dayLine, sameDay } from './when';

/** Pulled down this far, the sheet closes. */
const PULL_PX = 90;

export interface Draft {
  text: string;
  quote: string | null;
}

export function QuoteChip({ text, onClear }: { text: string; onClear?: () => void }) {
  return (
    <div className="lp-quote">
      <span>{text}</span>
      {onClear ? (
        <button type="button" aria-label="Remove quote" onClick={onClear}>
          <X size={13} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

function Meter({ label, share, value }: { label: string; share: number; value: string }) {
  return (
    <div className="lp-meter">
      <span>{label}</span>
      <span className="num">{value}</span>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={share}
        aria-valuemin={0}
        aria-valuemax={100}
        className={share >= 90 ? 'lp-meter__bar is-low' : 'lp-meter__bar'}
      >
        <i style={{ width: `${share}%` }} />
      </div>
    </div>
  );
}

/** How much is left, always one tap away. */
function Limits({ assistant }: { assistant: Assistant }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const { usage, asked, refreshUsage } = assistant;
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => !box.current?.contains(event.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);
  if (!usage) return null;
  const used = Math.max(usage.you, usage.shop);
  /* The rest of the team uses the same allowance, so the figures are read again each time. */
  const toggle = () => {
    if (!open) refreshUsage();
    setOpen((v) => !v);
  };
  const resets = new Date(usage.resetsAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return (
    <div className="lp-limits" ref={box}>
      <button type="button" className="lp-ring" aria-expanded={open} aria-label={`Limits: ${used}% of today used`} onClick={toggle}>
        <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="8" />
          <circle
            className={used >= 90 ? 'is-low' : undefined}
            cx="10"
            cy="10"
            r="8"
            pathLength="100"
            strokeDasharray={`${used} 100`}
            transform="rotate(-90 10 10)"
          />
        </svg>
        <span className="num">{used}%</span>
      </button>
      {open ? (
        <div className="lp-limits__card" role="group" aria-label="Limits">
          <div className="lp-limits__head">
            <strong>Limits</strong>
            <span>Resets at {resets}</span>
          </div>
          <Meter label="This chat" share={Math.min(100, (asked / QUESTIONS_PER_CHAT) * 100)} value={`${asked} of ${QUESTIONS_PER_CHAT} questions`} />
          <Meter label="You, today" share={usage.you} value={`${usage.you}%`} />
          <Meter label="Everyone, today" share={usage.shop} value={`${usage.shop}%`} />
          <p className="lp-limits__left">
            {usage.spent
              ? 'Used up for today.'
              : usage.questionsLeft === 1
                ? 'About 1 more question today.'
                : `About ${usage.questionsLeft} more questions today. Longer answers use more.`}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function Actions({ message, onRate }: { message: AssistantMessage; onRate: Assistant['rate'] }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.text.replace(/\*\*/g, ''));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  const [asking, setAsking] = useState(false);
  const vote = (rating: 'up' | 'down') => () => {
    const next = message.rating === rating ? null : rating;
    setAsking(next !== null);
    void onRate(message.id, next);
  };
  return (
    <>
      <div className="lp-actions">
        <button type="button" aria-label={copied ? 'Copied' : 'Copy answer'} onClick={() => void copy()}>
          {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
        </button>
        <button type="button" aria-label="Good answer" aria-pressed={message.rating === 'up'} onClick={vote('up')}>
          <ThumbsUp size={15} aria-hidden="true" />
        </button>
        <button type="button" aria-label="Bad answer" aria-pressed={message.rating === 'down'} onClick={vote('down')}>
          <ThumbsDown size={15} aria-hidden="true" />
        </button>
      </div>
      {message.rating && (asking || message.feedback) ? (
        <Feedback key={message.rating} message={message} onRate={onRate} onSkip={() => setAsking(false)} />
      ) : null}
    </>
  );
}

function Recents({ onOpen, onRemoved }: { onOpen: (chat: AssistantChat) => void; onRemoved: (id: string) => void }) {
  const [chats, setChats] = useState<AssistantChat[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    assistantApi.chats(controller.signal).then(setChats, () => !controller.signal.aborted && setFailed(true));
    return () => controller.abort();
  }, []);
  const remove = async (id: string) => {
    setAsking(null);
    try {
      await assistantApi.remove(id);
      setChats((was) => was?.filter((c) => c.id !== id) ?? null);
      onRemoved(id);
    } catch {
      setFailed(true);
    }
  };
  if (failed) return <p className="lp-empty">Something went wrong with your chats. Go back and try again.</p>;
  if (!chats) return <p className="lp-empty">Loading your chats</p>;
  if (chats.length === 0) return <p className="lp-empty">No chats yet. Your questions will show up here.</p>;
  const groups: { title: string; chats: { chat: AssistantChat; label: string }[] }[] = [];
  for (const chat of chats) {
    const { group, label } = chatWhen(chat.updatedAt);
    if (groups.at(-1)?.title !== group) groups.push({ title: group, chats: [] });
    groups.at(-1)?.chats.push({ chat, label });
  }
  return (
    <div className="lp-chats">
      {groups.map((g) => (
        <section key={g.title}>
          <h3>{g.title}</h3>
          <ul>
            {g.chats.map(({ chat: c, label }) => (
              <li key={c.id}>
                <button type="button" className="lp-chats__open" onClick={() => onOpen(c)}>
                  <span>{c.title}</span>
                  <time dateTime={new Date(c.updatedAt).toISOString()}>{label}</time>
                </button>
                {asking === c.id ? (
                  <button type="button" className="lp-chats__sure" onClick={() => void remove(c.id)}>
                    Delete?
                  </button>
                ) : (
                  <button type="button" className="lp-icon" aria-label={`Delete ${c.title}`} onClick={() => setAsking(c.id)}>
                    <Trash2 size={15} aria-hidden="true" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function Composer({
  assistant,
  draft,
  setDraft,
  input,
  onSend,
}: {
  assistant: Assistant;
  draft: Draft;
  setDraft: (draft: Draft) => void;
  input: RefObject<HTMLTextAreaElement | null>;
  onSend: () => void;
}) {
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft.text, input]);
  const blocked = assistant.full || assistant.spent;
  const hint = assistant.spent ? 'Today’s questions are used up' : assistant.full ? 'This chat is full. Start a new one' : `Ask ${ASSISTANT_NAME}`;
  return (
    <form
      className="lp-composer"
      onSubmit={(event) => {
        event.preventDefault();
        onSend();
      }}
    >
      {draft.quote ? <QuoteChip text={draft.quote} onClear={() => setDraft({ ...draft, quote: null })} /> : null}
      <textarea
        ref={input}
        rows={1}
        value={draft.text}
        maxLength={QUESTION_MAX}
        disabled={blocked}
        placeholder={hint}
        aria-label={`Ask ${ASSISTANT_NAME}`}
        onChange={(event) => setDraft({ ...draft, text: event.target.value })}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          onSend();
        }}
      />
      <div className="lp-composer__foot">
        <Loopy size={28} busy={assistant.busy} />
        <Limits assistant={assistant} />
        <button type="submit" className="lp-send" aria-label="Send" disabled={blocked || assistant.busy || (!draft.text.trim() && !draft.quote)}>
          <ArrowUp size={16} aria-hidden="true" />
        </button>
      </div>
    </form>
  );
}

function Status({ text }: { text: string }) {
  return (
    <div className="lp-bubble lp-status">
      <Loopy size={26} busy />
      <span key={text}>{text}</span>
    </div>
  );
}

/** Answers whose words have already played, so coming back to the chat does not play them again. */
const played = new Set<string>();

function Reply({
  message,
  status,
  fresh,
  onRate,
}: {
  message: AssistantMessage | null;
  status: string | null;
  fresh: boolean;
  onRate: Assistant['rate'];
}) {
  const [, redraw] = useState(0);
  const playing = message && fresh && !played.has(message.id) ? message : null;
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      played.add(playing.id);
      redraw((n) => n + 1);
    }, streamMs(playing.text));
    return () => window.clearTimeout(timer);
  }, [playing]);
  return (
    <div className="lp-reply">
      {message ? (
        <div className="lp-bubble">
          <Answer text={message.text} fresh={playing !== null} />
          {message.checked ? null : <p className="lp-warn">This is an older answer from before Loopy checked every figure. Ask it again for a correct one.</p>}
        </div>
      ) : status ? (
        <Status text={status} />
      ) : null}
      {message && !playing ? (
        <>
          {message.blocks.map((block, i) => (
            <Block key={i} id={`${message.id}:${i}`} block={block} />
          ))}
          <Actions message={message} onRate={onRate} />
        </>
      ) : null}
    </div>
  );
}

export function Panel({
  assistant,
  draft,
  setDraft,
  input,
  wide,
  onWide,
  onSend,
  onAsk,
  onClose,
}: {
  assistant: Assistant;
  draft: Draft;
  setDraft: (draft: Draft) => void;
  input: RefObject<HTMLTextAreaElement | null>;
  wide: boolean;
  onWide: () => void;
  onSend: () => void;
  onAsk: (question: string) => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<'chat' | 'recents'>('chat');
  const starters = useStarters();
  const log = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLElement>(null);
  const pulled = useRef<number | null>(null);
  useKeyboardRoom(sheet);
  const { messages, status, error, freshId, chat } = assistant;

  /* The newest question stays at the top of the view, with its answer growing below it. */
  useEffect(() => {
    const mine = log.current?.querySelectorAll<HTMLElement>('.lp-mine');
    const last = mine?.[mine.length - 1];
    if (last) log.current?.scrollTo({ top: last.offsetTop - 16, behavior: 'smooth' });
  }, [messages, error]);

  const fresh = () => {
    assistant.startNew();
    setView('chat');
    if (!onTouch()) window.setTimeout(() => input.current?.focus());
  };
  const empty = messages.length === 0 && !status && !error;
  const last = messages[messages.length - 1];

  return (
    <>
      <div className={wide ? 'lp-scrim is-wide' : 'lp-scrim'} aria-hidden="true" onClick={onClose} />
      <aside ref={sheet} className={wide ? 'lp-panel is-wide' : 'lp-panel'} aria-label={ASSISTANT_NAME} onKeyDown={(event) => event.key === 'Escape' && onClose()}>
        <div
          className="lp-grab"
          aria-hidden="true"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            pulled.current = event.clientY;
          }}
          onPointerMove={(event) => {
            if (pulled.current === null || !sheet.current) return;
            sheet.current.style.translate = `0 ${Math.max(0, event.clientY - pulled.current)}px`;
          }}
          onPointerUp={(event) => {
            const far = pulled.current !== null && event.clientY - pulled.current > PULL_PX;
            pulled.current = null;
            if (far) onClose();
            else if (sheet.current) sheet.current.style.translate = '';
          }}
          onPointerCancel={() => {
            pulled.current = null;
            if (sheet.current) sheet.current.style.translate = '';
          }}
        />
        <header className="lp-head">
          {view === 'recents' ? (
            <button type="button" className="lp-round" aria-label="Back to chat" title="Back" onClick={() => setView('chat')}>
              <ArrowLeft size={16} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className={chat ? 'lp-round' : 'lp-round is-worded'}
              aria-label="Recent chats"
              title="Recent chats"
              onClick={() => setView('recents')}
            >
              <History size={16} aria-hidden="true" />
              {chat ? null : 'Recents'}
            </button>
          )}
          <strong key={view === 'recents' ? view : (chat?.id ?? 'new')}>{view === 'recents' ? 'Your chats' : chat?.title}</strong>
          {chat || view === 'recents' ? (
            <button type="button" className="lp-round" aria-label="New chat" title="New chat" onClick={fresh}>
              <SquarePen size={15} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="lp-round lp-wide"
            aria-label={wide ? 'Make smaller' : 'Make bigger'}
            title={wide ? 'Make smaller' : 'Make bigger'}
            onClick={onWide}
          >
            {wide ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
          </button>
          <button type="button" className="lp-round" aria-label="Close" title="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        {view === 'recents' ? (
          <div key="recents" className="lp-view is-recents">
            <Recents
              onOpen={(c) => {
                void assistant.open(c);
                setView('chat');
              }}
              onRemoved={(id) => id === chat?.id && assistant.startNew()}
            />
          </div>
        ) : (
          <div key="chat" className="lp-view">
            <div className="lp-log" ref={log} role="log" aria-live="polite">
              {empty ? (
                <div className="lp-hello">
                  <Loopy size={92} busy={chat !== null} />
                  <h2>{chat ? 'Opening your chat' : 'What would you like to know?'}</h2>
                  {chat ? null : (
                    <div className="lp-starters">
                      {starters.map((s) => (
                        <button key={s} type="button" disabled={assistant.spent} onClick={() => onAsk(s)}>
                          {s}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="lp-thread">
                  {messages.flatMap((m, i) => {
                    if (m.role === 'assistant') {
                      return (
                        <Reply key={`re-${messages[i - 1]?.id}`} message={m} status={null} fresh={m.id === freshId} onRate={assistant.rate} />
                      );
                    }
                    const mine = (
                      <div key={m.id} className="lp-mine">
                        {m.quote ? <QuoteChip text={m.quote} /> : null}
                        <p>{m.text}</p>
                      </div>
                    );
                    const before = messages[i - 1];
                    const day =
                      before && sameDay(before.createdAt, m.createdAt) ? [] : [<p key={`day-${m.id}`} className="lp-day">{dayLine(m.createdAt)}</p>];
                    return m === last && status
                      ? [...day, mine, <Reply key={`re-${m.id}`} message={null} status={status} fresh={false} onRate={assistant.rate} />]
                      : [...day, mine];
                  })}
                  {error ? (
                    <p className="lp-error" role="alert">
                      {error}
                    </p>
                  ) : null}
                </div>
              )}
            </div>
            <Composer assistant={assistant} draft={draft} setDraft={setDraft} input={input} onSend={onSend} />
            <p className="lp-foot">{ASSISTANT_NAME} only reads and guides. Check important figures.</p>
          </div>
        )}
      </aside>
    </>
  );
}
