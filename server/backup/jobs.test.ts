import { describe, expect, it } from 'vitest';
import { createInMemoryJobStore, JobConflictError } from './jobs';

const owner = { id: 'owner-1', email: 'owner@test.local' };

describe('backup job state machine', () => {
  it('creates exports in awaiting_passphrase and deduplicates idempotency keys', async () => {
    const store = createInMemoryJobStore();
    const first = await store.create({
      kind: 'export',
      requestedBy: owner,
      idempotencyKey: 'export-1',
      includeSecrets: false,
    });
    const second = await store.create({
      kind: 'export',
      requestedBy: owner,
      idempotencyKey: 'export-1',
      includeSecrets: false,
    });

    expect(first.status).toBe('awaiting_passphrase');
    expect(second.id).toBe(first.id);
  });

  it('moves through export claim, checkpoint, and completion', async () => {
    const store = createInMemoryJobStore();
    const job = await store.create({ kind: 'export', requestedBy: owner, idempotencyKey: 'e1', includeSecrets: false });
    await store.transition(job.id, job.version, { status: 'queued' });
    const claimed = await store.claim(job.id, 'worker-1', 1_000, 500);
    expect(claimed?.status).toBe('running');

    const checkpointed = await store.checkpoint(job.id, 'worker-1', claimed!.fencingToken!, {
      archiveId: 'archive-1',
      completedFrames: 3,
    }, 1_100);
    expect(checkpointed.checkpoint).toEqual({ archiveId: 'archive-1', completedFrames: 3 });

    const completed = await store.transition(job.id, checkpointed.version, { status: 'completed' }, 'worker-1', checkpointed.fencingToken!);
    expect(completed.status).toBe('completed');
  });

  it('rejects illegal transitions', async () => {
    const store = createInMemoryJobStore();
    const job = await store.create({ kind: 'export', requestedBy: owner, idempotencyKey: 'e2', includeSecrets: false });

    await expect(store.transition(job.id, job.version, { status: 'completed' })).rejects.toBeInstanceOf(JobConflictError);
  });

  it('rejects expired leases and stale fencing tokens', async () => {
    const store = createInMemoryJobStore();
    const job = await store.create({ kind: 'export', requestedBy: owner, idempotencyKey: 'e3', includeSecrets: false });
    await store.transition(job.id, job.version, { status: 'queued' });
    const claimed = await store.claim(job.id, 'worker-1', 1_000, 10);

    await expect(store.checkpoint(job.id, 'worker-1', claimed!.fencingToken!, {}, 1_011)).rejects.toBeInstanceOf(JobConflictError);
    const reclaimed = await store.claim(job.id, 'worker-2', 1_020, 100);
    expect(reclaimed).not.toBeNull();
    expect(reclaimed?.fencingToken).not.toBe(claimed?.fencingToken);
    await expect(store.checkpoint(job.id, 'worker-1', claimed!.fencingToken!, {}, 1_021)).rejects.toBeInstanceOf(JobConflictError);
  });

  it('extends a live lease with a heartbeat', async () => {
    const store = createInMemoryJobStore();
    const job = await store.create({ kind: 'export', requestedBy: owner, idempotencyKey: 'e6', includeSecrets: false });
    await store.transition(job.id, job.version, { status: 'queued' });
    const claimed = await store.claim(job.id, 'worker-1', 1_000, 10);
    const heartbeated = await store.heartbeat(job.id, 'worker-1', claimed!.fencingToken!, 1_005, 20);
    expect(heartbeated.leaseExpiresAt).toBe(1_025);
  });

  it('pauses interrupted cryptographic work for passphrase resupply', async () => {
    const store = createInMemoryJobStore();
    const job = await store.create({ kind: 'export', requestedBy: owner, idempotencyKey: 'e4', includeSecrets: false });
    await store.transition(job.id, job.version, { status: 'queued' });
    const claimed = await store.claim(job.id, 'worker-1', 1_000, 100);
    const paused = await store.transition(
      job.id,
      claimed!.version,
      { status: 'awaiting_passphrase', errorCode: 'worker_interrupted' },
      'worker-1',
      claimed!.fencingToken!,
    );

    expect(paused.status).toBe('awaiting_passphrase');
    expect(paused.leaseOwner).toBeNull();
    expect(paused.leaseExpiresAt).toBeNull();
  });

  it('moves imports through upload, verification, and promotion', async () => {
    const store = createInMemoryJobStore();
    const job = await store.create({ kind: 'import', requestedBy: owner, idempotencyKey: 'i1', includeSecrets: false });
    await store.transition(job.id, job.version, { status: 'queued' });
    let current = await store.claim(job.id, 'worker-1', 1_000, 100);
    current = await store.transition(job.id, current!.version, { status: 'awaiting_upload' }, 'worker-1', current!.fencingToken!);
    current = await store.transition(current.id, current.version, { status: 'verifying' });
    current = await store.transition(current.id, current.version, { status: 'verified', stagingSchema: 'pl_stg_1' });
    current = await store.transition(current.id, current.version, { status: 'completed', candidateSchema: 'pl_can_1' });

    expect(current.status).toBe('completed');
    expect(current.stagingSchema).toBe('pl_stg_1');
    expect(current.candidateSchema).toBe('pl_can_1');
  });

  it('requeues retryable failures and dead-letters after the attempt ceiling', async () => {
    const store = createInMemoryJobStore({ maxAttempts: 2 });
    const job = await store.create({ kind: 'export', requestedBy: owner, idempotencyKey: 'e5', includeSecrets: false });
    await store.transition(job.id, job.version, { status: 'queued' });
    let claimed = await store.claim(job.id, 'worker-1', 1_000, 100);
    claimed = await store.transition(job.id, claimed!.version, { status: 'failed', errorCode: 'temporary' }, 'worker-1', claimed!.fencingToken!);
    expect(claimed.status).toBe('failed');

    const retried = await store.retry(job.id, 1_100);
    expect(retried.status).toBe('queued');
    expect(retried.attempts).toBe(1);
    const claimedAgain = await store.claim(job.id, 'worker-2', 1_200, 100);
    expect(claimedAgain?.attempts).toBe(2);
    const failedAgain = await store.transition(job.id, claimedAgain!.version, { status: 'failed', errorCode: 'temporary' }, 'worker-2', claimedAgain!.fencingToken!);
    expect(failedAgain.status).toBe('failed');
    await expect(store.retry(job.id, 1_300)).rejects.toBeInstanceOf(JobConflictError);
    const dead = await store.deadLetter(job.id, failedAgain.version);
    expect(dead.status).toBe('dead_letter');
  });
});
