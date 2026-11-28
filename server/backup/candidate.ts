import { discoverPostgresSchema, quotePostgresIdentifier, readPostgresSequences, type CatalogQuery } from '../db/catalog';
import { migrateIsolatedSchema, type IsolatedSqlClient } from '../db/schema-migrate';

export interface CloneStageToCandidateOptions {
  client: IsolatedSqlClient;
  stagingSchema: string;
  candidateSchema: string;
  migrationsFolder: string;
  expectedTableCount?: number;
}

export interface PromoteCandidateOptions {
  client: IsolatedSqlClient;
  candidateSchema: string;
  expectedGeneration: string;
  expectedAuthorityVersion: number;
  newGeneration: string;
  archiveHash: string;
  importId: string;
  now: number;
  disasterMode: true;
  acknowledgeDataLoss: true;
}

function rows<T>(value: unknown): T[] {
  return (value as { rows?: T[] }).rows ?? [];
}

function catalogFor(client: IsolatedSqlClient): CatalogQuery {
  return {
    async query<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
      return { rows: rows<T>(await client.query(text, params)) };
    },
  };
}

function quote(value: string): string {
  return quotePostgresIdentifier(value);
}

function assertSchema(value: string, prefix: 'pl_can_' | 'pl_ret_'): void {
  if (!new RegExp(`^${prefix}[a-z0-9_-]+$`).test(value)) throw new Error('Candidate/retired schema name is invalid');
}

function rewriteReferences(definition: string, stagingSchema: string, candidateSchema: string): string {
  const staged = quote(stagingSchema);
  const candidate = quote(candidateSchema);
  return definition
    .replaceAll(`${staged}.`, `${candidate}.`)
    .replace(new RegExp(`\\b${stagingSchema}\\.`, 'g'), `${candidate}.`);
}

export async function cloneStageToCandidate(
  options: CloneStageToCandidateOptions,
): Promise<{ candidateSchema: string; tables: number }> {
  assertSchema(options.candidateSchema, 'pl_can_');
  await migrateIsolatedSchema({
    client: options.client,
    schemaName: options.candidateSchema,
    migrationsFolder: options.migrationsFolder,
    expectedTableCount: options.expectedTableCount,
  });
  const inventory = await discoverPostgresSchema(catalogFor(options.client), options.stagingSchema);
  const candidateInventory = await discoverPostgresSchema(catalogFor(options.client), options.candidateSchema);
  if (inventory.tables.length !== candidateInventory.tables.length) {
    throw new Error('Staging and candidate table counts differ');
  }

  const candidate = quote(options.candidateSchema);
  const staging = quote(options.stagingSchema);
  await options.client.query('BEGIN');
  try {
    const tableList = inventory.tables.map((table) => `${candidate}.${quote(table.name)}`).join(', ');
  await options.client.query(`TRUNCATE ${tableList} CASCADE`);
  for (const table of inventory.tables) {
    await options.client.query(`ALTER TABLE ${candidate}.${quote(table.name)} DISABLE TRIGGER USER`);
  }
  const foreignKeys = candidateInventory.constraints.filter((constraint) => constraint.type === 'f');
  for (const constraint of foreignKeys) {
    await options.client.query(
      `ALTER TABLE ${candidate}.${quote(constraint.tableName)} DROP CONSTRAINT ${quote(constraint.name)}`,
    );
  }

  for (const table of inventory.tables) {
    const columns = table.columns.filter((column) => !column.isGenerated).map((column) => quote(column.name));
    if (columns.length === 0) continue;
    await options.client.query(
      `INSERT INTO ${candidate}.${quote(table.name)} (${columns.join(', ')})
       SELECT ${columns.join(', ')} FROM ${staging}.${quote(table.name)}`,
    );
  }

  const stagingForeignKeys = inventory.constraints.filter((constraint) => constraint.type === 'f');
  for (const constraint of stagingForeignKeys) {
    const definition = rewriteReferences(constraint.definition, options.stagingSchema, options.candidateSchema);
    await options.client.query(
      `ALTER TABLE ${candidate}.${quote(constraint.tableName)}
       ADD CONSTRAINT ${quote(constraint.name)} ${definition} NOT VALID`,
    );
  }
  for (const constraint of stagingForeignKeys) {
    await options.client.query(
      `ALTER TABLE ${candidate}.${quote(constraint.tableName)} VALIDATE CONSTRAINT ${quote(constraint.name)}`,
    );
  }
  for (const table of inventory.tables) {
    await options.client.query(`ALTER TABLE ${candidate}.${quote(table.name)} ENABLE TRIGGER USER`);
  }

  const sequences = await readPostgresSequences(catalogFor(options.client), options.stagingSchema);
  for (const sequence of sequences) {
    await options.client.query(
      'SELECT setval($1::regclass, $2::bigint, $3)',
      [`${options.candidateSchema}.${sequence.name}`, sequence.lastValue, sequence.isCalled],
    );
  }

  await options.client.query('COMMIT');
  return { candidateSchema: options.candidateSchema, tables: inventory.tables.length };
  } catch (error) {
    try {
      await options.client.query('ROLLBACK');
    } catch {
      // Preserve the clone failure.
    }
    throw error;
  }
}

export async function promoteCandidate(options: PromoteCandidateOptions): Promise<{
  generation: string;
  retiredSchema: string;
  authorityVersion: number;
}> {
  assertSchema(options.candidateSchema, 'pl_can_');
  if (options.disasterMode !== true || options.acknowledgeDataLoss !== true) {
    throw new Error('Candidate promotion requires explicit disaster-mode data-loss acknowledgement');
  }
  if (!/^[a-z0-9_-]+$/.test(options.newGeneration)) throw new Error('New generation is invalid');
  const retiredSchema = `pl_ret_${options.newGeneration}`;
  assertSchema(retiredSchema, 'pl_ret_');
  await options.client.query('BEGIN');
  try {
    const authority = rows<{
      generation: string;
      version: number | string;
      live_schema: string;
    }>(await options.client.query('SELECT generation, version, live_schema FROM plaspool_control.authority WHERE id = 1 FOR UPDATE'))[0];
    if (!authority || authority.generation !== options.expectedGeneration || Number(authority.version) !== options.expectedAuthorityVersion) {
      throw new Error('Authority version or generation does not match');
    }
    if (authority.live_schema !== 'public') throw new Error('Authority live schema is not public');
    const exists = rows<{ count: number }>(await options.client.query(
      `SELECT count(*)::int AS count FROM pg_namespace WHERE nspname = $1`,
      [options.candidateSchema],
    ))[0];
    if (!exists || exists.count !== 1) throw new Error('Candidate schema does not exist');

    await options.client.query(`ALTER SCHEMA public RENAME TO ${quote(retiredSchema)}`);
    await options.client.query(`ALTER SCHEMA ${quote(options.candidateSchema)} RENAME TO public`);
    await options.client.query(
      `UPDATE plaspool_control.authority
          SET generation = $1, retired_schema = $2, archive_hash = $3, import_id = $4,
              version = version + 1, updated_at = $5
        WHERE id = 1 AND version = $6 AND generation = $7`,
      [options.newGeneration, retiredSchema, options.archiveHash, options.importId, options.now, options.expectedAuthorityVersion, options.expectedGeneration],
    );
    await options.client.query(
      `UPDATE plaspool_control.barrier SET closed = false, generation = $1, updated_at = $2 WHERE id = 1`,
      [options.newGeneration, options.now],
    );
    await options.client.query('COMMIT');
    return { generation: options.newGeneration, retiredSchema, authorityVersion: options.expectedAuthorityVersion + 1 };
  } catch (error) {
    try {
      await options.client.query('ROLLBACK');
    } catch {
      // Preserve the promotion failure.
    }
    throw error;
  }
}
