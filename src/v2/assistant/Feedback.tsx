import { useState } from 'react';
import { ASSISTANT_NAME, FEEDBACK_MAX, type AssistantMessage } from '../../../shared/assistant';
import type { Assistant } from './useAssistant';

const QUICK = {
  up: ['Clear and short', 'Right figures', 'Told me what to do'],
  down: ['Wrong figures', 'Did not answer me', 'Confusing', 'Too long'],
} as const;

/** Why an answer was liked or disliked. The next answers are written with it in mind. */
export function Feedback({ message, onRate, onSkip }: { message: AssistantMessage; onRate: Assistant['rate']; onSkip: () => void }) {
  const rating = message.rating ?? 'up';
  const [text, setText] = useState(message.feedback ?? '');
  const [state, setState] = useState<'open' | 'saving' | 'saved' | 'failed'>(message.feedback ? 'saved' : 'open');

  const send = async (reason: string) => {
    if (!reason.trim() || state === 'saving') return;
    setText(reason);
    setState('saving');
    setState((await onRate(message.id, rating, reason.trim())) ? 'saved' : 'failed');
  };

  if (state === 'saved') {
    return (
      <div className="lp-why is-saved" role="status">
        <p>
          Saved: “{text}”. {ASSISTANT_NAME} uses it in the next answers.
        </p>
        <button type="button" className="lp-link" onClick={() => setState('open')}>
          Edit
        </button>
      </div>
    );
  }
  const add = (reason: string) => setText((was) => (was.includes(reason) ? was : was.trim() ? `${was.trim()}. ${reason}` : reason));
  return (
    <form
      className="lp-why"
      onSubmit={(event) => {
        event.preventDefault();
        void send(text);
      }}
    >
      <label htmlFor={`why-${message.id}`}>{rating === 'up' ? 'What was good about it?' : 'What was wrong with it?'}</label>
      <div className="lp-why__quick">
        {QUICK[rating].map((q) => (
          <button key={q} type="button" onClick={() => add(q)}>
            {q}
          </button>
        ))}
      </div>
      <textarea
        id={`why-${message.id}`}
        rows={2}
        value={text}
        maxLength={FEEDBACK_MAX}
        placeholder={rating === 'up' ? 'Say it in your own words' : 'What should it have said?'}
        onChange={(event) => setText(event.target.value)}
      />
      {state === 'failed' ? <p role="alert">That was not saved. Try again.</p> : null}
      <div className="lp-why__foot">
        <button type="button" className="lp-link" onClick={onSkip}>
          Skip
        </button>
        <button type="submit" className="lp-show" disabled={!text.trim() || state === 'saving'}>
          {state === 'saving' ? 'Saving' : 'Save'}
        </button>
      </div>
    </form>
  );
}
