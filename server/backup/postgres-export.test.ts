import { describe, expect, it } from 'vitest';
import { exportPostgresSnapshot, type PostgresSnapshotSource } from './postgres-export';
import { createArchiveWriter, readArchive, type ArchiveSink, type ArchiveSource } from './stream';
import type { PostgresSchemaInventory, PostgresSequenceState, PostgresTable } from '../db/catalog';

const encoder = new TextEncoder();
const key = new Uint8Array(32).fill(11);

class Sink implements ArchiveSink {
  chunks: Uint8Array[] = [];
  async write(bytes: Uint8Array) { this.chunks.push(bytes.slice()); }
  async close() {}
}
class Source implements ArchiveSource {
  offset = 0;
  constructor(private readonly bytes: Uint8Array) {}
  async read(length: number) {
    if (this.offset >= this.bytes.length) return null;
    const end = Math.min(this.offset + length, this.bytes.length);
    const out = this.bytes.slice(this.offset, end);
    this.offset = end;
    return out;
  }
}

function table(name: string, generated = false): PostgresTable {
  return {
    name,
    kind: 'r',
    rowSecurity: false,
    forceRowSecurity: false,
    primaryKey: ['id'],
    columns: [
      { name: 'id', dataType: 'text', udtName: 'text', nullable: false, defaultValue: null, isGenerated: false, generationExpression: null, ordinal: 1 },
      ...(generated ? [{ name: 'search', dataType: 'tsvector', udtName: 'tsvector', nullable: true, defaultValue: null, isGenerated: true, generationExpression: 'to_tsvector(id)', ordinal: 2 }] : []),
    ],
  };
}

function fakeSource(): PostgresSnapshotSource & { rolledBack: boolean } {
  const inventory: PostgresSchemaInventory = {
    schemaName: 'public',
    tables: [table('posts', true), table('users')],
    constraints: [],
    indexes: [],
    triggers: [],
    functions: [],
  };
  const sequences: PostgresSequenceState[] = [{
    schemaName: 'public', name: 'shop_order_number_seq', dataType: 'bigint',
    startValue: '1', minValue: '1', maxValue: '9223372036854775807', incrementBy: '1',
    cycle: false, cacheSize: '1', lastValue: '41', isCalled: true,
  }];
  return {
    rolledBack: false,
    async begin() { return { snapshotId: 'snap-1', serverVersion: '18.3' }; },
    async discover() { return inventory; },
    async readSequences() { return sequences; },
    async streamTable(current, onChunk) {
      const data = current.name === 'posts' ? 'p1\np2\n' : 'u1\nu2\nu3\n';
      const middle = Math.floor(data.length / 2);
      await onChunk(encoder.encode(data.slice(0, middle)));
      await onChunk(encoder.encode(data.slice(middle)));
    },
    async commit() {},
    async rollback() { this.rolledBack = true; },
  };
}

async function fixture() {
  const source = fakeSource();
  const sink = new Sink();
  let nonce = 0;
  const writer = await createArchiveWriter({
    archiveId: 'pg-export-1',
    key,
    sink,
    nonceFactory: () => new Uint8Array(12).fill(++nonce),
  });
  const manifest = await exportPostgresSnapshot({
    source,
    writer,
    archiveId: 'pg-export-1',
    migrationsFolder: 'server/db/migrations',
    chunkBytes: 3,
  });
  const summary = await writer.close();
  const bytes = new Uint8Array(sink.chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of sink.chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  const decoded = await readArchive(new Source(bytes), key);
  return { source, manifest, summary, decoded };
}

describe('consistent Postgres snapshot export', () => {
  it('streams table chunks and writes a complete manifest', async () => {
    const { manifest, decoded } = await fixture();

    expect(manifest.snapshotId).toBe('snap-1');
    expect(manifest.tables).toHaveLength(2);
    expect(manifest.tables.find((entry) => entry.name === 'posts')).toMatchObject({ rowCount: 2 });
    expect(manifest.tables.find((entry) => entry.name === 'users')).toMatchObject({ rowCount: 3 });
    expect(manifest.sequences[0]).toMatchObject({ name: 'shop_order_number_seq', lastValue: '41', isCalled: true });
    expect(manifest.migrations.at(-1)?.tag).toBe('1340_database_backup_control');
    expect(decoded.frames.some((frame) => frame.type === 'manifest')).toBe(true);
    expect(decoded.frames.filter((frame) => frame.type.startsWith('table:posts:')).length).toBeGreaterThan(1);
  });

  it('rolls back the snapshot when streaming fails', async () => {
    const source = fakeSource();
    source.streamTable = async () => { throw new Error('copy failed'); };
    const sink = new Sink();
    const writer = await createArchiveWriter({ archiveId: 'fail', key, sink, nonceFactory: () => new Uint8Array(12).fill(1) });

    await expect(exportPostgresSnapshot({ source, writer, archiveId: 'fail', migrationsFolder: 'server/db/migrations' })).rejects.toThrow('copy failed');
    expect(source.rolledBack).toBe(true);
  });
});
