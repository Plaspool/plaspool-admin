/*
  Run the staging Worker locally against the bound Hyperdrive config.

    npm run cf:dev                      # http://127.0.0.1:8788
    npm run cf:dev -- --port 8799       # extra flags go to wrangler

  `wrangler dev` refuses to boot with a Hyperdrive binding unless it is told
  where local traffic goes, and it only looks at the process environment and at
  `localConnectionString` in the config — never at `.dev.vars`. The connection
  string is a credential, so it stays in the gitignored credential file and this
  script puts it where wrangler will read it.
*/
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const WRANGLER = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const BINDING = 'HYPERDRIVE';
const VAR = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${BINDING}`;

// Supabase's pooler is signed by a private root, so the local connection needs
// the checked-in anchor in the trust store. `sslmode=require` verifies.
const CA = path.join(ROOT, 'server', 'db', 'supabase-root-ca.pem');
if (!process.env.NODE_EXTRA_CA_CERTS && existsSync(CA)) process.env.NODE_EXTRA_CA_CERTS = CA;

if (!process.env[VAR]) {
  const file = ['.dev.vars', '.env.admin-dev', '.env.admin-prod']
    .map((name) => path.join(ROOT, name))
    .find((f) => existsSync(f));
  if (!file) {
    console.error('\n  x no credential file found. Looked for .dev.vars, .env.admin-dev, .env.admin-prod\n');
    process.exit(1);
  }
  const line = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .find((l) => new RegExp(`^\\s*(?:export\\s+)?(?:${VAR}|DATABASE_URL)\\s*=`).test(l));
  const value = line?.slice(line.indexOf('=') + 1).trim().replace(/^["'](.*)["']$/, '$1');
  if (!value || /^\[SENSITIVE/i.test(value)) {
    console.error(`\n  x ${path.basename(file)} carries no usable ${BINDING} connection string\n`);
    process.exit(1);
  }
  process.env[VAR] = value;
  console.log(`  local ${BINDING} -> ${path.basename(file)}`);
}

const run = spawnSync(process.execPath, [WRANGLER, 'dev', '--env', 'dev', ...process.argv.slice(2)], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
});
process.exit(run.status ?? 1);
