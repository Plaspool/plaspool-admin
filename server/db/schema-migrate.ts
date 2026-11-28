import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJournal } from './replay';

export interface IsolatedSqlClient {
  query(text: string, params?: unknown[]): Promise<unknown>;
}

export interface MigrateIsolatedSchemaOptions {
  client: IsolatedSqlClient;
  schemaName: string;
  migrationsFolder: string;
  expectedTableCount?: number;
  controlSchema?: string;
}

const CONTROL_MIGRATION_TAGS = new Set(['1340_database_backup_control']);

function quoteIdentifier(value: string): string {
  if (value.length === 0 || value.includes('\0')) throw new Error('Schema name is invalid');
  return `"${value.replace(/"/g, '""')}"`;
}

function assertSchemaName(schemaName: string): void {
  if (!/^pl_(?:stg|can)_[a-z0-9_]+$/.test(schemaName)) {
    throw new Error('Isolated schema name must use pl_stg_<id> or pl_can_<id>');
  }
}

function rewritePublicReferences(sql: string, schemaName: string): string {
  const quoted = quoteIdentifier(schemaName);
  return sql
    .replace(/"public"\./g, `${quoted}.`)
    .replace(/\bpublic\./g, `${quoted}.`);
}

async function ensureControlLedger(client: IsolatedSqlClient, controlSchema: string): Promise<void> {
  const schema = quoteIdentifier(controlSchema);
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (
       schema_name text NOT NULL,
       tag text NOT NULL,
       hash text NOT NULL,
       applied_at bigint NOT NULL,
       PRIMARY KEY (schema_name, tag)
     )`,
  );
}

export async function migrateIsolatedSchema(
  options: MigrateIsolatedSchemaOptions,
): Promise<{ applied: string[]; skipped: string[] }> {
  assertSchemaName(options.schemaName);
  const controlSchema = options.controlSchema ?? 'plaspool_control';
  const quotedSchema = quoteIdentifier(options.schemaName);
  const quotedControl = quoteIdentifier(controlSchema);
  await ensureControlLedger(options.client, controlSchema);
  await options.client.query(`CREATE SCHEMA IF NOT EXISTS ${quotedSchema}`);

  const journal = readJournal(options.migrationsFolder);
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const entry of journal) {
    if (CONTROL_MIGRATION_TAGS.has(entry.tag)) continue;
    const file = await readFile(join(options.migrationsFolder, `${entry.tag}.sql`));
    const hash = createHash('sha256').update(file).digest('hex');
    const existing = await options.client.query(
      `SELECT hash FROM ${quotedControl}.schema_migrations WHERE schema_name = $1 AND tag = $2`,
      [options.schemaName, entry.tag],
    ) as { rows?: Array<{ hash: string }> };
    const priorHash = existing.rows?.[0]?.hash;
    if (priorHash) {
      if (priorHash !== hash) throw new Error(`Staging migration hash mismatch for ${entry.tag}`);
      skipped.push(entry.tag);
      continue;
    }

    const sql = rewritePublicReferences(file.toString('utf8'), options.schemaName);
    const statements = sql
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
    await options.client.query('BEGIN');
    try {
      await options.client.query(`SET LOCAL search_path TO ${quotedSchema}, pg_catalog`);
      for (const statement of statements) await options.client.query(statement);
      await options.client.query(
        `INSERT INTO ${quotedControl}.schema_migrations (schema_name, tag, hash, applied_at)
         VALUES ($1, $2, $3, $4)`,
        [options.schemaName, entry.tag, hash, Date.now()],
      );
      await options.client.query('COMMIT');
      applied.push(entry.tag);
    } catch (error) {
      try {
        await options.client.query('ROLLBACK');
      } catch {
        // Preserve the migration failure.
      }
      throw error;
    }
  }

  if (options.expectedTableCount !== undefined) {
    const result = await options.client.query(
      `SELECT count(*)::int AS count FROM pg_class c
         JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relkind IN ('r','p')`,
      [options.schemaName],
    ) as { rows?: Array<{ count: number }> };
    const count = Number(result.rows?.[0]?.count);
    if (count !== options.expectedTableCount) {
      throw new Error(`Isolated schema table count mismatch: expected ${options.expectedTableCount}, found ${count}`);
    }
  }

  return { applied, skipped };
}
