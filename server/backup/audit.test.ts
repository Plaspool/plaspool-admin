import { describe, expect, it } from 'vitest';
import { sanitizeAuditMetadata } from './audit';

describe('backup audit metadata', () => {
  it('preserves operational identifiers and counts', () => {
    expect(sanitizeAuditMetadata({
      jobId: 'job-1',
      artifactId: 'artifact-1',
      rowCount: 80,
      includeSecrets: true,
    })).toEqual({
      jobId: 'job-1',
      artifactId: 'artifact-1',
      rowCount: 80,
      includeSecrets: true,
    });
  });

  it('removes nested secret-like fields and URL credentials', () => {
    const sanitized = sanitizeAuditMetadata({
      jobId: 'job-1',
      auth: { token: 'raw-token', password: 'raw-password' },
      passphrase: 'raw-passphrase',
      wrappedMasterKey: 'wrapped',
      downloadUrl: 'https://admin.test/download?token=raw-token',
    });

    expect(sanitized).toEqual({
      jobId: 'job-1',
      auth: {},
      downloadUrl: '[redacted]',
    });
  });
});
