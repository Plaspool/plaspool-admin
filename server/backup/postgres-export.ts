import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { Client, Query } from 'pg';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  discoverPostgresSchema,
  quotePostgresIdentifier,
  readPostgresSequences,
  type CatalogQuery,
  type PostgresSchemaInventory,
  type PostgresSequenceState,
  type PostgresTable,
} from '../db/catalog';
import { readJournal } from '../db/replay';
import { canonicalJson } from './archive';
import type { ArchiveWriter } from './stream';

export interface PostgresSnapshotSource {
  begin(): Promise<{ snapshotId: string; serverVersion: string }>;
  discover(): Promise<PostgresSchemaInventory>;
  readSequences(): Promise<PostgresSequenceState[]>;
  streamTable(table: PostgresTable, onChunk: (chunk: Uint8Array) => Promise<void>): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface PostgresMigrationIdentity {
  idx: number;
  tag: string;
  when: number;
  hash: string;
}

export interface PostgresTableArchive {
  name: string;
  columns: PostgresTable['columns'];
  primaryKey: string[];
  rowCount: number;
  checksum: string;
  chunks: number;
}

export interface PostgresExportManifest {
  format: 'plaspool-postgres/v1';
  archiveId: string;
  createdAt: number;
  snapshotId: string;
  serverVersion: string;
  schemaName: string;
  tables: PostgresTableArchive[];
  sequences: PostgresSequenceState[];
  migrations: PostgresMigrationIdentity[];
}

export interface ExportPostgresSnapshotOptions {
  source: PostgresSnapshotSource;
  writer: ArchiveWriter;
  archiveId: string;
  migrationsFolder: string;
  chunkBytes?: number;
  expectedTableCount?: number;
  clock?: () => number;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function readMigrationIdentity(folder: string): Promise<PostgresMigrationIdentity[]> {
  const journal = readJournal(folder);
  const output: PostgresMigrationIdentity[] = [];
  for (const entry of journal) {
    const hash = createHash('sha256').update(await readFile(join(folder, `${entry.tag}.sql`))).digest('hex');
    output.push({ idx: entry.idx, tag: entry.tag, when: entry.when, hash });
  }
  return output;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

export async function exportPostgresSnapshot(
  options: ExportPostgresSnapshotOptions,
): Promise<PostgresExportManifest> {
  const chunkBytes = options.chunkBytes ?? 4 * 1024 * 1024;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes > 8 * 1024 * 1024) {
    throw new Error('Postgres export chunkBytes must be between 1 and 8 MiB');
  }
  const snapshot = await options.source.begin();
  try {
    const inventory = await options.source.discover();
    if (options.expectedTableCount !== undefined && inventory.tables.length !== options.expectedTableCount) {
      throw new Error(`Postgres schema table count mismatch: expected ${options.expectedTableCount}, found ${inventory.tables.length}`);
    }
    const sequences = await options.source.readSequences();
    const migrations = await readMigrationIdentity(options.migrationsFolder);
    const tables: PostgresTableArchive[] = [];

    for (const table of inventory.tables) {
      const hash = sha256.create();
      let rowCount = 0;
      let buffered: Uint8Array[] = [];
      let bufferedBytes = 0;
      let chunks = 0;

      const flush = async (): Promise<void> => {
        if (bufferedBytes === 0) return;
        await options.writer.writeFrame(`table:${table.name}:${chunks}`, concat(buffered));
        chunks += 1;
        buffered = [];
        bufferedBytes = 0;
      };

      await options.source.streamTable(table, async (chunk) => {
        hash.update(chunk);
        for (const byte of chunk) if (byte === 0x0a) rowCount += 1;
        let offset = 0;
        while (offset < chunk.byteLength) {
          const take = Math.min(chunkBytes - bufferedBytes, chunk.byteLength - offset);
          buffered.push(chunk.subarray(offset, offset + take));
          bufferedBytes += take;
          offset += take;
          if (bufferedBytes === chunkBytes) await flush();
        }
      });
      await flush();
      tables.push({
        name: table.name,
        columns: table.columns,
        primaryKey: table.primaryKey,
        rowCount,
        checksum: hex(hash.digest()),
        chunks,
      });
    }

    const manifest: PostgresExportManifest = {
      format: 'plaspool-postgres/v1',
      archiveId: options.archiveId,
      createdAt: (options.clock ?? Date.now)(),
      snapshotId: snapshot.snapshotId,
      serverVersion: snapshot.serverVersion,
      schemaName: inventory.schemaName,
      tables,
      sequences,
      migrations,
    };
    await options.writer.writeFrame('manifest', new TextEncoder().encode(canonicalJson(manifest)));
    await options.source.commit();
    return manifest;
  } catch (error) {
    try {
      await options.source.rollback();
    } catch {
      // Preserve the export failure.
    }
    try {
      await options.writer.abort();
    } catch {
      // Preserve the export failure.
    }
    throw error;
  }
}

function catalogQuery(client: Client): CatalogQuery {
  return {
    async query(text, params = []) {
      const result = await client.query(text, params);
      return { rows: result.rows };
    },
  };
}

export function createPgSnapshotSource(client: Client, schemaName: string): PostgresSnapshotSource {
  return {
    async begin() {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const snapshot = await client.query<{ pg_current_snapshot: string }>('SELECT pg_current_snapshot()');
      const version = await client.query<{ server_version: string }>('SHOW server_version');
      return {
        snapshotId: String(snapshot.rows[0]?.pg_current_snapshot),
        serverVersion: String(version.rows[0]?.server_version),
      };
    },

    discover() {
      return discoverPostgresSchema(catalogQuery(client), schemaName);
    },

    readSequences() {
      return readPostgresSequences(catalogQuery(client), schemaName);
    },

    async streamTable(table, onChunk) {
      const columns = table.columns.filter((column) => !column.isGenerated);
      if (columns.length === 0) throw new Error(`Postgres table ${table.name} has no copyable columns`);
      const columnList = columns.map((column) => quotePostgresIdentifier(column.name)).join(', ');
      const order = table.primaryKey.length > 0
        ? ` ORDER BY ${table.primaryKey.map((column) => quotePostgresIdentifier(column)).join(', ')}`
        : '';
      const sql = `COPY (SELECT ${columnList} FROM ${quotePostgresIdentifier(schemaName)}.${quotePostgresIdentifier(table.name)}${order}) TO STDOUT WITH (FORMAT text, ENCODING 'UTF8')`;
      const query = client.query(sql) as unknown as Query;
      const readable = new Readable().wrap(query as unknown as NodeJS.ReadableStream);
      for await (const chunk of readable) {
        await onChunk(new Uint8Array(chunk as Buffer));
      }
    },

    async commit() {
      await client.query('COMMIT');
    },

    async rollback() {
      await client.query('ROLLBACK');
    },
  };
}
