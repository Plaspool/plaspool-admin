import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { getEnv } from '../env';
import { canonicalJson } from './archive';

export interface DownloadTokenPayload {
  jobId: string;
  artifactId: string;
  action: 'download';
  expiresAt: number;
}

export interface DownloadTokenStore {
  consume(input: { jobId: string; artifactId: string; tokenHash: string; now: number }): Promise<boolean>;
}

function secret(): Uint8Array {
  return new TextEncoder().encode(getEnv().SESSION_SECRET);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
    const binary = atob(base64);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let index = 0; index < a.length; index += 1) mismatch |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return mismatch === 0;
}

function mac(payload: DownloadTokenPayload, nonce: string): string {
  return hex(hmac(sha256, secret(), new TextEncoder().encode(canonicalJson({ ...payload, nonce }))));
}

export function hashDownloadToken(token: string): string {
  return hex(hmac(sha256, secret(), new TextEncoder().encode(token)));
}

export function mintDownloadToken(payload: DownloadTokenPayload): { token: string; tokenHash: string } {
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const signature = mac(payload, nonce);
  const token = `${nonce}.${signature}`;
  return { token, tokenHash: hashDownloadToken(token) };
}

export function verifyDownloadToken(token: string, payload: DownloadTokenPayload): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const nonce = fromBase64url(parts[0] ?? '');
  if (!nonce || nonce.byteLength !== 32) return false;
  const expected = mac(payload, parts[0]);
  return constantTimeEqual(expected, parts[1] ?? '');
}

interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
}

export function createPgDownloadTokenStore(db: Pool | PoolClient | Queryable): DownloadTokenStore {
  const query = db.query.bind(db) as Queryable['query'];
  return {
    async consume({ jobId, artifactId, tokenHash, now }) {
      const result = await query(
        `UPDATE plaspool_control.artifacts
            SET redeemed_at = $4
          WHERE job_id = $1 AND id = $2 AND token_hash = $3
            AND expires_at > $4 AND redeemed_at IS NULL
          RETURNING id`,
        [jobId, artifactId, tokenHash, now],
      );
      return result.rowCount === 1;
    },
  };
}
