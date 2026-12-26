import { sql } from 'drizzle-orm';
import { uniqueViolation } from '../../db/client';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import { foldEmail } from '../ledger/repo';
import {
  AudienceInUseError,
  DuplicateAudienceError,
  StaleMarketingWriteError,
} from '../errors';
import { ID, newId } from '../ids';
import type { SQL } from 'drizzle-orm';
import type { Db } from '../../db/client';
import type { AudienceKind } from '../schema';

export interface AudienceRow {
  id: string;
  name: string;
  kind: AudienceKind;
  memberCount: number;
  bannerCount: number;
  /** Programmes aimed at this bucket (migration 1500). Counted for the same reason the
   *  banners are: a promotion whose aim has been deleted stops reaching everybody the
   *  rule used to cover, and only its member list keeps working — silently. */
  promotionCount: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface Audience extends AudienceRow {
  members: string[];
}

export interface AudienceDraft {
  name: string;
  kind: AudienceKind;
  members?: string[];
}

export interface AudiencePatch {
  name?: string;
  kind?: AudienceKind;
  members?: string[];
}

export interface WriteOptions {
  actorId: string;
  now: number;
}

const AUDIENCE_NAME_UQ = 'marketing_audiences_name_uq';

const MAX_MEMBERS = 500;

const toMs = (value: unknown): number => Number(value);

function rowToAudience(row: Record<string, unknown>): AudienceRow {
  return {
    id: String(row.id),
    name: String(row.name),
    kind: row.kind as AudienceKind,
    memberCount: Number(row.member_count ?? 0),
    bannerCount: Number(row.banner_count ?? 0),
    promotionCount: Number(row.promotion_count ?? 0),
    revision: Number(row.revision),
    createdAt: toMs(row.created_at),
    updatedAt: toMs(row.updated_at),
  };
}

const COUNTS = sql.raw(`
  (SELECT count(*)::int FROM marketing_audience_members m WHERE m.audience_id = a.id) AS member_count,
  (SELECT count(*)::int FROM marketing_banners b WHERE b.audience_id = a.id) AS banner_count,
  (SELECT count(*)::int FROM marketing_promotions p WHERE p.audience_id = a.id) AS promotion_count`);

function memberRelation(list: string[]): SQL {
  if (list.length === 0) return sql`SELECT NULL::text AS email WHERE false`;
  const rows = list.map((email) => sql`(${email}::text)`);
  return sql`SELECT v.email FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(email)`;
}

export async function listAudiences(db: Db): Promise<AudienceRow[]> {
  const res = await db.execute(sql`
    SELECT a.id, a.name, a.kind, a.revision, a.created_at, a.updated_at, ${COUNTS}
      FROM marketing_audiences a
     ORDER BY lower(a.name), a.id`);
  return res.rows.map(rowToAudience);
}

export async function getAudience(db: Db, id: string): Promise<Audience | null> {
  const head = await db.execute(sql`
    SELECT a.id, a.name, a.kind, a.revision, a.created_at, a.updated_at, ${COUNTS}
      FROM marketing_audiences a WHERE a.id = ${id}`);
  const row = head.rows[0];
  if (row === undefined) return null;

  const members = await db.execute(sql`
    SELECT email FROM marketing_audience_members
     WHERE audience_id = ${id} ORDER BY email`);
  return {
    ...rowToAudience(row),
    members: members.rows.map((m) => String(m.email)),
  };
}

function normaliseMembers(list: string[]): string[] {
  const folded = new Set<string>();
  for (const raw of list) {
    if (raw.trim() === '') continue;
    folded.add(foldEmail(raw, 'members'));
  }
  if (folded.size > MAX_MEMBERS) throw new BadRequestError('members');
  return [...folded].sort();
}

export async function createAudience(
  db: Db,
  draft: AudienceDraft,
  opts: WriteOptions,
): Promise<Audience> {
  const name = draft.name.trim();
  if (name === '') throw new BadRequestError('name');
  const members = normaliseMembers(draft.members ?? []);
  const id = newId(ID.audience);

  const res = await db.execute(sql`
    WITH incoming AS (${memberRelation(members)}),
    made AS (
      INSERT INTO marketing_audiences (id, name, kind, revision, created_at, updated_at, created_by)
      VALUES (${id}, ${name}, ${draft.kind}, 1, ${opts.now}, ${opts.now}, ${opts.actorId}::uuid)
      ON CONFLICT (lower(name)) DO NOTHING
      RETURNING id, name, kind, revision, created_at, updated_at
    ),
    filled AS (
      INSERT INTO marketing_audience_members (audience_id, email, created_at, created_by)
      SELECT m.id, v.email, ${opts.now}, ${opts.actorId}::uuid
        FROM made m CROSS JOIN incoming v
      ON CONFLICT (audience_id, email) DO NOTHING
      RETURNING email
    )
    SELECT made.id, made.name, made.kind, made.revision, made.created_at, made.updated_at,
           (SELECT count(*)::int FROM filled) AS filled
      FROM made`);

  const row = res.rows[0];
  if (row === undefined) throw new DuplicateAudienceError(name);

  return {
    ...rowToAudience(row),
    members,
    memberCount: members.length,
    bannerCount: 0,
    promotionCount: 0,
  };
}

export async function patchAudience(
  db: Db,
  id: string,
  patch: AudiencePatch,
  opts: WriteOptions & { expectedRevision: number },
): Promise<Audience> {
  const current = await getAudience(db, id);
  if (current === null) throw new NotFoundError(id);

  const name = patch.name === undefined ? current.name : patch.name.trim();
  if (name === '') throw new BadRequestError('name');
  const kind = patch.kind === undefined ? current.kind : patch.kind;
  const incoming = patch.members === undefined ? null : normaliseMembers(patch.members);
  const members = incoming ?? current.members;

  const ctes: SQL[] = [sql`bumped AS (
      UPDATE marketing_audiences
         SET name = ${name}, kind = ${kind}, revision = revision + 1, updated_at = ${opts.now}
       WHERE id = ${id} AND revision = ${opts.expectedRevision}
      RETURNING id, name, kind, revision, created_at, updated_at)`];

  let counts = sql``;
  if (incoming !== null) {
    ctes.push(sql`incoming AS (${memberRelation(incoming)})`);
    ctes.push(sql`filled AS (
      INSERT INTO marketing_audience_members (audience_id, email, created_at, created_by)
      SELECT ${id}::text, v.email, ${opts.now}, ${opts.actorId}::uuid
        FROM incoming v
       WHERE EXISTS (SELECT 1 FROM bumped)
      ON CONFLICT (audience_id, email) DO NOTHING
      RETURNING email)`);
    ctes.push(sql`pruned AS (
      DELETE FROM marketing_audience_members
       WHERE audience_id = ${id}
         AND EXISTS (SELECT 1 FROM bumped)
         AND email NOT IN (SELECT email FROM incoming)
      RETURNING email)`);
    counts = sql`, (SELECT count(*)::int FROM filled) AS filled,
        (SELECT count(*)::int FROM pruned) AS pruned`;
  }

  let row: Record<string, unknown> | undefined;
  try {
    const res = await db.execute(sql`
      WITH ${sql.join(ctes, sql`, `)}
      SELECT bumped.id, bumped.name, bumped.kind, bumped.revision,
             bumped.created_at, bumped.updated_at${counts}
        FROM bumped`);
    row = res.rows[0];
  } catch (err) {
    if (uniqueViolation(err) === AUDIENCE_NAME_UQ) throw new DuplicateAudienceError(name);
    throw err;
  }

  if (row === undefined) {
    const fresh = await getAudience(db, id);
    throw new StaleMarketingWriteError(
      opts.expectedRevision,
      fresh?.revision ?? 0,
      'audience',
      fresh,
    );
  }

  return {
    ...rowToAudience(row),
    members,
    memberCount: members.length,
    bannerCount: current.bannerCount,
    promotionCount: current.promotionCount,
  };
}

export async function deleteAudience(
  db: Db,
  id: string,
  opts: { expectedRevision: number; now: number },
): Promise<void> {
  const open = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM marketing_banners WHERE audience_id = ${id}) AS banners,
      (SELECT count(*)::int FROM marketing_promotions WHERE audience_id = ${id}) AS promotions`);
  const banners = Number(open.rows[0]?.banners ?? 0);
  const promotions = Number(open.rows[0]?.promotions ?? 0);
  if (banners > 0 || promotions > 0) throw new AudienceInUseError(banners, promotions);

  const res = await db.execute(sql`
    WITH gone AS (
      DELETE FROM marketing_audiences
       WHERE id = ${id} AND revision = ${opts.expectedRevision}
      RETURNING id
    ),
    pruned AS (
      DELETE FROM marketing_audience_members
       WHERE audience_id = ${id}
         AND EXISTS (SELECT 1 FROM gone)
      RETURNING email
    )
    SELECT (SELECT count(*)::int FROM gone) AS gone,
           (SELECT count(*)::int FROM pruned) AS pruned`);

  if (Number(res.rows[0]?.gone ?? 0) === 0) {
    const fresh = await getAudience(db, id);
    if (fresh === null) throw new NotFoundError(id);
    throw new StaleMarketingWriteError(opts.expectedRevision, fresh.revision, 'audience', fresh);
  }
}
