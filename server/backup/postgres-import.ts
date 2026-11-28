import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Client } from 'pg';
import {
  discoverPostgresSchema,
  quotePostgresIdentifier,
  type CatalogQuery,
  type PostgresConstraint,
} from '../db/catalog';
import { migrateIsolatedSchema, type IsolatedSqlClient } from '../db/schema-migrate';
import type { PostgresExportManifest } from './postgres-export';
import type { ArchiveFrame, DecodedStreamingArchive } from './stream';

export interface ArchiveTableLoader {
  loadTable(input: {
    schemaName: string;
    tableName: string;
    columns: string[];
    data: Uint8Array;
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

export async function restorePostgresArchive(
  options: RestorePostgresArchiveOptions,
): Promise<VerifiedStage> {
  const manifestFrame = options.archive.frames.find((frame) => frame.type === 'manifest');
  if (!manifestFrame) throw new Error('Postgres archive manifest frame is missing');
  const manifest = parsePostgresManifest(manifestFrame.data, options.archive.archiveId);
  const schemaName = `pl_stg_${options.importId.replace(/-/g, '')}`;
  if (!/^pl_stg_[a-z0-9]+$/.test(schemaName)) throw new Error('Import ID cannot form a safe staging schema');
  await migrateIsolatedSchema({
    client: options.client,
    schemaName,
    migrationsFolder: options.migrationsFolder,
    expectedTableCount: options.expectedTableCount ?? manifest.tables.length,
  });
  const inventory = await discoverPostgresSchema(catalogFor(options.client), schemaName);
  const schema = quote(schemaName);
  const tableList = inventory.tables.map((table) => `${schema}.${quote(table.name)}`).join(', ');
  await options.client.query(`TRUNCATE ${tableList} CASCADE`);
  await disableControls(options.client, schemaName, inventory.constraints);
  const tableData = groupTableFrames(options.archive.frames, manifest);

  for (const table of manifest.tables) {
    const data = tableData.get(table.name);
    if (!data) throw new Error(`Postgres archive data is missing for ${table.name}`);
    const columns = table.columns.filter((column) => !column.isGenerated).map((column) => column.name);
    await options.loader.loadTable({ schemaName, tableName: table.name, columns, data });
  }

  await restoreControls(options.client, schemaName, inventory.constraints);
  for (const sequence of manifest.sequences) {
    await options.client.query('SELECT setval($1::regclass, $2::bigint, $3)', [
      `${schemaName}.${sequence.name}`,
      sequence.lastValue,
      sequence.isCalled,
    ]);
  }

  const authTables = ['sessions', 'auth_login_challenges', 'password_resets', 'auth_attempts', 'invites', 'ownership_transfers', 'shop_auth_assertions'];
  for (const table of authTables) {
    if (inventory.tables.some((entry) => entry.name === table)) {
      await options.client.query(`TRUNCATE ${schema}.${quote(table)} CASCADE`);
    }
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
  return { schemaName, manifest, rowCounts };
}

export function createPgTableLoader(client: Client): ArchiveTableLoader {
  return {
    async loadTable({ schemaName, tableName, columns, data }) {
      if (columns.length === 0) throw new Error(`No copyable columns for ${tableName}`);
      const sql = `COPY ${quote(schemaName)}.${quote(tableName)} (${columns.map(quote).join(', ')}) FROM STDIN WITH (FORMAT text, ENCODING 'UTF8')`;
      await pipeline(Readable.from([data]), client.copyFrom(sql));
    },
  };
}
