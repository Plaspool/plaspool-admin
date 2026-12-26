import type { McpServer } from '@modelcontextprotocol/server';
import { ZodError, z } from 'zod';
import { BadRequestError, NotFoundError } from '../repo/errors';
import { CallError } from './internal';

export const READ = { readOnlyHint: true, openWorldHint: false } as const;
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

interface Hints {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

const MAX_CHARS = 60_000;

function explain(cause: unknown): string {
  if (cause instanceof CallError) return `The shop refused that (${cause.status}): ${JSON.stringify(cause.body)}`;
  if (cause instanceof NotFoundError) return 'Not found.';
  if (cause instanceof BadRequestError) return `The shop refused that: ${cause.message}`;
  if (cause instanceof ZodError) return z.prettifyError(cause);
  /* Anything thrown as a plain Error by a tool was written for the reader. Every
     other class is ours or a driver's, and its text stays in the logs. */
  if (cause instanceof Error && cause.constructor === Error && !('code' in cause) && !cause.cause) return cause.message;
  console.error('[mcp] tool failed', cause instanceof Error ? cause.name : 'unknown');
  return 'Something went wrong on our side. Try again in a moment.';
}

export function tool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  a: {
    description: string;
    input: S;
    hints: Hints;
    run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>;
  },
): void {
  const title = (name[0]!.toUpperCase() + name.slice(1)).replace(/_/g, ' ').replace(/\b3d\b/, '3D');
  server.registerTool(
    name,
    { title, description: a.description, inputSchema: z.object(a.input), annotations: { title, ...a.hints } },
    async (args) => {
      try {
        const body = JSON.stringify(await a.run(args as z.infer<z.ZodObject<S>>));
        const text =
          body.length > MAX_CHARS ? `${body.slice(0, MAX_CHARS)}\n[cut short: ask for less with limit or a filter]` : body;
        return { content: [{ type: 'text' as const, text }] };
      } catch (cause) {
        return { isError: true, content: [{ type: 'text' as const, text: explain(cause) }] };
      }
    },
  );
}
