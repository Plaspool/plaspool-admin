import { useCallback, useEffect, useRef, useState } from 'react';
import { QUESTIONS_PER_CHAT, type AssistantBlock, type AssistantChat, type AssistantMessage, type AssistantUsage } from '../../../shared/assistant';
import { assistantApi, type AssistantAsk } from '../../data/api-assistant';
import { ApiError, OfflineError } from '../../data/errors';

const problem = (cause: unknown): string => {
  if (cause instanceof OfflineError) return 'You seem to be offline. Check your connection and try again.';
  if (cause instanceof ApiError) {
    if (cause.code === 'assistant_limit') return 'Today’s questions are used up. They start again at 1 am.';
    if (cause.code === 'chat_full') return 'This chat is full. Start a new one to keep going.';
    if (cause.code === 'assistant_off') return 'The assistant is not switched on here yet.';
    if (cause.status === 429) return 'That was a lot of questions at once. Wait a minute and try again.';
    if (cause.status === 403) return 'You don’t have access to analytics.';
    if (cause.status === 404) return 'That chat is no longer there.';
  }
  return 'Something went wrong. Please try again.';
};

export function useAssistant(page: AssistantAsk['page']) {
  const [usage, setUsage] = useState<AssistantUsage | null>(null);
  const [chat, setChat] = useState<AssistantChat | null>(null);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [blocks, setBlocks] = useState<AssistantBlock[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [freshId, setFreshId] = useState<string | null>(null);
  /** Bumped whenever the screen moves to another chat, so a late reply cannot land in the wrong one. */
  const turn = useRef(0);
  const running = useRef<AbortController | null>(null);
  const busy = status !== null;

  useEffect(() => {
    let live = true;
    assistantApi.usage().then((u) => live && setUsage(u), () => undefined);
    return () => {
      live = false;
      turn.current += 1;
      running.current?.abort();
    };
  }, []);

  const leave = useCallback(() => {
    turn.current += 1;
    running.current?.abort();
    running.current = null;
    setStatus(null);
    setBlocks([]);
    setError(null);
    setFreshId(null);
    return turn.current;
  }, []);

  const startNew = useCallback(() => {
    leave();
    setChat(null);
    setMessages([]);
  }, [leave]);

  const open = async (next: AssistantChat) => {
    const mine = leave();
    setChat(next);
    setMessages([]);
    try {
      const found = await assistantApi.chat(next.id);
      if (mine === turn.current) setMessages(found.messages);
    } catch (cause) {
      if (mine === turn.current) setError(problem(cause));
    }
  };

  const ask = async (question: string, quote: string | null) => {
    if (busy) return;
    const mine = turn.current;
    const here = () => mine === turn.current;
    const controller = new AbortController();
    running.current = controller;
    const draft: AssistantMessage = {
      id: 'sending', role: 'user', text: question, quote, blocks: [], checked: true, rating: null, createdAt: Date.now(),
    };
    setError(null);
    setBlocks([]);
    setStatus('Thinking');
    setMessages((was) => [...was, draft]);
    let ended = false;
    try {
      await assistantApi.ask({ chatId: chat?.id ?? null, question, quote, page }, controller.signal, (event) => {
        if (!here()) return;
        if (event.type === 'start') {
          setChat(event.chat);
          setMessages((was) => was.map((m) => (m.id === draft.id ? event.question : m)));
        } else if (event.type === 'status') setStatus(event.text);
        else if (event.type === 'block') setBlocks((was) => [...was, event.block]);
        else if (event.type === 'answer') {
          ended = true;
          setFreshId(event.message.id);
          setMessages((was) => [...was, event.message]);
          setBlocks([]);
          setUsage(event.usage);
        } else {
          ended = true;
          setError(event.message);
        }
      });
      if (here() && !ended) setError('The answer was cut off. Please try again.');
    } catch (cause) {
      if (!here()) return;
      setError(problem(cause));
      /* Refused before it was saved, so it is not part of the chat. */
      setMessages((was) => was.filter((m) => m.id !== draft.id));
      const refused = cause instanceof ApiError ? (cause.body as { usage?: AssistantUsage } | undefined)?.usage : undefined;
      if (refused) setUsage(refused);
    } finally {
      if (here()) {
        setStatus(null);
        running.current = null;
      }
    }
  };

  const rate = (id: string, rating: AssistantMessage['rating']) => {
    const set = (value: AssistantMessage['rating']) => setMessages((was) => was.map((m) => (m.id === id ? { ...m, rating: value } : m)));
    const before = messages.find((m) => m.id === id)?.rating ?? null;
    set(rating);
    assistantApi.rate(id, rating).catch(() => set(before));
  };

  const asked = messages.filter((m) => m.role === 'user').length;
  const spent = usage ? Math.max(usage.you, usage.shop) >= 100 : false;
  return { usage, chat, messages, status, blocks, error, freshId, busy, asked, spent, full: asked >= QUESTIONS_PER_CHAT, ask, open, startNew, rate };
}

export type Assistant = ReturnType<typeof useAssistant>;
