export const MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
/* Only for a reply that does not say what it cost. */
const NEURONS_PER_INPUT_TOKEN = 27_273 / 1e6;
const NEURONS_PER_OUTPUT_TOKEN = 109_091 / 1e6;

export interface AiBinding {
  run: (model: string, input: Record<string, unknown>, options?: { headers?: Record<string, string> }) => Promise<unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: string;
}

export type ModelMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ModelReply {
  text: string;
  calls: ToolCall[];
  neurons: number;
}

export async function askModel(
  ai: AiBinding,
  a: { messages: ModelMessage[]; tools: unknown[]; calls: 'none' | 'auto' | 'required'; chatId: string },
): Promise<ModelReply> {
  const input = {
    messages: a.messages,
    tools: a.tools,
    tool_choice: a.calls,
    max_completion_tokens: 900,
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
  };
  /* Keeps one chat on one machine, where the part of the prompt it has already read costs far less. */
  const options = { headers: { 'x-session-affinity': a.chatId } };
  return readReply(await ai.run(MODEL, input, options), JSON.stringify(a.messages).length + JSON.stringify(a.tools).length);
}

interface RawReply {
  choices?: {
    message?: {
      content?: string | null;
      tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[] | null;
    };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; neurons?: number };
}

export function readReply(raw: unknown, sentChars: number): ModelReply {
  const reply = (raw ?? {}) as RawReply;
  const message = reply.choices?.[0]?.message;
  if (!message) throw new Error('assistant: unreadable model reply');
  const calls = (message.tool_calls ?? []).flatMap((call, i): ToolCall[] => {
    const name = call.function?.name;
    if (!name) return [];
    const args = call.function?.arguments;
    return [{ id: call.id || `call_${i}`, name, args: typeof args === 'string' ? args : JSON.stringify(args ?? {}) }];
  });
  const text = (message.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const input = reply.usage?.prompt_tokens ?? sentChars / 4;
  const output = reply.usage?.completion_tokens ?? text.length / 4 + 40 * calls.length;
  return { text, calls, neurons: reply.usage?.neurons ?? input * NEURONS_PER_INPUT_TOKEN + output * NEURONS_PER_OUTPUT_TOKEN };
}
