import type { McpServer } from '@modelcontextprotocol/server';
import { ZodError, z } from 'zod';
import { BadRequestError, NotFoundError } from '../repo/errors';
import { isDatabaseDown } from '../db/client';
import { CallError } from './internal';

export const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

interface Hints {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface Drawn {
  answer: unknown;
  draw: Record<string, unknown>;
}

const MAX_CHARS = 60_000;

/** The assistant reads this, so it says how to carry on as well as what happened. */
function calm(status: number): string {
  const what =
    status === 429
      ? 'PlaSpool is very busy right now.'
      : status === 503
        ? 'PlaSpool is taking a short break.'
        : 'Something went wrong on PlaSpool’s side.';
  return `${what} Tell the user calmly and suggest trying again in a few minutes. Do not keep retrying. If this was an order, payment or other change, check whether it went through before doing it again.`;
}

function explain(cause: unknown): string {
  if (cause instanceof CallError && (cause.status === 429 || cause.status >= 500)) return calm(cause.status);
  if (isDatabaseDown(cause)) return calm(503);
  if (cause instanceof CallError) return `The shop refused that (${cause.status}): ${JSON.stringify(cause.body)}`;
  if (cause instanceof NotFoundError) return 'Not found.';
  if (cause instanceof BadRequestError) return `The shop refused that: ${cause.message}`;
  if (cause instanceof ZodError) return z.prettifyError(cause);
  /* Anything thrown as a plain Error by a tool was written for the reader. Every
     other class is ours or a driver's, and its text stays in the logs. */
  if (cause instanceof Error && cause.constructor === Error && !('code' in cause) && !cause.cause) return cause.message;
  console.error('[mcp] tool failed', cause instanceof Error ? cause.name : 'unknown');
  return calm(500);
}

export function tool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  a: {
    description: string;
    input: S;
    hints: Hints;
    run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>;
    /** A page that draws the answer, and the data it draws. `run` then answers with both. */
    ui?: { uri: string; schema: z.ZodObject };
  },
): void {
  const title = (name[0]!.toUpperCase() + name.slice(1)).replace(/_/g, ' ').replace(/\b3d\b/, '3D');
  server.registerTool(
    name,
    {
      title,
      description: a.description,
      inputSchema: z.object(a.input),
      annotations: { title, ...a.hints },
      ...(a.ui ? { outputSchema: a.ui.schema, _meta: { ui: { resourceUri: a.ui.uri }, 'openai/outputTemplate': a.ui.uri } } : {}),
    },
    async (args) => {
      try {
        const answer = await a.run(args as z.infer<z.ZodObject<S>>);
        const drawn = a.ui ? (answer as Drawn) : null;
        const body = JSON.stringify(drawn ? drawn.answer : answer);
        const text =
          body.length > MAX_CHARS ? `${body.slice(0, MAX_CHARS)}\n[cut short: ask for less with limit or a filter]` : body;
        return {
          content: [{ type: 'text' as const, text }],
          ...(drawn ? { structuredContent: drawn.draw } : {}),
        };
      } catch (cause) {
        return { isError: true, content: [{ type: 'text' as const, text: explain(cause) }] };
      }
    },
  );
}
