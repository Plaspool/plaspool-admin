export const MODEL = '@cf/zai-org/glm-4.7-flash';
const NEURONS_PER_INPUT_TOKEN = 5_500 / 1e6;
const NEURONS_PER_OUTPUT_TOKEN = 36_400 / 1e6;

export interface AiBinding {
  run: (model: string, input: Record<string, unknown>) => Promise<unknown>;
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
  a: { messages: ModelMessage[]; tools: unknown[]; mayCall: boolean },
): Promise<ModelReply> {
  const input = {
    messages: a.messages,
    tools: a.tools,
    tool_choice: a.mayCall ? 'auto' : 'none',
    max_completion_tokens: 700,
    temperature: 0.2,
    chat_template_kwargs: { enable_thinking: false },
  };
  return readReply(await ai.run(MODEL, input), JSON.stringify(a.messages).length + JSON.stringify(a.tools).length);
}

interface RawReply {
  choices?: {
    message?: {
      content?: string | null;
      tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[] | null;
    };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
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
  return { text, calls, neurons: input * NEURONS_PER_INPUT_TOKEN + output * NEURONS_PER_OUTPUT_TOKEN };
}
