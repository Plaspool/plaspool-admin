import type { QueryResult, QueryResultRow } from 'pg';
import type { Mailer } from '../mail/port';
import { withDirectPg } from '../db/direct';
import { defaultBackupR2Store, type BackupR2Store } from '../storage/backup-r2';
import { createPgAuditSink } from './audit';
import { createPgArtifactRepository } from './artifacts';
import { createPgDeliveryStore } from './delivery';
import type { BackupDeps } from './deps';
import { createPgJobStore } from './job-store-pg';
import { createPgMultipartRepository } from './multipart';
import { createPgReauthStore } from './reauth';
import { createPostgresBackupRunner } from './runner';

class DirectQuery {
  async query<T extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<T>> {
    return withDirectPg((client) => client.query<T>(text, values));
  }
}

function lazyArtifacts(): BackupR2Store {
  return {
    createUpload: (input) => defaultBackupR2Store().createUpload(input),
    signPart: (input) => defaultBackupR2Store().signPart(input),
    uploadPart: (input) => defaultBackupR2Store().uploadPart(input),
    completeUpload: (input) => defaultBackupR2Store().completeUpload(input),
    abortUpload: (input) => defaultBackupR2Store().abortUpload(input),
    listParts: (input) => defaultBackupR2Store().listParts(input),
    headObject: (key) => defaultBackupR2Store().headObject(key),
    getObjectStream: (key) => defaultBackupR2Store().getObjectStream(key),
  };
}

export function createDefaultBackupDeps(mailer: Mailer): BackupDeps {
  const db = new DirectQuery();
  const artifacts = lazyArtifacts();
  const artifactRepository = createPgArtifactRepository(db);
  const deliveries = createPgDeliveryStore(db);
  const audit = createPgAuditSink(db);
  return {
    jobs: createPgJobStore(db),
    artifactRepository,
    multipart: createPgMultipartRepository(db),
    deliveries,
    artifacts,
    audit,
    reauth: createPgReauthStore(db),
    mailer,
    runner: createPostgresBackupRunner({ artifacts, artifactRepository, deliveries, mailer, audit }),
  };
}
