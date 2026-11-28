export interface CatalogQuery {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}

export interface PostgresColumn {
  name: string;
  dataType: string;
  udtName: string;
  nullable: boolean;
  defaultValue: string | null;
  isGenerated: boolean;
  generationExpression: string | null;
  ordinal: number;
}

export interface PostgresTable {
  name: string;
  kind: string;
  rowSecurity: boolean;
  forceRowSecurity: boolean;
  columns: PostgresColumn[];
  primaryKey: string[];
}

export interface PostgresConstraint {
  name: string;
  tableName: string;
  type: string;
  definition: string;
  validated: boolean;
  deferrable: boolean;
  deferred: boolean;
}

export interface PostgresIndex {
  name: string;
  tableName: string;
  unique: boolean;
  primary: boolean;
  partial: boolean;
  valid: boolean;
  definition: string;
}

export interface PostgresTrigger {
  name: string;
  tableName: string;
  enabled: string;
  definition: string;
}

export interface PostgresFunction {
  name: string;
  definition: string;
}

export interface PostgresSchemaInventory {
  schemaName: string;
  tables: PostgresTable[];
  constraints: PostgresConstraint[];
  indexes: PostgresIndex[];
  triggers: PostgresTrigger[];
  functions: PostgresFunction[];
}

export interface PostgresSequenceState {
  schemaName: string;
  name: string;
  dataType: string;
  startValue: string;
  minValue: string;
  maxValue: string;
  incrementBy: string;
  cycle: boolean;
  cacheSize: string;
  lastValue: string;
  isCalled: boolean;
}

export function quotePostgresIdentifier(value: string): string {
  if (value.length === 0 || value.includes('\0')) throw new Error('Postgres identifier is invalid');
  return `"${value.replace(/"/g, '""')}"`;
}

export async function discoverPostgresSchema(
  db: CatalogQuery,
  schemaName: string,
): Promise<PostgresSchemaInventory> {
  const tableRows = await db.query<{
    relname: string;
    relkind: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')
        AND c.relname NOT LIKE '__drizzle_%'
      ORDER BY c.relname`,
    [schemaName],
  );
  const columnRows = await db.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    udt_name: string;
    is_nullable: string;
    column_default: string | null;
    is_generated: string;
    generation_expression: string | null;
    ordinal_position: number;
  }>(
    `SELECT table_name, column_name, data_type, udt_name, is_nullable,
            column_default, is_generated, generation_expression, ordinal_position
       FROM information_schema.columns
      WHERE table_schema = $1
      ORDER BY table_name, ordinal_position`,
    [schemaName],
  );
  const primaryRows = await db.query<{ table_name: string; attname: string; ordinality: number }>(
    `SELECT c.relname AS table_name, a.attname, keys.ordinality
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS keys(attnum, ordinality)
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = keys.attnum
      WHERE n.nspname = $1 AND i.indisprimary
      ORDER BY c.relname, keys.ordinality`,
    [schemaName],
  );
  const constraintRows = await db.query<{
    conname: string;
    relname: string;
    contype: string;
    definition: string;
    convalidated: boolean;
    condeferrable: boolean;
    condeferred: boolean;
  }>(
    `SELECT con.conname, c.relname, con.contype, pg_get_constraintdef(con.oid) AS definition,
            con.convalidated, con.condeferrable, con.condeferred
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
      ORDER BY c.relname, con.conname`,
    [schemaName],
  );
  const indexRows = await db.query<{
    indexname: string;
    tablename: string;
    indexdef: string;
  }>(
    `SELECT indexname, tablename, indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY tablename, indexname`,
    [schemaName],
  );
  const indexFlags = await db.query<{
    relname: string;
    indexrelname: string;
    indisunique: boolean;
    indisprimary: boolean;
    indisvalid: boolean;
    predicate: string | null;
  }>(
    `SELECT c.relname, ic.relname AS indexrelname, i.indisunique, i.indisprimary,
            i.indisvalid, pg_get_expr(i.indpred, i.indrelid) AS predicate
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1`,
    [schemaName],
  );
  const triggerRows = await db.query<{
    trigger_name: string;
    table_name: string;
    tgenabled: string;
    definition: string;
  }>(
    `SELECT t.tgname AS trigger_name, c.relname AS table_name, t.tgenabled,
            pg_get_triggerdef(t.oid) AS definition
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT t.tgisinternal
      ORDER BY c.relname, t.tgname`,
    [schemaName],
  );
  const functionRows = await db.query<{ proname: string; definition: string }>(
    `SELECT p.proname, pg_get_functiondef(p.oid) AS definition
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 AND p.prokind IN ('f', 'p')
      ORDER BY p.proname, p.oid`,
    [schemaName],
  );

  const columnsByTable = new Map<string, PostgresColumn[]>();
  for (const row of columnRows.rows) {
    const list = columnsByTable.get(row.table_name) ?? [];
    list.push({
      name: row.column_name,
      dataType: row.data_type,
      udtName: row.udt_name,
      nullable: row.is_nullable === 'YES',
      defaultValue: row.column_default,
      isGenerated: row.is_generated !== 'NEVER',
      generationExpression: row.generation_expression,
      ordinal: Number(row.ordinal_position),
    });
    columnsByTable.set(row.table_name, list);
  }
  const primaryByTable = new Map<string, string[]>();
  for (const row of primaryRows.rows) {
    const list = primaryByTable.get(row.table_name) ?? [];
    list.push(row.attname);
    primaryByTable.set(row.table_name, list);
  }
  const flagsByIndex = new Map(indexFlags.rows.map((row) => [`${row.relname}:${row.indexrelname}`, row]));

  return {
    schemaName,
    tables: tableRows.rows.map((row) => ({
      name: row.relname,
      kind: row.relkind,
      rowSecurity: row.relrowsecurity,
      forceRowSecurity: row.relforcerowsecurity,
      columns: columnsByTable.get(row.relname) ?? [],
      primaryKey: primaryByTable.get(row.relname) ?? [],
    })),
    constraints: constraintRows.rows.map((row) => ({
      name: row.conname,
      tableName: row.relname,
      type: row.contype,
      definition: row.definition,
      validated: row.convalidated,
      deferrable: row.condeferrable,
      deferred: row.condeferred,
    })),
    indexes: indexRows.rows.map((row) => {
      const flags = flagsByIndex.get(`${row.tablename}:${row.indexname}`);
      return {
        name: row.indexname,
        tableName: row.tablename,
        unique: flags?.indisunique ?? false,
        primary: flags?.indisprimary ?? false,
        partial: Boolean(flags?.predicate),
        valid: flags?.indisvalid ?? true,
        definition: row.indexdef,
      };
    }),
    triggers: triggerRows.rows.map((row) => ({
      name: row.trigger_name,
      tableName: row.table_name,
      enabled: row.tgenabled,
      definition: row.definition,
    })),
    functions: functionRows.rows.map((row) => ({ name: row.proname, definition: row.definition })),
  };
}

export async function readPostgresSequences(
  db: CatalogQuery,
  schemaName: string,
): Promise<PostgresSequenceState[]> {
  const rows = await db.query<{
    sequencename: string;
    data_type: string;
    start_value: string;
    min_value: string;
    max_value: string;
    increment_by: string;
    cycle: boolean;
    cache_size: string;
  }>(
    `SELECT sequencename, data_type, start_value, min_value, max_value,
            increment_by, cycle, cache_size
       FROM pg_sequences WHERE schemaname = $1 ORDER BY sequencename`,
    [schemaName],
  );
  const states: PostgresSequenceState[] = [];
  for (const row of rows.rows) {
    const state = await db.query<{ last_value: string; is_called: boolean }>(
      `SELECT last_value, is_called FROM ${quotePostgresIdentifier(schemaName)}.${quotePostgresIdentifier(row.sequencename)}`,
    );
    states.push({
      schemaName,
      name: row.sequencename,
      dataType: row.data_type,
      startValue: String(row.start_value),
      minValue: String(row.min_value),
      maxValue: String(row.max_value),
      incrementBy: String(row.increment_by),
      cycle: row.cycle,
      cacheSize: String(row.cache_size),
      lastValue: String(state.rows[0]?.last_value),
      isCalled: state.rows[0]?.is_called === true,
    });
  }
  return states;
}
