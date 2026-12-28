import type { DbtRelationship } from './dbt';
import { withDbtEdges } from './dbtErd';
import { addMissingTable, erdLimits, makeErdModel, schemaOf, type ErdColumn, type ErdEdge, type ErdModel, type ErdTable } from './erd';
import { listDuckdbTables, runExclusive, type DuckdbHandle } from './duckdbParser';
import { buildErdPayload, erdErrorPayload, ERD_UNAVAILABLE_MESSAGE, type ErdPayload, type GetErdMessage } from './erdMessage';
import { tableKey as key } from './sqlCatalog';
import { MAIN_SCHEMA, errorMessage } from './tableData';

/**
 * The ER model of a DuckDB file: the picker's own table listing (so the two agree), every column
 * from `information_schema`, and the primary and foreign keys from `duckdb_constraints()`. DuckDB
 * refuses a foreign key across schemas, so a key's parent is always looked up in the child's own
 * schema. Built under `runExclusive` like every other use of the connection and kept per handle (a
 * handle is a snapshot of one file; a reload's new handle starts without one). Kept free of any
 * `vscode` import so it can be unit-tested from `test/unit/`.
 */

const models = new WeakMap<DuckdbHandle, Promise<ErdModel>>();

/** The model of `handle`. A cached one is returned at once; a failure is not cached. */
export function duckdbErdModel(handle: DuckdbHandle): Promise<ErdModel> {
  const cached = models.get(handle);
  if (cached) {
    return cached;
  }
  const built = buildModel(handle);
  models.set(handle, built);
  built.catch(() => {
    if (models.get(handle) === built) {
      models.delete(handle);
    }
  });
  return built;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

async function buildModel(handle: DuckdbHandle): Promise<ErdModel> {
  const refs = await listDuckdbTables(handle);
  return runExclusive(handle, async () => {
    const { connection } = handle;
    const shown = refs.slice(0, erdLimits.maxTables);
    const tables: ErdTable[] = shown.map((ref) => ({
      name: ref.name,
      ...(ref.schema !== undefined && { schema: ref.schema }),
      table: ref.table ?? ref.name,
      type: ref.type === 'view' ? 'view' : 'table',
      columns: [],
    }));
    const byKey = new Map(tables.map((table) => [key(schemaOf(table), table.table), table] as const));
    // Tables past the cap: a key to one of them is left out, not drawn to a box claiming it is absent.
    const cutOff = new Set(refs.slice(shown.length).map((ref) => key(schemaOf(ref), ref.table ?? ref.name)));
    let truncated = refs.length > shown.length;

    const columnRows = (
      await connection.runAndReadAll(
        `SELECT table_schema, table_name, column_name, data_type, is_nullable
         FROM information_schema.columns
         WHERE table_catalog = current_database() AND table_schema NOT IN ('information_schema', 'pg_catalog')
         ORDER BY (table_schema = '${MAIN_SCHEMA}') DESC, table_schema, table_name, ordinal_position
         LIMIT ${erdLimits.maxColumns + 1}`
      )
    ).getRowsJson();
    if (columnRows.length > erdLimits.maxColumns) {
      truncated = true;
    }
    for (const row of columnRows.slice(0, erdLimits.maxColumns)) {
      const table = byKey.get(key(String(row[0]), String(row[1])));
      if (table) {
        const column: ErdColumn = { name: String(row[2]), type: String(row[3]) };
        if (row[4] === 'NO') {
          column.notNull = true;
        }
        table.columns.push(column);
      }
    }

    const constraintRows = (
      await connection.runAndReadAll(
        `SELECT schema_name, table_name, constraint_type, constraint_column_names,
                referenced_table, referenced_column_names
         FROM duckdb_constraints()
         WHERE database_name = current_database() AND constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY')
         ORDER BY schema_name, table_name, constraint_index`
      )
    ).getRowsJson();
    const edges: ErdEdge[] = [];
    for (const row of constraintRows) {
      const schema = String(row[0]);
      const child = byKey.get(key(schema, String(row[1])));
      if (!child) {
        continue;
      }
      const columns = strings(row[3]);
      if (row[2] === 'PRIMARY KEY') {
        columns.forEach((name, index) => {
          const column = child.columns.find((c) => c.name === name);
          if (column) {
            column.pk = index + 1;
            column.notNull = true;
          }
        });
        continue;
      }
      const toColumns = strings(row[5]);
      const parent = byKey.get(key(schema, String(row[4])));
      if (!parent && cutOff.has(key(schema, String(row[4])))) {
        continue;
      }
      const target = parent ? parent.name : addMissingTable(tables, schema === MAIN_SCHEMA ? undefined : schema, String(row[4]), toColumns);
      edges.push({
        from: child.name,
        fromColumns: columns,
        to: target,
        toColumns,
      });
    }
    return makeErdModel(tables, edges, truncated);
  });
}

/** Drops the kept model of `handle`: a view's columns follow the outside files it reads. */
export function forgetDuckdbErd(handle: DuckdbHandle): void {
  models.delete(handle);
}

/** The answer to a `get-erd` request: the diagram, or the error text (never a stack). */
export async function duckdbErdPayload(
  message: GetErdMessage,
  handle: DuckdbHandle | undefined,
  dbt?: { relationships: readonly DbtRelationship[]; catalog: string }
): Promise<ErdPayload> {
  if (!handle) {
    return erdErrorPayload(message, ERD_UNAVAILABLE_MESSAGE);
  }
  try {
    const model = await duckdbErdModel(handle);
    return buildErdPayload(dbt ? withDbtEdges(model, dbt.relationships, dbt.catalog) : model, message);
  } catch (err) {
    return erdErrorPayload(message, errorMessage(err));
  }
}
