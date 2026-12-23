/*
  Build and deploy plaspool-admin to Cloudflare Workers, carrying the
  environment over from the gitignored Vercel dump.

    npm run cf:deploy:stage                      # dev environment
    npm run cf:deploy:prod                       # prod environment
    npm run cf:deploy -- --secrets               # push bindings first
    npm run cf:deploy -- --env dev --check        # print the plan, run nothing
    npm run cf:deploy -- --env dev --secrets-only # push secrets, ship no build
*/
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const WRANGLER = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

/** Owned by `wrangler.jsonc` or by the Hyperdrive binding, so a secret would only
 *  shadow it with a stale copy. */
const NOT_A_SECRET = new Set([
  'DATABASE_URL',
  'APP_ORIGINS',
  'NODE_ENV',
  'PORT',
  'VITE_CLERK_PUBLISHABLE_KEY',
  'VAPID_PUBLIC_KEY',
  'VAPID_PRIVATE_KEY',
  'VAPID_SUBJECT',
]);

const isNoise = (key: string): boolean =>
  /^(VERCEL|TURBO|NX|npm_config|CF_)/.test(key) || key.startsWith('_');

/* What `vercel env pull` writes for a value the caller may not read. It is a
   placeholder, not a credential, and it is non-empty — so pushing it turns an
   unconfigured feature into a configured-with-junk one instead of leaving it
   inert, and `SESSION_SECRET` fails its length check at boot. */
const isRedacted = (value: string): boolean => /^\[SENSITIVE/i.test(value);

function parseEnvFile(file: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, '').trim();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1);
    }
    values.set(key, value);
  }
  return values;
}

function wrangler(args: string[], input?: string): void {
  const run = spawnSync(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    input,
    stdio: input === undefined ? 'inherit' : ['pipe', 'pipe', 'inherit'],
  });
  if (run.status !== 0) {
    throw new Error(`wrangler ${args.join(' ')} exited ${run.status ?? 'signal'}`);
  }
}

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const at = argv.indexOf(`--${name}`);
  return at !== -1 && argv[at + 1] ? argv[at + 1] : fallback;
};

const envName = flag('env', 'dev');
const check = argv.includes('--check');
const pushSecrets = argv.includes('--secrets');
const skipBuild = argv.includes('--no-build');
const confirmed = argv.includes('--yes');
/* Rotate a credential without shipping a branch. `--secrets` already pushes, but
 * only as a prelude to a build and deploy, so a secret refresh used to cost a
 * whole release. Each put still promotes a version — see the note in
 * .github/workflows/sync-secrets.yml about why that is not in the deploy path. */
const secretsOnly = argv.includes('--secrets-only');

if (!['dev', 'prod'].includes(envName)) {
  console.error(`\n  x unknown environment "${envName}" — expected dev or prod\n`);
  process.exit(1);
}

/* env.prod owns a custom_domain route for admin.plaspool.com. Attaching it moves
   the host off Vercel at deploy time, mid-session, while Vercel is still the
   intended production until the cutover is signed off. */
if (envName === 'prod' && !check && !confirmed) {
  console.error('\n  x prod deploy not confirmed. This attaches the custom domain');
  console.error('    admin.plaspool.com to the Worker, which takes the host over');
  console.error('    from Vercel. Re-run with --yes when the cutover is intended.\n');
  process.exit(1);
}

const candidates = [`.env.admin-${envName}`, '.env.cloudflare', `.env.admin-${envName}.local`];
const file = candidates.map((f) => path.join(ROOT, f)).find((f) => existsSync(f));
if (!file) {
  console.error(`\n  x no credential file found. Looked for:\n    ${candidates.join('\n    ')}\n`);
  process.exit(1);
}

const values = parseEnvFile(file);
const redacted = [...values].filter(([, v]) => isRedacted(v)).map(([k]) => k);
const secrets = [...values].filter(
  ([k, v]) => v !== '' && !isRedacted(v) && !NOT_A_SECRET.has(k) && !isNoise(k),
);
const buildOnly = [...values].filter(([k]) => k.startsWith('VITE_') && !isNoise(k));

for (const [key, value] of values) {
  if (!process.env[key]) process.env[key] = value;
}

console.log(`\n  CLOUDFLARE deploy`);
console.log(`  environment ${envName}`);
console.log(`  file        ${path.basename(file)} (${values.size} variables)`);
console.log(`  build vars  ${buildOnly.map(([k]) => k).join(', ') || 'none'}`);
console.log(`  secrets     ${secrets.length} (${secrets.map(([k]) => k).join(', ')})`);
if (redacted.length) {
  console.log(`  skipped     ${redacted.length} redacted: ${redacted.join(', ')}`);
}

if (check) {
  console.log('\n  --check: nothing was run.\n');
  process.exit(0);
}

if (pushSecrets || secretsOnly) {
  for (const [key, value] of secrets) {
    process.stdout.write(`  secret      ${key} (${value.length}) ... `);
    try {
      wrangler(['secret', 'put', key, '--env', envName], value);
      console.log('ok');
    } catch (err) {
      console.log('FAILED');
      throw err;
    }
  }
}

if (secretsOnly) {
  console.log('\n  --secrets-only: no build, no deploy.\n');
  process.exit(0);
}

if (!skipBuild) {
  const run = (entry: string, args: string[]): void => {
    execFileSync(process.execPath, [path.join(ROOT, 'node_modules', entry), ...args], {
      cwd: ROOT,
      stdio: 'inherit',
      env: process.env,
    });
  };
  run('typescript/bin/tsc', ['-b']);
  run('vite/bin/vite.js', ['build']);
  run('vite/bin/vite.js', ['build', '--config', path.join(ROOT, 'vite.server.config.ts')]);
}

wrangler(['deploy', '--env', envName]);
console.log('');
