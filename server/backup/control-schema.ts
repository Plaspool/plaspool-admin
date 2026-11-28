export const CONTROL_SCHEMA = 'plaspool_control';

export const CONTROL_TABLES = {
  jobs: 'backup_jobs',
  artifacts: 'artifacts',
  multipartUploads: 'multipart_uploads',
  multipartParts: 'multipart_parts',
  deliveries: 'deliveries',
  audit: 'audit',
  reauthChallenges: 'reauth_challenges',
  reauthGrants: 'reauth_grants',
  authority: 'authority',
  barrier: 'barrier',
  schemaMigrations: 'schema_migrations',
  externalOperations: 'external_operations',
} as const;
