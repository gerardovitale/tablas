import { addMissingTable, erdLimits, makeErdModel, type ErdColumn, type ErdEdge, type ErdModel, type ErdTable } from './erd';
import { buildErdPayload, erdErrorPayload, ERD_UNAVAILABLE_MESSAGE, type ErdPayload, type GetErdMessage } from './erdMessage';
import { errorMessage } from './tableData';
import { listSqliteTables, type SqliteHandle } from './sqliteParser';

/**
 * A primary key admits NULL in a rowid table: only a lone `INTEGER PRIMARY KEY` is the rowid alias
 * and cannot. WITHOUT ROWID and STRICT tables report their keys NOT NULL through the pragma itself.
 */
function markRowidKey(columns: ErdColumn[]): void {
  const keyColumns = columns.filter((column) => column.pk !== undefined);
  if (keyColumns.length === 1 && keyColumns[0].type.trim().toUpperCase() === 'INTEGER') {
    keyColumns[0].notNull = true;
  }
}

/**
 * The ER model of a SQLite file: its tables and views with their columns, and the foreign keys
 * `PRAGMA foreign_key_list` reports. Runs on the viewer's own handle (the SQL box's worker holds a
 * separate copy); sql.js is synchronous, so the whole thing is one pass of two prepared statements
 * bound once per table. Kept free of any `vscode` import so it can be unit-tested from `test/unit/`.
 */
export function sqliteErdModel(handle: SqliteHandle): ErdModel {
  const refs = listSqliteTables(handle);
  const tables: ErdTable[] = [];
  const byLowerName = new Map<string, ErdTable>();
  let columnCount = 0;
  let truncated = refs.length > erdLimits.maxTables;

  const columnsStatement = handle.db.prepare('SELECT name, type, "notnull", pk FROM pragma_table_xinfo(?) WHERE hidden IN (0, 2, 3)');
  try {
    for (const ref of refs.slice(0, erdLimits.maxTables)) {
      const columns: ErdColumn[] = [];
      if (columnCount >= erdLimits.maxColumns) {
        truncated = true;
      } else {
        columnsStatement.bind([ref.name]);
        try {
          while (columnsStatement.step()) {
            if (columnCount >= erdLimits.maxColumns) {
              truncated = true;
              break;
            }
            const [name, type, notNull, pk] = columnsStatement.get() as [string, string | null, number, number];
            const pkPosition = Number(pk);
            columns.push({
              name: String(name),
              type: String(type ?? ''),
              ...(pkPosition > 0 && { pk: pkPosition }),
              ...(Number(notNull) === 1 && { notNull: true }),
            });
            columnCount++;
          }
        } finally {
          columnsStatement.reset();
        }
        markRowidKey(columns);
      }
      const table: ErdTable = { name: ref.name, table: ref.name, type: ref.type === 'view' ? 'view' : 'table', columns };
      tables.push(table);
      byLowerName.set(ref.name.toLowerCase(), table);
    }
  } finally {
    columnsStatement.free();
  }

  const edges: ErdEdge[] = [];
  const keysStatement = handle.db.prepare('SELECT id, "table", "from", "to" FROM pragma_foreign_key_list(?) ORDER BY id, seq');
  try {
    for (const table of tables.filter((t) => t.type === 'table')) {
      // One constraint is several rows (one per column) sharing an `id`.
      const keys = new Map<number, { parent: string; from: string[]; to: Array<string | null> }>();
      keysStatement.bind([table.name]);
      try {
        while (keysStatement.step()) {
          const [id, parent, from, to] = keysStatement.get() as [number, string, string, string | null];
          const key = keys.get(Number(id)) ?? { parent: String(parent), from: [], to: [] };
          keys.set(Number(id), key);
          key.from.push(String(from));
          key.to.push(to === null ? null : String(to));
        }
      } finally {
        keysStatement.reset();
      }
      for (const key of keys.values()) {
        const parent = byLowerName.get(key.parent.toLowerCase());
        // `to` is NULL when the key names no columns: it points at the parent's primary key.
        const primaryKey = parent ? parent.columns.filter((c) => c.pk !== undefined).sort((a, b) => a.pk! - b.pk!).map((c) => c.name) : [];
        const toColumns = key.to.map((column, index) => column ?? primaryKey[index] ?? 'rowid');
        const target = parent ? parent.name : addMissingTable(tables, undefined, key.parent, toColumns);
        edges.push({ from: table.name, fromColumns: key.from, to: target, toColumns });
      }
    }
  } finally {
    keysStatement.free();
  }
  return makeErdModel(tables, edges, truncated);
}

const models = new WeakMap<SqliteHandle, ErdModel>();

/**
 * The answer to a `get-erd` request. The model is read once per handle (a SQLite handle is a snapshot
 * of the file and never reloaded), so a change of focus or hops only lays out again.
 */
export function sqliteErdPayload(message: GetErdMessage, handle: SqliteHandle | undefined): ErdPayload {
  if (!handle) {
    return erdErrorPayload(message, ERD_UNAVAILABLE_MESSAGE);
  }
  try {
    let model = models.get(handle);
    if (!model) {
      model = sqliteErdModel(handle);
      models.set(handle, model);
    }
    return buildErdPayload(model, message);
  } catch (err) {
    return erdErrorPayload(message, errorMessage(err));
  }
}
