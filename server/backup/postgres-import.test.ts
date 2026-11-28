import { describe, expect, it } from 'vitest';
import { groupTableFrames, parsePostgresManifest } from './postgres-import';
import type { ArchiveFrame } from './stream';
import type { PostgresExportManifest } from './postgres-export';

const encoder = new TextEncoder();

function manifest(): PostgresExportManifest {
  return {
    format: 'plaspool-postgres/v1',
    archiveId: 'archive-1',
    createdAt: 1,
    snapshotId: 'snap-1',
    serverVersion: '18.3',
    schemaName: 'public',
    tables: [{ name: 'users', columns: [], primaryKey: ['id'], rowCount: 1, checksum: 'a'.repeat(64), chunks: 2 }],
    sequences: [],
    migrations: [],
  };
}

describe('Postgres archive import parsing', () => {
  it('parses a valid manifest and binds it to the archive identity', () => {
    expect(parsePostgresManifest(encoder.encode(JSON.stringify(manifest())), 'archive-1')).toEqual(manifest());
  });

  it('rejects a manifest for another archive or format', () => {
    expect(() => parsePostgresManifest(encoder.encode(JSON.stringify(manifest())), 'archive-2')).toThrow(/archive/i);
    expect(() => parsePostgresManifest(encoder.encode(JSON.stringify({ ...manifest(), format: 'other' })), 'archive-1')).toThrow(/format/i);
  });

  it('groups and orders table chunks deterministically', () => {
    const frames: ArchiveFrame[] = [
      { type: 'table:users:1', index: 1, data: encoder.encode('second') },
      { type: 'table:users:0', index: 0, data: encoder.encode('first') },
      { type: 'manifest', index: 2, data: encoder.encode('{}') },
    ];
    const grouped = groupTableFrames(frames, manifest());

    expect(new TextDecoder().decode(grouped.get('users'))).toBe('firstsecond');
  });

  it('rejects missing or duplicate table chunks', () => {
    const one: ArchiveFrame[] = [{ type: 'table:users:0', index: 0, data: encoder.encode('first') }];
    expect(() => groupTableFrames(one, manifest())).toThrow(/missing/i);
    const duplicate: ArchiveFrame[] = [
      { type: 'table:users:0', index: 0, data: encoder.encode('first') },
      { type: 'table:users:0', index: 1, data: encoder.encode('duplicate') },
      { type: 'table:users:1', index: 2, data: encoder.encode('second') },
    ];
    expect(() => groupTableFrames(duplicate, manifest())).toThrow(/duplicate/i);
  });

  it('accepts an explicitly empty table with zero chunks', () => {
    const emptyManifest = { ...manifest(), tables: [{ ...manifest().tables[0]!, rowCount: 0, chunks: 0 }] };
    const grouped = groupTableFrames([], emptyManifest);
    expect(grouped.get('users')?.byteLength).toBe(0);
  });
});
