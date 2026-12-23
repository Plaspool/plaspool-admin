/**
 * The invariants that keep `admin.plaspool.com` out of an automatic deploy path.
 *
 * These workflows were written to a decision, not a guess: staging may deploy on
 * merge, production may not, because `wrangler.jsonc` on master still declares
 * env.prod's Hyperdrive binding as `REPLACE_WITH_HYPERDRIVE_CONFIG_ID`. A deploy
 * with that placeholder uploads a Worker whose database binding resolves to
 * nothing and promotes it into live traffic — a green run that takes the admin
 * down. The preflight step in deploy-production.yml is the guard, and a guard
 * someone can delete in review is not a guard.
 *
 * So the properties are asserted here, in the same style as `deploy.test.ts`:
 * read the shipped config and exercise it, rather than trusting that the file
 * still says what it said today. Every test below is one edit away from being
 * bypassed by accident, which is the whole point.
 *
 * The `triggers()` helper is exercised from both sides on purpose — a parser that
 * always returned an empty string would pass every negative assertion below, which
 * is exactly how a config test goes green while proving nothing.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const workflow = (name: string): string =>
  readFileSync(`.github/workflows/${name}`, 'utf8');

const staging = workflow('deploy-staging.yml');
const production = workflow('deploy-production.yml');
const secrets = workflow('sync-secrets.yml');
const cfDeploy = readFileSync('scripts/cf-deploy.ts', 'utf8');

/**
 * The body of the top-level `on:` block.
 *
 * Deliberately not a YAML parse: `on` is a YAML 1.1 boolean, so a parser hands
 * back a key of `true` and the lookup silently misses. Indented lines until the
 * next column-0 key is the whole rule Actions uses.
 */
function triggers(yml: string): string {
  const lines = yml.split(/\r?\n/);
  const start = lines.findIndex((line) => line === 'on:');
  expect(start, 'workflow has no top-level `on:` block').toBeGreaterThan(-1);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') continue;
    if (!/^\s/.test(line)) break;
    body.push(line);
  }
  return body.join('\n');
}

describe('admin production deploy', () => {
  it('has no automatic trigger', () => {
    const block = triggers(production);
    expect(block).toContain('workflow_dispatch:');
    expect(block).not.toContain('push:');
    expect(block).not.toContain('schedule:');
  });

  it('demands a statement about migrations, with no default', () => {
    expect(production).toMatch(/migrations_applied:/);
    // A default of 'yes' would make the gate a formality.
    expect(production).toMatch(/options: \['no', 'yes'\]/);
    expect(production).not.toMatch(/migrations_applied:[\s\S]{0,200}default: yes/);
  });

  it('refuses a placeholder binding id before it builds', () => {
    expect(production).toMatch(/grep -q 'REPLACE_WITH_' wrangler\.jsonc/);
    const preflight = production.indexOf('- name: Preflight');
    const deploy = production.indexOf('- name: Deploy (--env prod)');
    expect(preflight).toBeGreaterThan(-1);
    expect(preflight).toBeLessThan(deploy);
  });

  it('deploys the Worker rather than the Vercel path', () => {
    expect(production).toMatch(/npm run cf:deploy -- --env prod/);
    expect(production).not.toContain('vercel deploy');
  });
});

describe('admin staging deploy', () => {
  it('is fed by master, the only integration branch this repo has', () => {
    const block = triggers(staging);
    expect(block).toContain('push:');
    expect(block).toMatch(/branches: \[master\]/);
  });

  it('can only reach the dev environment', () => {
    expect(staging).toMatch(/npm run cf:deploy -- --env dev/);
    expect(staging).not.toMatch(/npm run cf:deploy -- --env prod/);
    // --yes is what clears cf-deploy.ts's prod guard; staging must never carry it.
    expect(staging).not.toMatch(/run: npm run cf:deploy.*--yes/);
  });

  it('reads credentials from an environment, not repo scope', () => {
    expect(staging).toMatch(/^\s{4}environment: staging$/m);
    expect(production).toMatch(/^\s{4}environment: production$/m);
    expect(secrets).toMatch(/^\s{4}environment: \$\{\{ inputs\.environment \}\}$/m);
  });
});

describe('secret sync', () => {
  it('prints the plan before it pushes anything', () => {
    expect(secrets).toMatch(/--env "\$\{WRANGLER_ENV\}" --check/);
    expect(secrets).toMatch(/if: \$\{\{ inputs\.apply \}\}/);
    expect(secrets).toMatch(/--secrets-only/);
  });

  it('is manual, and defaults to not applying', () => {
    const block = triggers(secrets);
    expect(block).toContain('workflow_dispatch:');
    expect(block).not.toContain('push:');
    expect(secrets).toMatch(/apply:[\s\S]{0,200}default: false/);
  });
});

describe('cf-deploy --secrets-only', () => {
  it('exits before the build and the deploy', () => {
    const exit = cfDeploy.indexOf('--secrets-only: no build, no deploy');
    const build = cfDeploy.indexOf('if (!skipBuild)');
    const deploy = cfDeploy.indexOf("wrangler(['deploy'");
    expect(exit).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(-1);
    expect(exit).toBeLessThan(build);
    expect(exit).toBeLessThan(deploy);
  });
});
