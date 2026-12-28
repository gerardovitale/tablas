import {
  edgeText,
  erdLimits,
  erdToMermaid,
  layoutErd,
  schemaOf,
  selectSubgraph,
  type ErdHops,
  type ErdLayout,
  type ErdModel,
} from './erd';
import { MAIN_SCHEMA, errorMessage, type TableRef } from './tableData';

/**
 * The ER-diagram protocol between an editor's webview and its provider (SQLite and DuckDB files).
 * The webview asks once when the diagram is opened and again whenever the schema, the focus table
 * or the number of hops changes; the host answers with a finished layout (see `erd.ts` for its
 * units) so the webview only draws.
 *
 * Kept free of any `vscode` import so it can be unit-tested from `test/unit/`.
 */

/** webview -> host. Everything but `seq` is optional: no schema = the first one, no focus = all. */
export interface GetErdMessage {
  type: 'get-erd';
  /** One webview-wide counter, never reset, echoed in the answer. */
  seq: number;
  schema?: string;
  /** `TableRef.name` to centre the diagram on. */
  focus?: string;
  hops?: ErdHops;
}

export interface ErdRelationship {
  /** `orders(customer_id) → customers(id)`. */
  text: string;
  from: string;
  to: string;
}

export interface ErdPayload {
  /** Echo of `GetErdMessage.seq`. */
  seq: number;
  /** The schema drawn. */
  schema: string;
  /** Every schema with a table, `main` first; the webview offers a picker only for more than one. */
  schemas: string[];
  /** The tables and views of the drawn schema, for the focus picker. */
  tables: TableRef[];
  /** The focus and hops actually used. */
  focus?: string;
  hops: ErdHops;
  /** Absent when `tooLarge` or `error`. */
  layout?: ErdLayout;
  mermaid?: string;
  relationships?: ErdRelationship[];
  /** The schema declares no foreign key at all (the diagram is boxes only). */
  noForeignKeys?: boolean;
  /** What the dotted lines of this diagram are, when it has any. */
  undeclaredNote?: string;
  /** Set when other schemas' tables were left out of a whole-schema diagram to stay within the limit. */
  outsideNote?: string;
  /** More tables than one diagram allows (the whole schema, or a focus table's neighbourhood): narrow it. */
  tooLarge?: { tables: number; max: number };
  /** The file had more tables or columns than the model keeps. */
  truncated?: boolean;
  error?: string;
}

/** host -> webview. */
export interface ErdDataMessage {
  type: 'erd-data';
  payload: ErdPayload;
}

const HOPS: readonly unknown[] = [1, 2, 'all'];

/** True for a well-formed `get-erd` request. */
export function isGetErdMessage(message: unknown): message is GetErdMessage {
  if (typeof message !== 'object' || message === null) {
    return false;
  }
  const candidate = message as { type?: unknown; seq?: unknown; schema?: unknown; focus?: unknown; hops?: unknown };
  return (
    candidate.type === 'get-erd' &&
    typeof candidate.seq === 'number' &&
    (candidate.schema === undefined || typeof candidate.schema === 'string') &&
    (candidate.focus === undefined || typeof candidate.focus === 'string') &&
    (candidate.hops === undefined || HOPS.includes(candidate.hops))
  );
}

export function erdDataMessage(payload: ErdPayload): ErdDataMessage {
  return { type: 'erd-data', payload };
}

export const ERD_UNDECLARED_NOTE = 'Dotted lines come from dbt (tests and constraints); the database does not declare them.';

export const ERD_UNAVAILABLE_MESSAGE = 'The file is not open, so the diagram cannot be drawn. Refresh the file and try again.';

/** An answer that carries only the reason there is no diagram. */
export function erdErrorPayload(request: GetErdMessage, error: string): ErdPayload {
  return { seq: request.seq, schema: request.schema ?? MAIN_SCHEMA, schemas: [], tables: [], hops: request.hops ?? 1, error };
}

export const ERD_OUTSIDE_NOTE = `Related tables of other schemas are left out: with them the diagram would pass ${erdLimits.maxLayoutTables} tables. Focus a table to see them.`;

/** The answer to `request` over `model`; never throws (a layout failure becomes `error`). */
export function buildErdPayload(model: ErdModel, request: GetErdMessage): ErdPayload {
  const schemas = model.schemas.length > 0 ? model.schemas : [MAIN_SCHEMA];
  const asked = request.schema !== undefined && schemas.includes(request.schema) ? request.schema : schemas[0];
  const hops: ErdHops = request.hops ?? 1;
  const base: ErdPayload = { seq: request.seq, schema: asked, schemas, tables: [], hops, ...(model.truncated && { truncated: true }) };
  try {
    // A focus in another schema (a box a relationship brought in) switches to that schema.
    let subgraph = selectSubgraph(model, { schema: asked, focus: request.focus, hops });
    // Other schemas' tables must not be what gets a whole-schema diagram refused.
    const leftOut = subgraph.focus === undefined && subgraph.tables.length > erdLimits.maxLayoutTables;
    if (leftOut) {
      subgraph = selectSubgraph(model, { schema: asked, hops, outside: false });
    }
    const schema = subgraph.schema;
    const inSchema = model.tables.filter((table) => schemaOf(table) === schema);
    base.schema = schema;
    base.tables = inSchema
      .filter((table) => table.type !== 'missing')
      .map((table) => ({
        name: table.name,
        type: table.type === 'view' ? 'view' : 'table',
        ...(table.schema !== undefined && table.schema !== MAIN_SCHEMA && { schema: table.schema }),
        // What the picker shows when the id is not the plain name (schema-qualified or quoted).
        ...(table.name !== table.table && { table: table.table }),
      }));
    const inSchemaNames = new Set(inSchema.map((table) => table.name));
    const noForeignKeys = !model.edges.some((edge) => !edge.origin && inSchemaNames.has(edge.from));
    if (subgraph.tables.length > erdLimits.maxLayoutTables) {
      return { ...base, tooLarge: { tables: subgraph.tables.length, max: erdLimits.maxLayoutTables } };
    }
    const byName = new Map(subgraph.tables.map((table) => [table.name, table] as const));
    const relationships: ErdRelationship[] = subgraph.edges.map((edge) => ({
      text: edgeText(edge, byName.get(edge.from)!, byName.get(edge.to)!, schema),
      from: edge.from,
      to: edge.to,
    }));
    return {
      ...base,
      ...(subgraph.focus !== undefined && { focus: subgraph.focus }),
      layout: layoutErd(subgraph),
      mermaid: erdToMermaid(subgraph),
      relationships,
      ...(noForeignKeys && { noForeignKeys: true }),
      ...(leftOut && { outsideNote: ERD_OUTSIDE_NOTE }),
      ...(subgraph.edges.some((edge) => edge.origin) && { undeclaredNote: ERD_UNDECLARED_NOTE }),
    };
  } catch (err) {
    return { ...base, error: errorMessage(err) };
  }
}
