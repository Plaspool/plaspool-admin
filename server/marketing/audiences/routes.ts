import { Hono } from 'hono';
import { z } from 'zod';
import { pathParam, readJson, str } from '../../middleware/errors';
import { requireAuth } from '../../middleware/session';
import { currentDb, currentUser } from '../../app-env';
import { NotFoundError } from '../../repo/errors';
import { AUDIENCE_KINDS } from '../schema';
import {
  createAudience,
  deleteAudience,
  getAudience,
  listAudiences,
  patchAudience,
} from './repo';
import { audienceReach } from './membership';
import type { AppEnv } from '../../app-env';

export const routes = new Hono<AppEnv>();

const auth = requireAuth();
const staff = requireAuth();

const NAME = str().trim().min(1).max(120);
const KIND = z.enum(AUDIENCE_KINDS);

const EMAIL = str().trim().max(320);
const MEMBERS = z.array(EMAIL).max(500);

const INT4_MAX = 2_147_483_647;
const REVISION = z.number().int().min(1).max(INT4_MAX);

const CreateBody = z
  .object({ name: NAME, kind: KIND, members: MEMBERS.optional() })
  .strict();

const PatchBody = z
  .object({
    name: NAME.optional(),
    kind: KIND.optional(),
    members: MEMBERS.optional(),
    expectedRevision: REVISION,
  })
  .strict();

const DeleteBody = z.object({ expectedRevision: REVISION }).strict();

routes.get('/audiences', auth, async (c) => {
  const audiences = await listAudiences(currentDb(c));
  return c.json({ audiences });
});

routes.get('/audiences/reach', auth, async (c) => c.json({ reach: await audienceReach(currentDb(c)) }));

routes.get('/audiences/:id', auth, async (c) => {
  const id = pathParam(c, 'id');
  const audience = await getAudience(currentDb(c), id);
  if (audience === null) throw new NotFoundError(id);
  return c.json({ audience });
});

routes.post('/audiences', staff, async (c) => {
  const draft = await readJson(c, CreateBody);
  const audience = await createAudience(currentDb(c), draft, {
    actorId: currentUser(c).id,
    now: Date.now(),
  });
  return c.json({ audience }, 201);
});

routes.patch('/audiences/:id', staff, async (c) => {
  const id = pathParam(c, 'id');
  const { expectedRevision, ...patch } = await readJson(c, PatchBody);
  const audience = await patchAudience(currentDb(c), id, patch, {
    expectedRevision,
    actorId: currentUser(c).id,
    now: Date.now(),
  });
  return c.json({ audience });
});

routes.delete('/audiences/:id', staff, async (c) => {
  const id = pathParam(c, 'id');
  const { expectedRevision } = await readJson(c, DeleteBody);
  await deleteAudience(currentDb(c), id, { expectedRevision, now: Date.now() });
  return c.json({ ok: true });
});
