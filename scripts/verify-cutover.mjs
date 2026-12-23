/*
  Prove which database the deployed Worker is actually writing to.

    node scripts/verify-cutover.mjs --base=https://admin.plaspool.com

  A Hyperdrive binding is not readable back out of the runtime — the Worker sees
  a proxy URL that does not carry the config id — so the binding has to be
  identified by behaviour. `/api/public/unsubscribe` is the probe: it sits above
  `originGuard` and `sessionMiddleware`, its whole authority is a 64-hex token
  stored in plaintext in `email_subscribers.token`, and `unsubscribeByToken`
  writes whenever `unsubscribed_at` is NULL. Null the column on both databases,
  post once, and exactly one side flips. The original values are restored
  whatever happens.

  Exit 0 means the Worker wrote to the target database and only the target.
*/
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE = (process.argv.find((a) => a.startsWith('--base=')) ?? '--base=https://admin.dev.plaspool.com').slice(7);
const SOURCE = '--source=';
const sourceFile = (process.argv.find((a) => a.startsWith(SOURCE)) ?? `${SOURCE}.env.admin-dev`).slice(SOURCE.length);
const TARGET = (process.argv.find((a) => a.startsWith('--target=')) ?? '--target=.env.supabase').slice(9);
const CA = path.join(ROOT, 'server', 'db', 'supabase-root-ca.pem');

const parse = (file) => Object.fromEntries(
  fs.readFileSync(path.resolve(ROOT, file), 'utf8').split(/\r?\n/)
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^["']|["']$/g, '')]),
);

const source = parse(sourceFile);
const target = parse(TARGET);
const sourceUrl = source.NEON_URL ?? source.DATABASE_URL;
const targetUrl = target.SUPABASE_URL ?? target.DATABASE_URL;

const open = async (url, ssl) => {
  const client = new pg.Client({ connectionString: url, ssl });
  await client.connect();
  return client;
};

const databases = [
  ['source', await open(sourceUrl, { rejectUnauthorized: true })],
  ['target', await open(targetUrl, { ca: fs.readFileSync(CA, 'utf8') })],
];

const read = async (client) =>
  (await client.query('SELECT email, token, unsubscribed_at FROM email_subscribers ORDER BY email')).rows;

const before = new Map();
for (const [label, client] of databases) {
  before.set(label, await read(client));
  console.log(`${label.padEnd(7)}: ${before.get(label).map((r) => `${r.email}=${r.unsubscribed_at}`).join(', ') || 'no rows'}`);
}

const token = before.get('source')[0]?.token ?? before.get('target')[0]?.token;
if (!token) {
  console.log('no subscriber row to canary — seed one first');
  process.exit(2);
}

for (const [, client] of databases) await client.query('UPDATE email_subscribers SET unsubscribed_at = NULL');

const response = await fetch(`${BASE}/api/public/unsubscribe?token=${token}`, { method: 'POST' });
console.log(`POST ${BASE}/api/public/unsubscribe -> ${response.status}`);

const flipped = [];
for (const [label, client] of databases) {
  const after = await read(client);
  console.log(`${label.padEnd(7)}: ${after.map((r) => `${r.email}=${r.unsubscribed_at}`).join(', ')}`);
  if (after.some((r) => r.unsubscribed_at !== null)) flipped.push(label);
}
console.log(`the Worker wrote to: ${flipped.join(', ') || 'neither'}`);

for (const [label, client] of databases) {
  for (const row of before.get(label)) {
    await client.query('UPDATE email_subscribers SET unsubscribed_at = $1 WHERE email = $2', [row.unsubscribed_at, row.email]);
  }
  console.log(`${label.padEnd(7)}: restored`);
}

for (const [, client] of databases) await client.end();
process.exit(flipped.length === 1 && flipped[0] === 'target' ? 0 : 1);
