import { useCallback, useEffect, useState } from 'react';
import { Database, Lock, ShieldCheck } from 'lucide-react';
import { backupApi, type BackupJobView } from '../../data/api-backup';
import { getSession } from '../../data/session';
import { dateTime } from '../lib/format';
import { PageHeader } from '../ui/Page';
import { Card } from '../ui/Card';
import { Banner, Button, EmptyState, Loading } from '../ui/primitives';
import { TextField } from '../ui/Field';
import { useToast } from '../ui/Toast';

export default function SettingsDatabase() {
  const toast = useToast();
  const session = getSession();
  const viewer = 'user' in session ? session.user : null;
  const [jobs, setJobs] = useState<BackupJobView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [code, setCode] = useState('');
  const [reauthSent, setReauthSent] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importPassphrase, setImportPassphrase] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await backupApi.listJobs(signal);
      setJobs(result.jobs);
      setError(null);
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      setError(cause instanceof Error ? cause.message : 'Could not load backup jobs.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (viewer?.role !== 'owner') return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, viewer?.role]);

  if (viewer?.role !== 'owner') {
    return (
      <div className="page">
        <PageHeader icon={<Database />} title="Database backup" backTo="/settings" backLabel="Settings" />
        <Card>
          <EmptyState icon={<Lock />} title="Owner access only" body="Complete database exports contain credentials and customer data. Only the owner can create or restore them." />
        </Card>
      </div>
    );
  }

  async function sendCode() {
    setBusy(true);
    try {
      await backupApi.requestReauth();
      setReauthSent(true);
      toast.show('Verification code sent');
    } catch (cause) {
      toast.show(cause instanceof Error ? cause.message : 'Could not send the verification code.', 'critical');
    } finally {
      setBusy(false);
    }
  }

  async function verifyCode() {
    setBusy(true);
    try {
      await backupApi.verifyReauth(code);
      setCode('');
      toast.show('Identity verified for 10 minutes');
    } catch (cause) {
      toast.show(cause instanceof Error ? cause.message : 'Verification failed.', 'critical');
    } finally {
      setBusy(false);
    }
  }

  async function createExport() {
    if (passphrase.length < 14 || passphrase !== confirm) {
      toast.show('Use at least 14 characters and make sure both passphrases match.', 'critical');
      return;
    }
    setBusy(true);
    try {
      const created = await backupApi.createExport({ idempotencyKey: crypto.randomUUID(), includeSecrets });
      await backupApi.runJob(created.job.id, passphrase);
      setPassphrase('');
      setConfirm('');
      toast.show('Encrypted export started. The download link will be emailed when it is ready.');
      await load();
    } catch (cause) {
      toast.show(cause instanceof Error ? cause.message : 'The export could not be started.', 'critical');
    } finally {
      setPassphrase('');
      setConfirm('');
      setBusy(false);
    }
  }

  async function uploadRestore() {
    if (!importFile || importPassphrase.length < 14) {
      toast.show('Choose an archive and enter its passphrase.', 'critical');
      return;
    }
    setBusy(true);
    try {
      const created = await backupApi.createImport(crypto.randomUUID());
      const upload = await backupApi.beginImportUpload(created.job.id, importFile.size);
      for (let partNumber = 1; partNumber <= upload.totalParts; partNumber += 1) {
        const start = (partNumber - 1) * upload.partSize;
        const end = Math.min(start + upload.partSize, importFile.size);
        const signed = await backupApi.signImportPart(created.job.id, partNumber);
        const response = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: importFile.slice(start, end) });
        if (!response.ok) throw new Error(`Part ${partNumber} upload failed: HTTP ${response.status}`);
        const etag = response.headers.get('etag');
        if (!etag) throw new Error(`Part ${partNumber} upload returned no ETag`);
        await backupApi.recordImportPart(created.job.id, partNumber, { etag, sizeBytes: end - start });
      }
      await backupApi.completeImportUpload(created.job.id);
      await backupApi.runJob(created.job.id, importPassphrase);
      setImportFile(null);
      setImportPassphrase('');
      toast.show('Archive restored to isolated staging. Review the verified job before promotion.');
      await load();
    } catch (cause) {
      toast.show(cause instanceof Error ? cause.message : 'The restore could not be prepared.', 'critical');
    } finally {
      setImportPassphrase('');
      setBusy(false);
    }
  }

  async function promote(jobId: string) {
    setBusy(true);
    try {
      await backupApi.promoteJob(jobId);
      toast.show('Verified candidate promoted.');
      await load();
    } catch (cause) {
      toast.show(cause instanceof Error ? cause.message : 'Promotion failed.', 'critical');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <PageHeader
        icon={<Database />}
        title="Database backup"
        subtitle="Create an encrypted full-database archive and receive a one-use download link by email."
        backTo="/settings"
        backLabel="Settings"
      />

      {error ? <Banner tone="critical">{error}</Banner> : null}

      <Card>
        <div className="section-head">
          <div>
            <h2>Verify it’s you</h2>
            <p>Exports and restores require a fresh emailed code. Verification lasts 10 minutes.</p>
          </div>
          <ShieldCheck />
        </div>
        <div className="form-grid">
          <Button onClick={sendCode} disabled={busy}>Send verification code</Button>
          {reauthSent ? (
            <>
              <TextField label="Verification code" value={code} onChange={(event) => setCode(event.target.value)} inputMode="numeric" maxLength={6} placeholder="6-digit code" />
              <Button onClick={verifyCode} disabled={busy || code.length !== 6}>Verify code</Button>
            </>
          ) : null}
        </div>
      </Card>

      <Card>
        <div className="section-head">
          <div>
            <h2>New encrypted export</h2>
            <p>The passphrase is never stored or emailed. You will need it again to restore the archive.</p>
          </div>
        </div>
        <div className="form-grid">
          <TextField label="Passphrase" type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} autoComplete="new-password" />
          <TextField label="Confirm passphrase" type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" />
          <label className="check-row">
            <input type="checkbox" checked={includeSecrets} onChange={(event) => setIncludeSecrets(event.target.checked)} />
            Include configured secret values in the encrypted archive
          </label>
          {includeSecrets ? (
            <Banner tone="warn">Secret inclusion is owner-only. Anyone with the archive and passphrase can read those values.</Banner>
          ) : null}
          <Button onClick={createExport} disabled={busy || passphrase.length < 14 || passphrase !== confirm}>
            {busy ? 'Working…' : 'Create encrypted export'}
          </Button>
        </div>
      </Card>

      <Card>
        <div className="section-head">
          <div>
            <h2>Restore from an encrypted archive</h2>
            <p>The archive is uploaded in parts, restored into isolated staging, and verified before anything becomes live.</p>
          </div>
        </div>
        <div className="form-grid">
          <TextField label="Archive file" type="file" accept=".dbarchive,.bin" onChange={(event) => setImportFile(event.target.files?.[0] ?? null)} />
          <TextField label="Archive passphrase" type="password" value={importPassphrase} onChange={(event) => setImportPassphrase(event.target.value)} autoComplete="off" />
          <Button onClick={uploadRestore} disabled={busy || !importFile || importPassphrase.length < 14}>
            {busy ? 'Working…' : 'Upload and verify restore'}
          </Button>
        </div>
      </Card>

      <Card>
        <div className="section-head">
          <div>
            <h2>Backup jobs</h2>
            <p>Exports are emailed as encrypted, single-use download links.</p>
          </div>
          <Button tone="plain" onClick={() => void load()} disabled={loading}>Refresh</Button>
        </div>
        {loading ? <Loading what="backup jobs" /> : jobs.length === 0 ? (
          <EmptyState title="No backup jobs yet" body="Your completed and in-progress exports will appear here." />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>Created</th><th>Type</th><th>Status</th><th>Archive</th><th /></tr></thead>
              <tbody>
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td>{dateTime(job.createdAt)}</td>
                    <td>{job.kind}</td>
                    <td><span className="status-pill">{job.status.replaceAll('_', ' ')}</span></td>
                    <td className="mono">{job.archiveId ?? '—'}</td>
                    <td>{job.kind === 'import' && job.status === 'verified' ? <Button tone="primary" onClick={() => void promote(job.id)} disabled={busy}>Promote</Button> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

    </div>
  );
}
