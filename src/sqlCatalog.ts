import { listDuckdbTables, runExclusive, type DuckdbHandle } from './duckdbParser';
import type { CatalogColumn, CatalogPayload, CatalogTable, GetCatalogMessage, SqlCatalog } from './queryMessage';
import { quoteIdentifierIfNeeded } from './sqlNames';
import { errorMessage, MAIN_SCHEMA } from './tableData';

/**
 * The completion catalog of a DuckDB handle (a database file, or the in-memory engine behind a
 * CSV/Parquet file): its tables and views with their columns, the engine's functions and its
 * keywords. Built under `runExclusive` like every other use of the connection, and kept per handle:
 * a handle is a snapshot of one file, and a reload's swap to a new handle drops it by itself.
 * Kept free of any `vscode` import so it can be unit-tested from `test/unit/`.
 */

/** Code constants, not settings: workspace settings can come from an untrusted repo. */
export const catalogLimits = {
  /** Columns sent; a database with more has the rest left out (`SqlCatalog.truncated`). */
  maxColumns: 20000,
};

const catalogs = new WeakMap<DuckdbHandle, Promise<SqlCatalog>>();

/** A name callable by its bare spelling: operators (`~~*`) and `__internal` helpers are not. */
const FUNCTION_NAME = '[A-Za-z_][A-Za-z0-9_]*';

/**
 * The catalog of `handle`. A cached one is returned at once (without waiting behind a running
 * query); a failure is not cached, so the next request tries again.
 */
export function duckdbCatalog(handle: DuckdbHandle): Promise<SqlCatalog> {
  const cached = catalogs.get(handle);
  if (cached) {
    return cached;
  }
  const built = buildCatalog(handle);
  catalogs.set(handle, built);
  built.catch(() => {
    if (catalogs.get(handle) === built) {
      catalogs.delete(handle);
    }
  });
  return built;
}

async function buildCatalog(handle: DuckdbHandle): Promise<SqlCatalog> {
  // The same listing as the table picker (views included, `main` first), so the two agree.
  const refs = await listDuckdbTables(handle);
  return runExclusive(handle, async () => {
    const { connection } = handle;
    const columnRows = (
      await connection.runAndReadAll(
        `SELECT table_schema, table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_catalog = current_database() AND table_schema NOT IN ('information_schema', 'pg_catalog')
         ORDER BY (table_schema = '${MAIN_SCHEMA}') DESC, table_schema, table_name, ordinal_position
         LIMIT ${catalogLimits.maxColumns + 1}`
      )
    ).getRowsJson();
    const truncated = columnRows.length > catalogLimits.maxColumns;
    const columnsByTable = new Map<string, CatalogColumn[]>();
    for (const row of truncated ? columnRows.slice(0, catalogLimits.maxColumns) : columnRows) {
      const key = tableKey(String(row[0]), String(row[1]));
      const name = String(row[2]);
      const column: CatalogColumn = { name, type: String(row[3]), sql: quoteIdentifierIfNeeded(name) };
      const list = columnsByTable.get(key);
      if (list) {
        list.push(column);
      } else {
        columnsByTable.set(key, [column]);
      }
    }
    const tables = refs.map((ref): CatalogTable => {
      const schema = ref.schema ?? MAIN_SCHEMA;
      const name = ref.table ?? ref.name;
      return {
        schema,
        name,
        type: ref.type === 'view' ? 'view' : 'table',
        schemaSql: quoteIdentifierIfNeeded(schema),
        sql: quoteIdentifierIfNeeded(name),
        columns: columnsByTable.get(tableKey(schema, name)) ?? [],
      };
    });

    const keywords = (await connection.runAndReadAll('SELECT keyword_name FROM duckdb_keywords() ORDER BY keyword_name'))
      .getRowsJson()
      .map((row) => String(row[0]));
    // One row per overload; a name can be a scalar and a table function at once (`range`).
    const functionRows = (
      await connection.runAndReadAll(
        `SELECT function_name,
                bool_or(function_type IN ('table', 'table_macro')) AS is_table,
                bool_or(function_type NOT IN ('table', 'table_macro')) AS is_scalar
         FROM duckdb_functions()
         WHERE function_type <> 'pragma'
           AND regexp_full_match(function_name, '${FUNCTION_NAME}') AND NOT starts_with(function_name, '__')
         GROUP BY function_name
         ORDER BY function_name`
      )
    ).getRowsJson();
    const functions: string[] = [];
    const tableFunctions: string[] = [];
    for (const row of functionRows) {
      const name = String(row[0]);
      if (row[1] === true) {
        tableFunctions.push(name);
      }
      if (row[2] === true) {
        functions.push(name);
      }
    }
    return { tables, functions, tableFunctions, keywords, ...(truncated && { truncated: true }) };
  });
}

export function tableKey(schema: string, table: string): string {
  return `${schema}\u0000${table}`;
}

/** Drops the kept catalog of `handle`: a view's columns follow the outside files it reads. */
export function forgetDuckdbCatalog(handle: DuckdbHandle): void {
  catalogs.delete(handle);
}

/** Answers a `get-catalog` request: the catalog, or the error text (never a stack). */
export async function catalogPayload(message: GetCatalogMessage, handle: DuckdbHandle | undefined, unavailable: string): Promise<CatalogPayload> {
  if (!handle) {
    return { seq: message.seq, error: unavailable };
  }
  try {
    return { seq: message.seq, catalog: await duckdbCatalog(handle) };
  } catch (err) {
    return { seq: message.seq, error: errorMessage(err) };
  }
}
