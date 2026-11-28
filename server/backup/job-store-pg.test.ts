import { describe, expect, it } from 'vitest';
import { rowToJob } from './job-store-pg';

describe('Postgres backup job row mapping', () => {
  it('maps database rows without leaking values or losing checkpoint data', () => {
    const row = rowToJob({
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'export',
      status: 'running',
      requested_by: '22222222-2222-4222-8222-222222222222',
      requested_email: 'owner@test.local',
      include_secrets: false,
      idempotency_key: 'export-1',
      version: '3',
      attempts: 1,
      lease_owner: 'worker-1',
      lease_expires_at: '1000',
      fencing_token: 'fence-1',
      checkpoint: { archiveId: 'archive-1', completedFrames: 2 },
      archive_id: 'archive-1',
      artifact_id: null,
      staging_schema: null,
      candidate_schema: null,
      error_code: null,
      created_at: '900',
      updated_at: '1000',
    });

    expect(row).toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'export',
      status: 'running',
      requestedBy: { id: '22222222-2222-4222-8222-222222222222', email: 'owner@test.local' },
      version: 3,
      attempts: 1,
      leaseExpiresAt: 1000,
      checkpoint: { archiveId: 'archive-1', completedFrames: 2 },
      createdAt: 900,
      updatedAt: 1000,
    });
  });

  it('rejects unsupported job states instead of casting them', () => {
    expect(() => rowToJob({
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'export',
      status: 'invented',
      requested_by: '22222222-2222-4222-8222-222222222222',
      requested_email: 'owner@test.local',
      include_secrets: false,
      idempotency_key: 'export-1',
      version: '1',
      attempts: 0,
      lease_owner: null,
      lease_expires_at: null,
      fencing_token: null,
      checkpoint: null,
      archive_id: null,
      artifact_id: null,
      staging_schema: null,
      candidate_schema: null,
      error_code: null,
      created_at: '1',
      updated_at: '1',
    })).toThrow(/status/i);
  });
});
