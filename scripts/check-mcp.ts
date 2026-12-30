import type { McpServer } from '@modelcontextprotocol/server';
import { COVERED, NOT_NEEDED, NOT_YET } from '../server/mcp/coverage';
import { HOW_TO_IDS } from '../server/mcp/how-to';
import { Task } from '../server/mcp/plans';

/* Building the app reads the environment but opens no connection. */
Object.assign(process.env, { DATABASE_URL: 'postgres://unused', SESSION_SECRET: 'unused'.repeat(8), APP_ORIGINS: 'https://unused' });
const { createApp } = await import('../server/index');
const { RESOURCES, registerAdminTools } = await import('../server/mcp/admin-tools');
const { registerFullTools } = await import('../server/mcp/full-tools');
const { registerAccountTools } = await import('../server/mcp/account-tools');
const { registerShopTools } = await import('../server/mcp/shop-tools');

const shapeOf = (route: string) => route.replace(/:\w+/g, ':');
const routes = new Set(
  createApp()
    .routes.filter((r) => r.method !== 'ALL' && r.method !== 'OPTIONS')
    .map((r) => `${r.method} ${r.path.replace(/^\/api(?=\/)/, '')}`),
);

const tools = new Set<string>();
const recorder = { registerTool: (name: string) => tools.add(name), registerResource: () => undefined } as unknown as McpServer;
registerAdminTools(recorder, { user: {} } as Parameters<typeof registerAdminTools>[1]);
registerFullTools(recorder, { user: {} } as Parameters<typeof registerFullTools>[1]);
registerAccountTools(recorder, { customer: {}, prints: true } as Parameters<typeof registerAccountTools>[1]);
registerShopTools(recorder, { customer: {}, prints: true } as Parameters<typeof registerShopTools>[1]);
const known = new Set([
  ...tools,
  ...Object.keys(RESOURCES).map((name) => `read_store:${name}`),
  ...Task.options.map((option) => `guide_money_action:${option.shape.task.value}`),
  ...HOW_TO_IDS.map((name) => `how_to:${name}`),
]);

const covered = Object.values(COVERED).flat();
const notNeeded = Object.values(NOT_NEEDED).flat();
const seen = new Set([...covered, ...notNeeded, ...NOT_YET]);
const shapes = new Set([...routes].map(shapeOf));
const problems = [
  ...[...routes].filter((r) => !seen.has(r)).map((r) => `No MCP decision for: ${r}`),
  ...[...seen].filter((r) => !routes.has(r)).map((r) => `Listed but no longer in the app: ${r}`),
  ...[...covered, ...notNeeded].filter((r) => NOT_YET.includes(r) || (covered.includes(r) && notNeeded.includes(r))).map((r) => `In more than one list: ${r}`),
  ...Object.keys(COVERED).filter((name) => !known.has(name)).map((name) => `No such MCP tool or guide: ${name}`),
  ...[...known]
    .filter((name) => !COVERED[name] && !name.includes(':') && !['read_store', 'guide_money_action', 'find_action', 'do_action', 'write_post'].includes(name))
    .map((name) => `MCP tool with no route listed: ${name}`),
  ...Object.entries(RESOURCES)
    .filter(([, path]) => !shapes.has(shapeOf(`GET ${path}`)))
    .map(([name, path]) => `read_store ${name} reads a route that does not exist: ${path}`),
];

if (problems.length) {
  for (const problem of problems) console.error(process.env.GITHUB_ACTIONS ? `::error::${problem}` : problem);
  console.error('\nEvery route needs a line in server/mcp/coverage.ts: COVERED (add the tool or guide first), NOT_NEEDED (say why) or NOT_YET.');
  process.exit(1);
}
console.log(`MCP coverage: ${routes.size} routes, ${NOT_YET.length} still to build.`);
process.exit(0);
