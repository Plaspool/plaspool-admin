import { createDefaultBackupDeps } from '../server/backup/composition';
import { resendMailer } from '../server/mail/resend';
import { assertPostgresOperation } from '../server/db/direct';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function run(jobId: string, passphrase: string): Promise<void> {
  const deps = createDefaultBackupDeps(resendMailer());
  let job = await deps.jobs.get(jobId);
  if (!job) throw new Error('Backup job not found');
  if (job.status === 'awaiting_passphrase') {
    job = await deps.jobs.transition(job.id, job.version, { status: 'queued', errorCode: null });
  }
  if (job.status === 'failed') job = await deps.jobs.retry(job.id, Date.now());
  if (job.status !== 'queued') throw new Error('Backup job is not queued');

  const claimed = await deps.jobs.claim(job.id, `worker:${process.pid}`, Date.now(), 10 * 60 * 1000);
  if (!claimed) throw new Error('Backup job is already claimed');
  const heartbeat = setInterval(() => {
    void deps.jobs.heartbeat(
      claimed.id,
      claimed.leaseOwner!,
      claimed.fencingToken!,
      Date.now(),
      10 * 60 * 1000,
    ).catch(() => undefined);
  }, 30_000);

  try {
    if (claimed.kind === 'export') {
      const result = await deps.runner.export({ job: claimed, passphrase });
      const checkpointed = await deps.jobs.checkpoint(
        claimed.id,
        claimed.leaseOwner!,
        claimed.fencingToken!,
        { archiveId: result.archiveId, artifactId: result.artifactId },
        Date.now(),
      );
      await deps.jobs.transition(
        claimed.id,
        checkpointed.version,
        { status: 'completed' },
        claimed.leaseOwner!,
        claimed.fencingToken!,
      );
    } else {
      const result = await deps.runner.import({ job: claimed, passphrase });
      const checkpointed = await deps.jobs.checkpoint(
        claimed.id,
        claimed.leaseOwner!,
        claimed.fencingToken!,
        { stagingSchema: result.stage.schemaName, candidateSchema: result.candidateSchema },
        Date.now(),
      );
      await deps.jobs.transition(
        claimed.id,
        checkpointed.version,
        { status: 'verified' },
        claimed.leaseOwner!,
        claimed.fencingToken!,
      );
    }
  } catch (error) {
    const current = await deps.jobs.get(claimed.id);
    if (current?.status === 'running') {
      await deps.jobs.transition(
        current.id,
        current.version,
        { status: 'failed', errorCode: 'worker_failed' },
        current.leaseOwner ?? undefined,
        current.fencingToken ?? undefined,
      ).catch(() => undefined);
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

async function main(): Promise<void> {
  assertPostgresOperation();
  const jobId = arg('job');
  const passphrase = process.env.BACKUP_PASSPHRASE ?? arg('passphrase');
  if (!jobId || !passphrase) throw new Error('Usage: npm run backup:worker -- --job <id> (set BACKUP_PASSPHRASE)');
  await run(jobId, passphrase);
}

main().catch((error: unknown) => {
  process.stderr.write(`Backup worker failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
  process.exitCode = 1;
});
