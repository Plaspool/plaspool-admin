import type { Mailer } from '../mail/port';
import type { BackupAuditSink } from './audit';
import type { ArtifactRepository } from './artifacts';
import type { MultipartRepository } from './multipart';
import type { DeliveryStore } from './delivery';
import type { BackupJob, BackupJobStore } from './jobs';
import type { VerifiedStage } from './postgres-import';
import type { ReauthStore } from './reauth';
import type { BackupR2Store } from '../storage/backup-r2';

export interface BackupExportResult {
  archiveId: string;
  artifactId: string;
}

export interface BackupImportResult {
  stage: VerifiedStage;
  candidateSchema: string;
}

export interface BackupRunner {
  export(input: { job: BackupJob; passphrase: string }): Promise<BackupExportResult>;
  import(input: { job: BackupJob; passphrase: string }): Promise<BackupImportResult>;
  promote(input: { job: BackupJob }): Promise<{ generation: string; authorityVersion: number }>;
}

export interface BackupDeps {
  jobs: BackupJobStore;
  artifactRepository: ArtifactRepository;
  multipart: MultipartRepository;
  deliveries: DeliveryStore;
  artifacts: BackupR2Store;
  audit: BackupAuditSink;
  reauth: ReauthStore;
  mailer: Mailer;
  runner: BackupRunner;
  clock?: () => number;
}
