import { builtInto, relationKey, type DbtRelation, type DbtRelationship } from './dbt';
import { schemaOf, type ErdEdge, type ErdModel, type ErdTable } from './erd';

/**
 * Adds the relationships dbt states (`relationships` tests, `foreign_key` constraints) to the ER
 * model of a DuckDB file, which a dbt-built warehouse rarely declares itself. Kept free of any
 * `vscode` import so it can be unit-tested from `test/unit/`.
 */

/** The table's own spelling of each name in `columns`, or `undefined` when one is not there. */
function ownColumns(byLower: ReadonlyMap<string, string>, columns: readonly string[]): string[] | undefined {
  const found = columns.map((column) => byLower.get(column.toLowerCase()));
  return found.every((column): column is string => column !== undefined) ? found : undefined;
}

/** Two relationships with the same key join the same column pairs of the same tables. */
function edgeKey(edge: ErdEdge): string {
  const pairs = edge.fromColumns.map((column, i) => [column, edge.toColumns[i]]).sort();
  return JSON.stringify([edge.from, edge.to, pairs]).toLowerCase();
}

/**
 * A new model with dbt's relationships as extra edges (`model` itself is left as it is: it is cached
 * per database handle, and the manifest can change under it). A relationship counts only when dbt
 * built both ends into the file whose catalog is `catalog` and the file has both tables and every column: a
 * model that was not built, or is ephemeral, adds nothing. A declared key wins over a constraint,
 * and a constraint over a test.
 */
export function withDbtEdges(model: ErdModel, relationships: readonly DbtRelationship[], catalog: string): ErdModel {
  const tables = new Map(
    model.tables.filter((table) => table.type !== 'missing').map((table) => [relationKey(schemaOf(table), table.table), table] as const)
  );
  const tableOf = (relation: DbtRelation): ErdTable | undefined =>
    relation.materialized !== 'ephemeral' && builtInto(relation, catalog)
      ? tables.get(relationKey(relation.schema, relation.relation))
      : undefined;
  const spellings = new Map<ErdTable, Map<string, string>>();
  const spellingOf = (table: ErdTable): Map<string, string> => {
    let byLower = spellings.get(table);
    if (!byLower) {
      byLower = new Map(table.columns.map((column) => [column.name.toLowerCase(), column.name] as const));
      spellings.set(table, byLower);
    }
    return byLower;
  };
  const seen = new Set(model.edges.map(edgeKey));
  const added: ErdEdge[] = [];
  const ordered = [...relationships].sort((a, b) => Number(a.origin === 'dbt-test') - Number(b.origin === 'dbt-test'));
  for (const relationship of ordered) {
    const child = tableOf(relationship.from);
    const parent = tableOf(relationship.to);
    if (!child || !parent) {
      continue;
    }
    const fromColumns = ownColumns(spellingOf(child), relationship.fromColumns);
    const toColumns = ownColumns(spellingOf(parent), relationship.toColumns);
    // A column that references itself says nothing.
    if (!fromColumns || !toColumns || (child === parent && fromColumns.join('\n') === toColumns.join('\n'))) {
      continue;
    }
    const edge: ErdEdge = { from: child.name, fromColumns, to: parent.name, toColumns, origin: relationship.origin };
    const key = edgeKey(edge);
    if (!seen.has(key)) {
      seen.add(key);
      added.push(edge);
    }
  }
  return added.length === 0 ? model : { ...model, edges: [...model.edges, ...added] };
}
