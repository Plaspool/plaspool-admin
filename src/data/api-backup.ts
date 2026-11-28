import { apiFetch } from './api';

export interface BackupJobView {
  id: string;
  kind: 'export' | 'import';
  status: string;
  requestedBy: { id: string; email: string };
  requestedEmail: string;
  includeSecrets: boolean;
  version: number;
  attempts: number;
  archiveId: string | null;
  artifactId: string | null;
  stagingSchema: string | null;
  candidateSchema: string | null;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
}

export const backupApi = {
  requestReauth(signal?: AbortSignal) {
    return apiFetch<{ ok: true; expiresAt: number }>('/admin/backup/reauth', { method: 'POST', body: {}, signal });
  },
  verifyReauth(code: string, signal?: AbortSignal) {
    return apiFetch<{ ok: true; expiresAt: number }>('/admin/backup/reauth/verify', { method: 'POST', body: { code }, signal });
  },
  createExport(input: { idempotencyKey: string; includeSecrets: boolean }, signal?: AbortSignal) {
    return apiFetch<{ job: BackupJobView }>('/admin/backup/exports', { method: 'POST', body: input, signal });
  },
  createImport(idempotencyKey: string, signal?: AbortSignal) {
    return apiFetch<{ job: BackupJobView }>('/admin/backup/imports', { method: 'POST', body: { idempotencyKey }, signal });
  },
  beginImportUpload(jobId: string, sizeBytes: number, signal?: AbortSignal) {
    return apiFetch<{ artifactId: string; uploadId: string; partSize: number; totalParts: number }>(`/admin/backup/imports/${jobId}/upload`, { method: 'POST', body: { sizeBytes }, signal });
  },
  signImportPart(jobId: string, partNumber: number, checksum?: string, signal?: AbortSignal) {
    const query = checksum ? `?checksum=${encodeURIComponent(checksum)}` : '';
    return apiFetch<{ url: string; headers: Record<string, string>; expiresIn: number }>(`/admin/backup/imports/${jobId}/parts/${partNumber}/url${query}`, { signal });
  },
  recordImportPart(jobId: string, partNumber: number, part: { etag: string; checksum?: string; sizeBytes: number }, signal?: AbortSignal) {
    return apiFetch<{ ok: true }>(`/admin/backup/imports/${jobId}/parts/${partNumber}`, { method: 'POST', body: part, signal });
  },
  completeImportUpload(jobId: string, signal?: AbortSignal) {
    return apiFetch<{ job: BackupJobView }>(`/admin/backup/imports/${jobId}/complete`, { method: 'POST', body: {}, signal });
  },
  listJobs(signal?: AbortSignal) {
    return apiFetch<{ jobs: BackupJobView[] }>('/admin/backup/jobs', { signal });
  },
  runJob(id: string, passphrase: string, signal?: AbortSignal) {
    return apiFetch<{ job: BackupJobView; stage?: { schemaName: string; rowCounts: Record<string, number> } }>(`/admin/backup/jobs/${id}/run`, { method: 'POST', body: { passphrase }, signal });
  },
  promoteJob(id: string, signal?: AbortSignal) {
    return apiFetch<{ job: BackupJobView; promotion: { generation: string; authorityVersion: number } }>(`/admin/backup/jobs/${id}/promote`, { method: 'POST', body: {}, signal });
  },
};
