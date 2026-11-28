import { Readable } from 'node:stream';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Client } from 'pg';
import {
  discoverPostgresSchema,
  quotePostgresIdentifier,
  readPostgresSequences,
  type CatalogQuery,
  type PostgresConstraint,
} from '../db/catalog';
import { migrateIsolatedSchema, type IsolatedSqlClient } from '../db/schema-migrate';
import { readMigrationIdentity, type PostgresExportManifest } from './postgres-export';
import type { ArchiveFrame, DecodedStreamingArchive } from './stream';

export type PostgresTableDataSource =
  | { data: Uint8Array }
  | { path: string; sizeBytes: number };

export interface ArchiveTableLoader {
  loadTable(input: {
    schemaName: string;
    tableName: string;
    columns: string[];
    source: PostgresTableDataSource;
  }): Promise<void>;
}

export interface RestorePostgresArchiveOptions {
  client: IsolatedSqlClient;
  archive: DecodedStreamingArchive;
  importId: string;
  migrationsFolder: string;
  loader: ArchiveTableLoader;
  expectedTableCount?: number;
}

export interface VerifiedStage {
  schemaName: string;
  manifest: PostgresExportManifest;
  rowCounts: Record<string, number>;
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

export function parsePostgresManifest(data: Uint8Array, archiveId: string): PostgresExportManifest {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    throw new Error('Postgres archive manifest is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Postgres archive manifest is invalid');
  const manifest = value as Partial<PostgresExportManifest>;
  if (manifest.format !== 'plaspool-postgres/v1') throw new Error('Postgres archive format is unsupported');
  if (manifest.archiveId !== archiveId) throw new Error('Postgres archive identity does not match');
  if (!Array.isArray(manifest.tables) || !Array.isArray(manifest.sequences) || !Array.isArray(manifest.migrations)) {
    throw new Error('Postgres archive manifest is incomplete');
  }
  return manifest as PostgresExportManifest;
}

export function groupTableFrames(
  frames: ArchiveFrame[],
  manifest: PostgresExportManifest,
): Map<string, Uint8Array> {
  const known = new Set(manifest.tables.map((table) => table.name));
  const grouped = new Map<string, Map<number, Uint8Array>>();
  for (const frame of frames) {
    const match = /^table:(.+):(\d+)$/.exec(frame.type);
    if (!match) continue;
    const tableName = match[1];
    const index = Number(match[2]);
    if (!known.has(tableName)) throw new Error(`Postgres archive contains unknown table frame: ${tableName}`);
    const chunks = grouped.get(tableName) ?? new Map<number, Uint8Array>();
    if (chunks.has(index)) throw new Error(`Postgres archive contains duplicate chunk for ${tableName}:${index}`);
    chunks.set(index, frame.data);
    grouped.set(tableName, chunks);
  }

  const output = new Map<string, Uint8Array>();
  for (const table of manifest.tables) {
    if (table.chunks === 0) {
      output.set(table.name, new Uint8Array());
      continue;
    }
    const chunks = grouped.get(table.name);
    if (!chunks) throw new Error(`Postgres archive is missing table frames for ${table.name}`);
    const ordered: Uint8Array[] = [];
    for (let index = 0; index < table.chunks; index += 1) {
      const chunk = chunks.get(index);
      if (!chunk) throw new Error(`Postgres archive is missing chunk ${table.name}:${index}`);
      ordered.push(chunk);
    }
    if (chunks.size !== table.chunks) throw new Error(`Postgres archive has extra chunks for ${table.name}`);
    const length = ordered.reduce((total, chunk) => total + chunk.byteLength, 0);
    const data = new Uint8Array(length);
    let offset = 0;
    for (const chunk of ordered) {
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    output.set(table.name, data);
  }
  return output;
}

async function disableControls(
  client: IsolatedSqlClient,
  schemaName: string,
  constraints: PostgresConstraint[],
): Promise<void> {
  const schema = quote(schemaName);
  for (const constraint of constraints.filter((entry) => entry.type === 'f')) {
    await client.query(
      `ALTER TABLE ${schema}.${quote(constraint.tableName)} DROP CONSTRAINT ${quote(constraint.name)}`,
    );
  }
  const inventory = await discoverPostgresSchema(catalogFor(client), schemaName);
  for (const table of inventory.tables) {
    await client.query(`ALTER TABLE ${schema}.${quote(table.name)} DISABLE TRIGGER USER`);
  }
}

async function restoreControls(
  client: IsolatedSqlClient,
  schemaName: string,
  constraints: PostgresConstraint[],
): Promise<void> {
  const schema = quote(schemaName);
  for (const constraint of constraints.filter((entry) => entry.type === 'f')) {
    const definition = constraint.definition.replaceAll(`${schema}.`, `${schema}.`);
    await client.query(
      `ALTER TABLE ${schema}.${quote(constraint.tableName)}
       ADD CONSTRAINT ${quote(constraint.name)} ${definition} NOT VALID`,
    );
  }
  for (const constraint of constraints.filter((entry) => entry.type === 'f')) {
    await client.query(
      `ALTER TABLE ${schema}.${quote(constraint.tableName)} VALIDATE CONSTRAINT ${quote(constraint.name)}`,
    );
  }
  const inventory = await discoverPostgresSchema(catalogFor(client), schemaName);
  for (const table of inventory.tables) {
    await client.query(`ALTER TABLE ${schema}.${quote(table.name)} ENABLE TRIGGER USER`);
  }
}

interface RestoreManifestOptions {
  client: IsolatedSqlClient;
  manifest: PostgresExportManifest;
  tableData: Map<string, PostgresTableDataSource>;
  importId: string;
  migrationsFolder: string;
  loader: ArchiveTableLoader;
  expectedTableCount?: number;
}

async function restoreManifest(options: RestoreManifestOptions): Promise<VerifiedStage> {
  const manifest = options.manifest;
  const schemaName = `pl_stg_${options.importId.replace(/-/g, '')}`;
  if (!/^pl_stg_[a-z0-9]+$/.test(schemaName)) throw new Error('Import ID cannot form a safe staging schema');
  await migrateIsolatedSchema({
    client: options.client,
    schemaName,
    migrationsFolder: options.migrationsFolder,
    expectedTableCount: options.expectedTableCount ?? manifest.tables.length,
  });
  const inventory = await discoverPostgresSchema(catalogFor(options.client), schemaName);
  const targetTables = new Set(inventory.tables.map((table) => table.name));
  const archiveTables = new Set(manifest.tables.map((table) => table.name));
  if (targetTables.size !== archiveTables.size || [...targetTables].some((name) => !archiveTables.has(name))) {
    throw new Error('Archive table set does not match the target schema');
  }
  for (const table of manifest.tables) {
    const target = inventory.tables.find((entry) => entry.name === table.name);
    const targetColumns = target?.columns.filter((column) => !column.isGenerated).map((column) => column.name) ?? [];
    const archiveColumns = table.columns.filter((column) => !column.isGenerated).map((column) => column.name);
    if (targetColumns.join('\n') !== archiveColumns.join('\n')) throw new Error(`Archive columns do not match target table ${table.name}`);
  }
  const targetSequences = await readPostgresSequences(catalogFor(options.client), schemaName);
  const archiveSequenceNames = new Set(manifest.sequences.map((sequence) => sequence.name));
  if (targetSequences.length !== archiveSequenceNames.size || targetSequences.some((sequence) => !archiveSequenceNames.has(sequence.name))) {
    throw new Error('Archive sequence set does not match the target schema');
  }
  const currentMigrations = await readMigrationIdentity(options.migrationsFolder);
  if (JSON.stringify(currentMigrations) !== JSON.stringify(manifest.migrations)) {
    throw new Error('Archive migration identity does not match the target schema');
  }
  await options.client.query('BEGIN');
  try {
    const schema = quote(schemaName);
  const tableList = inventory.tables.map((table) => `${schema}.${quote(table.name)}`).join(', ');
  await options.client.query(`TRUNCATE ${tableList} CASCADE`);
  await disableControls(options.client, schemaName, inventory.constraints);

  for (const table of manifest.tables) {
    const source = options.tableData.get(table.name);
    if (!source) throw new Error(`Postgres archive data is missing for ${table.name}`);
    const columns = table.columns.filter((column) => !column.isGenerated).map((column) => column.name);
    await options.loader.loadTable({ schemaName, tableName: table.name, columns, source });
  }

  await restoreControls(options.client, schemaName, inventory.constraints);
  for (const sequence of manifest.sequences) {
    await options.client.query('SELECT setval($1::regclass, $2::bigint, $3)', [
      `${schemaName}.${sequence.name}`,
      sequence.lastValue,
      sequence.isCalled,
    ]);
  }

  const rowCounts: Record<string, number> = {};
  for (const table of manifest.tables) {
    const result = rows<{ count: number }>(await options.client.query(
      `SELECT count(*)::int AS count FROM ${schema}.${quote(table.name)}`,
    ))[0];
    const count = Number(result?.count);
    if (count !== table.rowCount) throw new Error(`Staging row count mismatch for ${table.name}`);
    rowCounts[table.name] = count;
  }

  // Archive fidelity is proved before the restore policy invalidates credentials.
  // Side-effecting queues remain paused because promotion is disabled until a
  // generation-checked cutover protocol is implemented.
  const authTables = ['sessions', 'shop_customer_sessions', 'auth_login_challenges', 'password_resets', 'auth_attempts', 'invites', 'ownership_transfers', 'shop_auth_assertions'];
  for (const table of authTables) {
    if (inventory.tables.some((entry) => entry.name === table)) {
      await options.client.query(`TRUNCATE ${schema}.${quote(table)} CASCADE`);
    }
  }

  await options.client.query('COMMIT');
  return { schemaName, manifest, rowCounts };
  } catch (error) {
    try {
      await options.client.query('ROLLBACK');
    } catch {
      // Preserve the restore failure.
    }
    throw error;
  }
}

export async function restorePostgresArchive(
  options: RestorePostgresArchiveOptions,
): Promise<VerifiedStage> {
  const manifestFrame = options.archive.frames.find((frame) => frame.type === 'manifest');
  if (!manifestFrame) throw new Error('Postgres archive manifest frame is missing');
  const manifest = parsePostgresManifest(manifestFrame.data, options.archive.archiveId);
  const tableData = new Map<string, PostgresTableDataSource>();
  for (const [name, data] of groupTableFrames(options.archive.frames, manifest)) tableData.set(name, { data });
  return restoreManifest({ ...options, manifest, tableData });
}

export async function restorePostgresArchiveFiles(options: {
  client: IsolatedSqlClient;
  manifest: PostgresExportManifest;
  tableFiles: Map<string, { path: string; sizeBytes: number }>;
  importId: string;
  migrationsFolder: string;
  loader: ArchiveTableLoader;
  expectedTableCount?: number;
}): Promise<VerifiedStage> {
  const tableData = new Map<string, PostgresTableDataSource>();
  for (const [name, file] of options.tableFiles) tableData.set(name, file);
  return restoreManifest({ ...options, tableData });
}

export function createPgTableLoader(client: Client): ArchiveTableLoader {
  return {
    async loadTable({ schemaName, tableName, columns, source }) {
      if (columns.length === 0) throw new Error(`No copyable columns for ${tableName}`);
      const sql = `COPY ${quote(schemaName)}.${quote(tableName)} (${columns.map(quote).join(', ')}) FROM STDIN WITH (FORMAT text, ENCODING 'UTF8')`;
      const input = 'path' in source ? createReadStream(source.path) : Readable.from([source.data]);
      await pipeline(input, client.copyFrom(sql));
    },
  };
}
