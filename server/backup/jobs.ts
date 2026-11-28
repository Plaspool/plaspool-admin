export type BackupJobKind = 'export' | 'import';

export type BackupJobStatus =
  | 'awaiting_passphrase'
  | 'queued'
  | 'running'
  | 'awaiting_upload'
  | 'verifying'
  | 'verified'
  | 'completed'
  | 'failed'
  | 'dead_letter'
  | 'cancelled';

export interface BackupJobCheckpoint {
  archiveId?: string;
  artifactId?: string;
  completedFrames?: number;
  snapshotId?: string;
  uploadId?: string;
  stagingSchema?: string;
  candidateSchema?: string;
  [key: string]: unknown;
}

export interface BackupJob {
  id: string;
  kind: BackupJobKind;
  status: BackupJobStatus;
  requestedBy: { id: string; email: string };
  requestedEmail: string;
  includeSecrets: boolean;
  idempotencyKey: string;
  version: number;
  attempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  fencingToken: string | null;
  checkpoint: BackupJobCheckpoint | null;
  archiveId: string | null;
  artifactId: string | null;
  stagingSchema: string | null;
  candidateSchema: string | null;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateBackupJobInput {
  kind: BackupJobKind;
  requestedBy: { id: string; email: string };
  idempotencyKey: string;
  includeSecrets: boolean;
}

export interface BackupJobPatch {
  status?: BackupJobStatus;
  checkpoint?: BackupJobCheckpoint | null;
  archiveId?: string | null;
  artifactId?: string | null;
  stagingSchema?: string | null;
  candidateSchema?: string | null;
  errorCode?: string | null;
}

export interface BackupJobStore {
  create(input: CreateBackupJobInput): Promise<BackupJob>;
  get(id: string): Promise<BackupJob | null>;
  list(): Promise<BackupJob[]>;
  claim(id: string, owner: string, now: number, leaseMs: number): Promise<BackupJob | null>;
  checkpoint(
    id: string,
    owner: string,
    fencingToken: string,
    checkpoint: BackupJobCheckpoint,
    now: number,
  ): Promise<BackupJob>;
  heartbeat(
    id: string,
    owner: string,
    fencingToken: string,
    now: number,
    leaseMs: number,
  ): Promise<BackupJob>;
  transition(
    id: string,
    expectedVersion: number,
    patch: BackupJobPatch,
    owner?: string,
    fencingToken?: string,
  ): Promise<BackupJob>;
  retry(id: string, now: number): Promise<BackupJob>;
  deadLetter(id: string, expectedVersion: number): Promise<BackupJob>;
}

export class JobConflictError extends Error {
  readonly code: 'invalid_state' | 'version_mismatch' | 'lease_expired' | 'stale_worker' | 'attempt_ceiling';

  constructor(code: JobConflictError['code']) {
    super(`Backup job conflict: ${code}`);
    this.name = 'JobConflictError';
    this.code = code;
  }
}

const ALLOWED: Record<BackupJobStatus, readonly BackupJobStatus[]> = {
  awaiting_passphrase: ['queued', 'awaiting_upload', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['awaiting_passphrase', 'awaiting_upload', 'verifying', 'verified', 'completed', 'failed', 'cancelled'],
  awaiting_upload: ['awaiting_passphrase', 'verifying', 'failed', 'cancelled'],
  verifying: ['verified', 'failed'],
  verified: ['completed', 'failed'],
  completed: [],
  failed: ['queued', 'dead_letter', 'cancelled'],
  dead_letter: ['queued', 'cancelled'],
  cancelled: [],
};

export function canTransition(from: BackupJobStatus, to: BackupJobStatus): boolean {
  return ALLOWED[from].includes(to);
}

function clone(job: BackupJob): BackupJob {
  return {
    ...job,
    requestedBy: { ...job.requestedBy },
    checkpoint: job.checkpoint ? { ...job.checkpoint } : null,
  };
}

function assertLease(job: BackupJob, owner: string, fencingToken: string, now: number): void {
  if (job.status !== 'running') throw new JobConflictError('invalid_state');
  if (job.leaseOwner !== owner || job.fencingToken !== fencingToken) throw new JobConflictError('stale_worker');
  if (job.leaseExpiresAt === null || job.leaseExpiresAt <= now) throw new JobConflictError('lease_expired');
}

export function createInMemoryJobStore(options: { maxAttempts?: number } = {}): BackupJobStore {
  const maxAttempts = options.maxAttempts ?? 5;
  const jobs = new Map<string, BackupJob>();
  const idempotency = new Map<string, string>();

  async function create(input: CreateBackupJobInput): Promise<BackupJob> {
    const key = `${input.kind}:${input.requestedBy.id}:${input.idempotencyKey}`;
    const existingId = idempotency.get(key);
    if (existingId) {
      const existing = jobs.get(existingId);
      if (existing) return clone(existing);
    }
    const now = Date.now();
    const job: BackupJob = {
      id: crypto.randomUUID(),
      kind: input.kind,
      status: 'awaiting_passphrase',
      requestedBy: { ...input.requestedBy },
      requestedEmail: input.requestedBy.email,
      includeSecrets: input.includeSecrets,
      idempotencyKey: input.idempotencyKey,
      version: 1,
      attempts: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      fencingToken: null,
      checkpoint: null,
      archiveId: null,
      artifactId: null,
      stagingSchema: null,
      candidateSchema: null,
      errorCode: null,
      createdAt: now,
      updatedAt: now,
    };
    jobs.set(job.id, job);
    idempotency.set(key, job.id);
    return clone(job);
  }

  async function get(id: string): Promise<BackupJob | null> {
    const job = jobs.get(id);
    return job ? clone(job) : null;
  }

  async function list(): Promise<BackupJob[]> {
    return Array.from(jobs.values(), clone).sort((a, b) => b.createdAt - a.createdAt);
  }

  async function claim(id: string, owner: string, now: number, leaseMs: number): Promise<BackupJob | null> {
    const job = jobs.get(id);
    if (!job || (job.status !== 'queued' && !(job.status === 'running' && job.leaseExpiresAt !== null && job.leaseExpiresAt <= now))) return null;
    job.status = 'running';
    job.attempts += 1;
    job.leaseOwner = owner;
    job.leaseExpiresAt = now + leaseMs;
    job.fencingToken = `fence-${job.id}-${job.version}`;
    job.version += 1;
    job.updatedAt = now;
    return clone(job);
  }

  async function checkpoint(
    id: string,
    owner: string,
    fencingToken: string,
    nextCheckpoint: BackupJobCheckpoint,
    now: number,
  ): Promise<BackupJob> {
    const job = jobs.get(id);
    if (!job) throw new JobConflictError('invalid_state');
    assertLease(job, owner, fencingToken, now);
    job.checkpoint = { ...(job.checkpoint ?? {}), ...nextCheckpoint };
    if (nextCheckpoint.archiveId !== undefined) job.archiveId = nextCheckpoint.archiveId;
    if (nextCheckpoint.artifactId !== undefined) job.artifactId = nextCheckpoint.artifactId;
    if (nextCheckpoint.stagingSchema !== undefined) job.stagingSchema = nextCheckpoint.stagingSchema;
    if (nextCheckpoint.candidateSchema !== undefined) job.candidateSchema = nextCheckpoint.candidateSchema;
    job.version += 1;
    job.updatedAt = now;
    return clone(job);
  }

  async function heartbeat(
    id: string,
    owner: string,
    fencingToken: string,
    now: number,
    leaseMs: number,
  ): Promise<BackupJob> {
    const job = jobs.get(id);
    if (!job) throw new JobConflictError('invalid_state');
    assertLease(job, owner, fencingToken, now);
    job.leaseExpiresAt = now + leaseMs;
    job.updatedAt = now;
    return clone(job);
  }

  async function transition(
    id: string,
    expectedVersion: number,
    patch: BackupJobPatch,
    owner?: string,
    fencingToken?: string,
  ): Promise<BackupJob> {
    const job = jobs.get(id);
    if (!job) throw new JobConflictError('invalid_state');
    if (job.version !== expectedVersion) throw new JobConflictError('version_mismatch');
    if (job.status === 'running') {
      if (!owner || !fencingToken) throw new JobConflictError('stale_worker');
      assertLease(job, owner, fencingToken, job.updatedAt);
    }
    if (!patch.status || patch.status === job.status) throw new JobConflictError('invalid_state');
    if (patch.status === 'running' || !canTransition(job.status, patch.status)) {
      throw new JobConflictError('invalid_state');
    }
    if (patch.checkpoint !== undefined) job.checkpoint = patch.checkpoint ? { ...patch.checkpoint } : null;
    if (patch.archiveId !== undefined) job.archiveId = patch.archiveId;
    if (patch.artifactId !== undefined) job.artifactId = patch.artifactId;
    if (patch.stagingSchema !== undefined) job.stagingSchema = patch.stagingSchema;
    if (patch.candidateSchema !== undefined) job.candidateSchema = patch.candidateSchema;
    if (patch.errorCode !== undefined) job.errorCode = patch.errorCode;
    job.status = patch.status;
    job.leaseOwner = null;
    job.leaseExpiresAt = null;
    job.fencingToken = null;
    job.version += 1;
    job.updatedAt = Date.now();
    return clone(job);
  }

  async function retry(id: string, now: number): Promise<BackupJob> {
    const job = jobs.get(id);
    if (!job || job.status !== 'failed') throw new JobConflictError('invalid_state');
    if (job.attempts >= maxAttempts) throw new JobConflictError('attempt_ceiling');
    job.status = 'queued';
    job.errorCode = null;
    job.version += 1;
    job.updatedAt = now;
    return clone(job);
  }

  async function deadLetter(id: string, expectedVersion: number): Promise<BackupJob> {
    const job = jobs.get(id);
    if (!job || job.status !== 'failed') throw new JobConflictError('invalid_state');
    if (job.version !== expectedVersion) throw new JobConflictError('version_mismatch');
    job.status = 'dead_letter';
    job.version += 1;
    job.updatedAt = Date.now();
    return clone(job);
  }

  return { create, get, list, claim, checkpoint, heartbeat, transition, retry, deadLetter };
}
