import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { getEnv } from '../env';

export interface ReauthChallenge {
  id: string;
  userId: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
  consumedAt: number | null;
  createdAt: number;
}

export interface ReauthGrant {
  id: string;
  userId: string;
  challengeId: string;
  expiresAt: number;
  createdAt: number;
}

export interface ReauthStore {
  createChallenge(userId: string, now: number, ttlMs: number): Promise<{ id: string; code: string }>;
  verifyChallenge(userId: string, codeHash: string, now: number): Promise<{ id: string; userId: string }>;
  createGrant(challengeId: string, userId: string, expiresAt: number, now: number): Promise<ReauthGrant>;
  hasRecentGrant(userId: string, now: number): Promise<boolean>;
  countRecentChallenges(userId: string, now: number, windowMs: number): Promise<number>;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let index = 0; index < a.length; index += 1) mismatch |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return mismatch === 0;
}

async function hashCode(code: string): Promise<string> {
  const secret = getEnv().SESSION_SECRET;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(code));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  const value = ((bytes[0] << 24) >>> 0) % 1_000_000;
  return value.toString().padStart(6, '0');
}

export function createInMemoryReauthStore(): ReauthStore & { snapshot(): ReauthChallenge | null } {
  const challenges = new Map<string, ReauthChallenge>();
  const grants = new Map<string, ReauthGrant>();

  function latest(userId: string): ReauthChallenge | undefined {
    return Array.from(challenges.values())
      .filter((challenge) => challenge.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  return {
    async createChallenge(userId, now, ttlMs) {
      const code = newCode();
      const challenge: ReauthChallenge = {
        id: crypto.randomUUID(),
        userId,
        codeHash: await hashCode(code),
        expiresAt: now + ttlMs,
        attempts: 0,
        consumedAt: null,
        createdAt: now,
      };
      challenges.set(challenge.id, challenge);
      return { id: challenge.id, code };
    },

    async verifyChallenge(userId, codeHash, now) {
      const challenge = latest(userId);
      if (!challenge) throw new Error('Reauthentication challenge not found');
      if (challenge.consumedAt !== null) throw new Error('Reauthentication challenge already consumed');
      if (challenge.expiresAt <= now) throw new Error('Reauthentication challenge expired');
      if (challenge.attempts >= 5) throw new Error('Reauthentication attempt limit reached');
      challenge.attempts += 1;
      if (!constantTimeEqual(challenge.codeHash, codeHash)) throw new Error('Reauthentication code is invalid');
      challenge.consumedAt = now;
      return { id: challenge.id, userId: challenge.userId };
    },

    async createGrant(challengeId, userId, expiresAt, now) {
      const grant: ReauthGrant = {
        id: crypto.randomUUID(),
        userId,
        challengeId,
        expiresAt,
        createdAt: now,
      };
      grants.set(grant.id, grant);
      return grant;
    },

    async hasRecentGrant(userId, now) {
      return Array.from(grants.values()).some((grant) => grant.userId === userId && grant.expiresAt > now);
    },

    async countRecentChallenges(userId, now, windowMs) {
      return Array.from(challenges.values()).filter((challenge) => challenge.userId === userId && challenge.createdAt > now - windowMs).length;
    },

    snapshot() {
      return Array.from(challenges.values()).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
    },
  };
}

export async function verifyReauthChallenge(
  store: ReauthStore,
  userId: string,
  code: string,
  now: number,
  options: { grantTtlMs?: number } = {},
): Promise<ReauthGrant> {
  const verified = await store.verifyChallenge(userId, await hashCode(code), now);
  return store.createGrant(verified.id, verified.userId, now + (options.grantTtlMs ?? 500), now);
}

interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
}

export function createPgReauthStore(db: Pool | PoolClient | Queryable): ReauthStore {
  const query = db.query.bind(db) as Queryable['query'];
  return {
    async createChallenge(userId, now, ttlMs) {
      const code = newCode();
      const id = crypto.randomUUID();
      await query(
        `INSERT INTO plaspool_control.reauth_challenges
           (id, user_id, code_hash, expires_at, attempts, created_at)
         VALUES ($1,$2,$3,$4,0,$5)`,
        [id, userId, await hashCode(code), now + ttlMs, now],
      );
      return { id, code };
    },

    async verifyChallenge(userId, codeHash, now) {
      const updated = await query<{ id: string; code_hash: string; consumed_at: number | null }>(
        `UPDATE plaspool_control.reauth_challenges
            SET attempts = attempts + 1,
                consumed_at = CASE WHEN code_hash = $3 THEN $2::bigint ELSE NULL END
          WHERE id = (
            SELECT id FROM plaspool_control.reauth_challenges
             WHERE user_id=$1 AND consumed_at IS NULL AND expires_at>$2 AND attempts<5
             ORDER BY created_at DESC LIMIT 1
          )
          RETURNING id, code_hash, consumed_at`,
        [userId, now, codeHash],
      );
      const row = updated.rows[0];
      if (!row) throw new Error('Reauthentication challenge expired, consumed, or attempt limit reached');
      if (row.consumed_at === null || !constantTimeEqual(row.code_hash, codeHash)) throw new Error('Reauthentication code is invalid');
      return { id: row.id, userId };
    },

    async createGrant(challengeId, userId, expiresAt, now) {
      const grant: ReauthGrant = { id: crypto.randomUUID(), userId, challengeId, expiresAt, createdAt: now };
      await query(
        `INSERT INTO plaspool_control.reauth_grants (id,user_id,challenge_id,expires_at,created_at)
         VALUES ($1,$2,$3,$4,$5)`,
        [grant.id, grant.userId, grant.challengeId, grant.expiresAt, grant.createdAt],
      );
      return grant;
    },

    async hasRecentGrant(userId, now) {
      const result = await query(
        `SELECT 1 FROM plaspool_control.reauth_grants WHERE user_id=$1 AND expires_at>$2 LIMIT 1`,
        [userId, now],
      );
      return result.rowCount === 1;
    },

    async countRecentChallenges(userId, now, windowMs) {
      const result = await query<{ count: number }>(
        `SELECT count(*)::int AS count FROM plaspool_control.reauth_challenges
          WHERE user_id=$1 AND created_at>$2`,
        [userId, now - windowMs],
      );
      return Number(result.rows[0]?.count ?? 0);
    },
  };
}
