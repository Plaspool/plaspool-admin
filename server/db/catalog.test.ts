import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite, types } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import * as schema from './schema';
import { migrateWithReplayCheck } from './replay';
import { discoverPostgresSchema, readPostgresSequences } from './catalog';

let client: PGlite;

beforeAll(async () => {
  client = new PGlite({ parsers: { [types.INT8]: (value: string) => value } });
  const db = drizzle(client, { schema });
  await migrateWithReplayCheck(db as never, 'server/db/migrations', migrate);
}, 120_000);

afterAll(async () => {
  await client?.close();
});

function queryable() {
  return {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(text: string, params: unknown[] = []) {
      const result = await client.query<T>(text, params);
      return { rows: result.rows };
    },
  };
}

describe('Postgres catalog discovery', () => {
  it('discovers exactly 80 public application tables', async () => {
    const inventory = await discoverPostgresSchema(queryable(), 'public');

    expect(inventory.tables).toHaveLength(80);
    expect(inventory.tables.map((table) => table.name)).toEqual(
      expect.arrayContaining([
        'users',
        'posts',
        'shop_orders',
        'shop_auth_assertions',
        'shop_shipping_zones',
        'shop_shipping_options',
        'shop_delivery_areas',
        'marketing_discount_redemptions',
        'shop_currency_settings',
        'shop_fx_rates',
        'shop_variant_multipliers',
        'shop_order_revisions',
      ]),
    );
  });

  it('captures generated columns, constraints, indexes, triggers, and functions', async () => {
    const inventory = await discoverPostgresSchema(queryable(), 'public');
    const posts = inventory.tables.find((table) => table.name === 'posts');

    expect(posts?.columns.some((column) => column.name === 'search' && column.isGenerated)).toBe(true);
    expect(inventory.constraints.length).toBeGreaterThan(300);
    expect(inventory.indexes.length).toBeGreaterThan(200);
    expect(inventory.triggers).toHaveLength(9);
    expect(inventory.functions).toHaveLength(12);
  });

  it('captures the application order-number sequence and its state', async () => {
    const sequences = await readPostgresSequences(queryable(), 'public');

    expect(sequences).toHaveLength(1);
    expect(sequences[0]).toMatchObject({
      name: 'shop_order_number_seq',
      lastValue: '1',
      isCalled: false,
    });
  });
});
