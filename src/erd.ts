import type { DbtRelationshipOrigin } from './dbt';
import { MAIN_SCHEMA } from './tableData';

/**
 * The few parts of dagre this file uses. Its own typings are ESM-only (the package is `"type":
 * "module"`), which TypeScript's Node16 mode refuses to `import` from this CommonJS project, so the
 * package is `require`d (its `exports` map gives CommonJS the `.cjs` build; esbuild bundles it) and
 * typed here.
 */
interface DagreGraph {
  setGraph(options: Record<string, unknown>): void;
  setDefaultEdgeLabel(factory: () => Record<string, unknown>): void;
  setNode(id: string, size: { width: number; height: number }): void;
  setEdge(from: string, to: string): void;
  node(id: string): { x: number; y: number };
}
interface DagreModule {
  graphlib: { Graph: new () => DagreGraph };
  layout(graph: DagreGraph): void;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const dagre = require('@dagrejs/dagre') as DagreModule;

/**
 * The entity-relationship model of a database file and everything the diagram needs from the host:
 * choosing the part to show (one schema, optionally a table and its neighbours), laying it out, and
 * writing it as Mermaid. The webview only draws what `layoutErd` returns, so the layout runs here
 * (dagre cannot be loaded into `main.js`, which is one IIFE with no imports).
 *
 * **Units.** A layout is in *character cells*: x/width count monospace characters, y/height count
 * text lines. The webview measures one cell of its own monospace font and multiplies, so host and
 * webview agree without the host knowing any font.
 *
 * Kept free of any `vscode` import so it can be unit-tested from `test/unit/`.
 */

/** Code constants, not settings: workspace settings can come from an untrusted repo. */
export const erdLimits = {
  /** Tables (and views) in a model; the rest are left out and `ErdModel.truncated` is set. */
  maxTables: 1000,
  /** Columns in a model across all tables; the rest are left out and `truncated` is set. */
  maxColumns: 20000,
  /** Rows drawn per box; further columns are one "… N more" row. */
  maxShownColumns: 25,
  /** Above this many tables a diagram of the whole schema is refused: a focus table is required. */
  maxLayoutTables: 150,
  /** Longest table or column name drawn, in display cells; longer text is cut with `…`. */
  maxLabel: 40,
  /** Longest type text drawn. */
  maxTypeLabel: 24,
};

export type ErdTableType = 'table' | 'view' | 'missing';

export interface ErdColumn {
  name: string;
  /** The source's own type name; empty when unknown. */
  type: string;
  /** 1-based position in the primary key, when the column is part of it. */
  pk?: number;
  notNull?: boolean;
}

export interface ErdTable {
  /** `TableRef.name`, the id `select-table` takes; for a `missing` table a made-up unique id. */
  name: string;
  /** Schema, absent for SQLite (one namespace). */
  schema?: string;
  /** The name to show: the bare table name. */
  table: string;
  type: ErdTableType;
  columns: ErdColumn[];
}

/** One foreign key: the child's columns reference the parent's, in order. */
export interface ErdEdge {
  /** `ErdTable.name` of the table that holds the key. */
  from: string;
  fromColumns: string[];
  /** `ErdTable.name` of the table it points to. */
  to: string;
  toColumns: string[];
  /** Absent for a key the database declares; else where the relationship comes from. */
  origin?: DbtRelationshipOrigin;
}

/** How an undeclared relationship is named in the list, the tooltip and the Mermaid text. */
export const ERD_ORIGIN_LABELS: Record<DbtRelationshipOrigin, string> = {
  'dbt-constraint': 'dbt foreign_key constraint',
  'dbt-test': 'dbt relationships test',
};

export interface ErdModel {
  tables: ErdTable[];
  edges: ErdEdge[];
  /** Schemas that have at least one table, `main` first. */
  schemas: string[];
  /** The file had more than `erdLimits` allows: some tables or columns are not in the model. */
  truncated?: boolean;
}

export function schemaOf(table: Pick<ErdTable, 'schema'>): string {
  return table.schema ?? MAIN_SCHEMA;
}

/**
 * A table a foreign key names that the file does not have (SQLite allows it: the parent may be
 * created later or dropped). Drawn as a dashed box so the key still has somewhere to point; returns
 * its `ErdTable.name`, reusing a box already added for the same parent (matched case-insensitively,
 * as both engines compare identifiers) and widening it with the referenced columns.
 */
export function addMissingTable(tables: ErdTable[], schema: string | undefined, parent: string, columns: readonly string[]): string {
  const key = parent.toLowerCase();
  const found = tables.find((table) => table.type === 'missing' && schemaOf(table) === (schema ?? MAIN_SCHEMA) && table.table.toLowerCase() === key);
  if (found) {
    for (const column of columns) {
      if (!found.columns.some((c) => c.name === column)) {
        found.columns.push({ name: column, type: '' });
      }
    }
    return found.name;
  }
  const taken = new Set(tables.map((table) => table.name));
  let name = `?missing:${parent}`;
  while (taken.has(name)) {
    name += '_';
  }
  tables.push({ name, ...(schema !== undefined && { schema }), table: parent, type: 'missing', columns: columns.map((column) => ({ name: column, type: '' })) });
  return name;
}

/** Fills `schemas` (tables' schemas, `main` first, then A to Z) and returns the model. */
export function makeErdModel(tables: ErdTable[], edges: ErdEdge[], truncated: boolean): ErdModel {
  const schemas = [...new Set(tables.map(schemaOf))].sort((a, b) => (a === MAIN_SCHEMA ? -1 : b === MAIN_SCHEMA ? 1 : a < b ? -1 : a > b ? 1 : 0));
  return { tables, edges, schemas, ...(truncated && { truncated: true }) };
}

// ── Choosing the part to show ──────────────────────────────────────────────

export type ErdHops = 1 | 2 | 'all';

export interface ErdSelection {
  schema: string;
  /** `ErdTable.name` to centre on, in any schema (its schema is then drawn); unknown = the whole `schema`. */
  focus?: string;
  hops?: ErdHops;
  /** `false` leaves other schemas' tables out of a whole-schema selection. */
  outside?: boolean;
}

/** True when every key column of the child is NOT NULL: each child has exactly one parent (`||`, not `|o`). */
export function edgeRequired(child: ErdTable, edge: ErdEdge): boolean {
  return edge.fromColumns.every((column) => child.columns.find((c) => c.name === column)?.notNull === true);
}

export interface ErdSubgraph {
  /** The schema drawn; tables of another one are there because a relationship leads to them. */
  schema: string;
  tables: ErdTable[];
  edges: ErdEdge[];
  /** The focus actually used (undefined when none was asked for or it was not found). */
  focus?: string;
}

/** The name of `table` in a diagram of `schema`: qualified when it belongs to another schema. */
export function shownName(table: ErdTable, schema: string): string {
  return schemaOf(table) === schema ? table.table : `${schemaOf(table)}.${table.table}`;
}

/** `child(cols) → parent(cols)`, naming where an undeclared relationship comes from. */
export function edgeText(edge: ErdEdge, child: ErdTable, parent: ErdTable, schema: string): string {
  const text = `${shownName(child, schema)}(${edge.fromColumns.join(', ')}) → ${shownName(parent, schema)}(${edge.toColumns.join(', ')})`;
  return edge.origin ? `${text} (${ERD_ORIGIN_LABELS[edge.origin]})` : text;
}

/**
 * The tables of one schema, plus those of another one that a relationship joins to them; or the
 * neighbourhood of `focus` (edges followed in both directions, across schemas, `hops` steps; `'all'`
 * = the whole connected component), which draws the focus table's schema. Order is the model's.
 */
export function selectSubgraph(model: ErdModel, selection: ErdSelection): ErdSubgraph {
  const hops: ErdHops = selection.hops ?? 1;
  const focused = selection.focus === undefined ? undefined : model.tables.find((table) => table.name === selection.focus);
  if (focused === undefined) {
    const inSchema = new Set(model.tables.filter((table) => schemaOf(table) === selection.schema).map((table) => table.name));
    const edges = model.edges.filter((edge) =>
      selection.outside === false
        ? inSchema.has(edge.from) && inSchema.has(edge.to)
        : inSchema.has(edge.from) || inSchema.has(edge.to)
    );
    const shown = new Set([...inSchema, ...edges.flatMap((edge) => [edge.from, edge.to])]);
    return { schema: selection.schema, tables: model.tables.filter((table) => shown.has(table.name)), edges };
  }
  const neighbours = new Map<string, string[]>();
  for (const edge of model.edges) {
    (neighbours.get(edge.from) ?? neighbours.set(edge.from, []).get(edge.from)!).push(edge.to);
    (neighbours.get(edge.to) ?? neighbours.set(edge.to, []).get(edge.to)!).push(edge.from);
  }
  const reached = new Set<string>([focused.name]);
  let frontier = [focused.name];
  const limit = hops === 'all' ? Infinity : hops;
  for (let step = 0; step < limit && frontier.length > 0; step++) {
    const next: string[] = [];
    for (const name of frontier) {
      for (const other of neighbours.get(name) ?? []) {
        if (!reached.has(other)) {
          reached.add(other);
          next.push(other);
        }
      }
    }
    frontier = next;
  }
  return {
    schema: schemaOf(focused),
    tables: model.tables.filter((table) => reached.has(table.name)),
    edges: model.edges.filter((edge) => reached.has(edge.from) && reached.has(edge.to)),
    focus: focused.name,
  };
}

// ── Text width ─────────────────────────────────────────────────────────────

/** A code point that a monospace font draws two cells wide (CJK, fullwidth forms, emoji). */
function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** A code point that adds no width (combining marks, zero-width joiners, variation selectors). */
function isZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x20d0 && cp <= 0x20ff)
  );
}

/** `text` with every control character (line breaks, tabs, NUL ...) replaced by a space. */
function flattenControls(text: string): string {
  let out = '';
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    out += cp < 0x20 || cp === 0x7f ? ' ' : char;
  }
  return out;
}

/** Cells `text` takes in a monospace font. Control characters count as one (drawn as a placeholder). */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    width += isZeroWidth(cp) ? 0 : isWide(cp) ? 2 : 1;
  }
  return width;
}

/** `text` cut to at most `max` cells, ending in `…` when something was dropped. */
export function clipLabel(text: string, max: number): string {
  // A line break or tab in a name would break a one-line row; show it as a space.
  const flat = flattenControls(text);
  if (displayWidth(flat) <= max) {
    return flat;
  }
  let out = '';
  let width = 0;
  for (const char of flat) {
    const w = displayWidth(char);
    if (width + w > max - 1) {
      break;
    }
    out += char;
    width += w;
  }
  return `${out}…`;
}

// ── Layout ─────────────────────────────────────────────────────────────────

export interface ErdLayoutRow {
  /** Clipped column name; the full text is `title`. */
  label: string;
  /** Clipped type text. */
  typeLabel: string;
  /** Full `name  type` text for a tooltip when either was clipped. */
  title?: string;
  pk?: boolean;
  fk?: boolean;
  /** The "… N more" row: columns that are not drawn. */
  more?: boolean;
}

export interface ErdLayoutNode {
  /** `ErdTable.name`. */
  name: string;
  /** Clipped `table` name; full text is `title`. */
  label: string;
  title: string;
  type: ErdTableType;
  /** Top-left corner and size, in cells (x) and lines (y). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Cells for the key marker on the left of each row. */
  markWidth: number;
  rows: ErdLayoutRow[];
}

export interface ErdLayoutEdge {
  from: string;
  to: string;
  /** Row index (in `rows`) of the first key column on each side; the "more" row when it is not drawn. */
  fromRow: number;
  toRow: number;
  /** `from.cols -> to.cols`, for a tooltip. */
  label: string;
  /** Every column of the key is NOT NULL: the child must have a parent. */
  required: boolean;
  /** The database does not declare it (see `ErdEdge.origin`): drawn dotted. */
  undeclared?: boolean;
  selfLoop?: boolean;
}

export interface ErdLayout {
  /** Lines a box's header takes; a row's top is `y + headerLines + rowIndex`. */
  headerLines: number;
  nodes: ErdLayoutNode[];
  edges: ErdLayoutEdge[];
  width: number;
  height: number;
}

/** Lines the header takes, and the blank line between a box's header and its first row is part of it. */
const ERD_HEADER_LINES = 1.5;
const BOX_PAD = 2;
const MARK_CELLS = 3;
const TYPE_GAP = 2;
const NODE_GAP = 3;
const RANK_GAP = 10;
const PACK_GAP = 4;

/** Per table: `fk`, the child columns of declared keys; `used`, every column an edge of any origin touches. */
function columnsOfEdges(edges: readonly ErdEdge[]): { fk: Map<string, Set<string>>; used: Map<string, Set<string>> } {
  const fk = new Map<string, Set<string>>();
  const used = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, table: string, columns: readonly string[]) => {
    const set = map.get(table) ?? new Set<string>();
    map.set(table, set);
    columns.forEach((column) => set.add(column));
  };
  for (const edge of edges) {
    if (!edge.origin) {
      add(fk, edge.from, edge.fromColumns);
    }
    add(used, edge.from, edge.fromColumns);
    add(used, edge.to, edge.toColumns);
  }
  return { fk, used };
}

/** Which columns of a table are drawn (in the table's order): keys and edge columns first, then the rest. */
function shownColumns(table: ErdTable, mustShow: ReadonlySet<string>): ErdColumn[] {
  if (table.columns.length <= erdLimits.maxShownColumns) {
    return table.columns;
  }
  const chosen = new Set<ErdColumn>();
  for (const column of table.columns) {
    if (chosen.size < erdLimits.maxShownColumns && (column.pk !== undefined || mustShow.has(column.name))) {
      chosen.add(column);
    }
  }
  for (const column of table.columns) {
    if (chosen.size >= erdLimits.maxShownColumns) {
      break;
    }
    chosen.add(column);
  }
  return table.columns.filter((column) => chosen.has(column));
}

interface SizedNode {
  node: ErdLayoutNode;
  /** Column name -> row index, for edges. */
  rowOf: Map<string, number>;
  moreRow: number;
}

/** `mustShow`: the columns a relationship uses; `fkColumns`: those of a declared foreign key. */
function sizeNode(table: ErdTable, schema: string, fkColumns: ReadonlySet<string>, mustShow: ReadonlySet<string>): SizedNode {
  const shown = shownColumns(table, mustShow);
  const hidden = table.columns.length - shown.length;
  const rows: ErdLayoutRow[] = shown.map((column) => {
    const label = clipLabel(column.name, erdLimits.maxLabel);
    const typeLabel = clipLabel(column.type, erdLimits.maxTypeLabel);
    const clipped = label !== column.name || typeLabel !== column.type;
    return {
      label,
      typeLabel,
      ...(clipped && { title: column.type ? `${column.name}  ${column.type}` : column.name }),
      ...(column.pk !== undefined && { pk: true }),
      ...(fkColumns.has(column.name) && { fk: true }),
    };
  });
  const rowOf = new Map<string, number>();
  shown.forEach((column, index) => rowOf.set(column.name, index));
  let moreRow = -1;
  if (hidden > 0) {
    moreRow = rows.length;
    rows.push({ label: `… ${hidden} more`, typeLabel: '', more: true });
  }
  const name = shownName(table, schema);
  const label = clipLabel(name, erdLimits.maxLabel);
  const nameWidth = Math.max(0, ...rows.map((row) => displayWidth(row.label)));
  const typeWidth = Math.max(0, ...rows.map((row) => displayWidth(row.typeLabel)));
  const bodyWidth = MARK_CELLS + nameWidth + (typeWidth > 0 ? TYPE_GAP + typeWidth : 0);
  const w = Math.max(displayWidth(label) + BOX_PAD * 2, bodyWidth + BOX_PAD);
  return {
    node: {
      name: table.name,
      label,
      title: table.schema !== undefined && table.schema !== MAIN_SCHEMA ? `${table.schema}.${table.table}` : name,
      type: table.type,
      x: 0,
      y: 0,
      w,
      h: ERD_HEADER_LINES + Math.max(rows.length, 1) + 0.5,
      markWidth: MARK_CELLS,
      rows,
    },
    rowOf,
    moreRow,
  };
}

/** Connected components of the subgraph, as lists of table indexes (a lone table is a component). */
function components(count: number, pairs: ReadonlyArray<readonly [number, number]>): number[][] {
  const parent = Array.from({ length: count }, (_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  for (const [a, b] of pairs) {
    parent[find(a)] = find(b);
  }
  const groups = new Map<number, number[]>();
  for (let index = 0; index < count; index++) {
    const root = find(index);
    (groups.get(root) ?? groups.set(root, []).get(root)!).push(index);
  }
  return [...groups.values()];
}

/**
 * Lays the subgraph out: each connected component left to right with dagre (parents of a key to its
 * left), then components (a table with no relationship is one) packed in rows, largest first, so
 * dagre's habit of stacking every lone table in one column does not decide the shape.
 */
export function layoutErd(subgraph: ErdSubgraph): ErdLayout {
  const { fk, used } = columnsOfEdges(subgraph.edges);
  const sized = subgraph.tables.map((table) =>
    sizeNode(table, subgraph.schema, fk.get(table.name) ?? new Set(), used.get(table.name) ?? new Set())
  );
  const indexOf = new Map(subgraph.tables.map((table, index) => [table.name, index] as const));
  const tableByName = new Map(subgraph.tables.map((table) => [table.name, table] as const));

  const pairs: Array<[number, number]> = [];
  for (const edge of subgraph.edges) {
    const a = indexOf.get(edge.from);
    const b = indexOf.get(edge.to);
    if (a !== undefined && b !== undefined && a !== b) {
      pairs.push([a, b]);
    }
  }

  // Each component: positions relative to its own top-left corner.
  interface Placed {
    members: number[];
    width: number;
    height: number;
    positions: Map<number, { x: number; y: number }>;
  }
  const placed: Placed[] = components(sized.length, pairs).map((members) => {
    if (members.length === 1) {
      const only = sized[members[0]].node;
      return { members, width: only.w, height: only.h, positions: new Map([[members[0], { x: 0, y: 0 }]]) };
    }
    const graph = new dagre.graphlib.Graph();
    graph.setGraph({ rankdir: 'LR', nodesep: NODE_GAP, ranksep: RANK_GAP, marginx: 0, marginy: 0 });
    graph.setDefaultEdgeLabel(() => ({}));
    const member = new Set(members);
    for (const index of members) {
      graph.setNode(String(index), { width: sized[index].node.w, height: sized[index].node.h });
    }
    for (const [a, b] of pairs) {
      if (member.has(a) && member.has(b)) {
        // The parent (referenced) table goes first, so keys point left.
        graph.setEdge(String(b), String(a));
      }
    }
    dagre.layout(graph);
    const positions = new Map<number, { x: number; y: number }>();
    let width = 0;
    let height = 0;
    for (const index of members) {
      const at = graph.node(String(index));
      const x = at.x - sized[index].node.w / 2;
      const y = at.y - sized[index].node.h / 2;
      positions.set(index, { x, y });
      width = Math.max(width, x + sized[index].node.w);
      height = Math.max(height, y + sized[index].node.h);
    }
    return { members, width, height, positions };
  });

  // Shelf packing: biggest components first, a new row when the next would pass the target width.
  placed.sort((a, b) => b.width * b.height - a.width * a.height || a.members[0] - b.members[0]);
  const area = placed.reduce((sum, item) => sum + item.width * item.height, 0);
  const widest = Math.max(0, ...placed.map((item) => item.width));
  const target = Math.max(widest, Math.ceil(Math.sqrt(area) * 2.2));
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  let totalWidth = 0;
  for (const item of placed) {
    if (cursorX > 0 && cursorX + item.width > target) {
      cursorX = 0;
      cursorY += rowHeight + PACK_GAP;
      rowHeight = 0;
    }
    for (const index of item.members) {
      const at = item.positions.get(index)!;
      sized[index].node.x = Math.round(cursorX + at.x);
      sized[index].node.y = Math.round((cursorY + at.y) * 2) / 2;
    }
    cursorX += item.width + PACK_GAP;
    rowHeight = Math.max(rowHeight, item.height);
    totalWidth = Math.max(totalWidth, cursorX - PACK_GAP);
  }

  const edges: ErdLayoutEdge[] = [];
  for (const edge of subgraph.edges) {
    const a = indexOf.get(edge.from);
    const b = indexOf.get(edge.to);
    if (a === undefined || b === undefined) {
      continue;
    }
    const rowIn = (side: SizedNode, column: string | undefined): number => {
      const row = column === undefined ? undefined : side.rowOf.get(column);
      return row ?? (side.moreRow >= 0 ? side.moreRow : 0);
    };
    const child = tableByName.get(edge.from)!;
    const required = edgeRequired(child, edge);
    edges.push({
      from: edge.from,
      to: edge.to,
      fromRow: rowIn(sized[a], edge.fromColumns[0]),
      toRow: rowIn(sized[b], edge.toColumns[0]),
      label: edgeText(edge, child, tableByName.get(edge.to)!, subgraph.schema),
      required,
      ...(edge.origin && { undeclared: true }),
      ...(a === b && { selfLoop: true }),
    });
  }

  return {
    headerLines: ERD_HEADER_LINES,
    nodes: sized.map((item) => item.node),
    edges,
    width: Math.ceil(totalWidth),
    height: Math.ceil(cursorY + rowHeight),
  };
}

// ── Mermaid ────────────────────────────────────────────────────────────────

function mermaidWord(text: string, fallback: string): string {
  const word = text.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return word === '' ? fallback : /^[0-9]/.test(word) ? `_${word}` : word;
}

/** A `["…"]`/`"…"` string body: the one character it cannot hold is replaced. */
function mermaidString(text: string): string {
  return flattenControls(text).replace(/"/g, "'");
}

/**
 * The subgraph as a Mermaid `erDiagram` (what GitHub, GitLab and most wikis render). Names that are
 * not plain words are mapped to one and the real name goes in as an alias; a relationship is drawn
 * `PARENT ||--o{ CHILD` (`|o` when a key column may be NULL).
 */
export function erdToMermaid(subgraph: ErdSubgraph): string {
  const ids = new Map<string, string>();
  const taken = new Set<string>();
  for (const table of subgraph.tables) {
    const base = mermaidWord(shownName(table, subgraph.schema), 'table');
    let id = base;
    for (let n = 2; taken.has(id); n++) {
      id = `${base}_${n}`;
    }
    taken.add(id);
    ids.set(table.name, id);
  }
  const { fk } = columnsOfEdges(subgraph.edges);
  const lines = ['erDiagram'];
  for (const table of subgraph.tables) {
    const id = ids.get(table.name)!;
    const name = shownName(table, subgraph.schema);
    const alias = id === name ? '' : `["${mermaidString(name)}"]`;
    const columns = table.columns.slice(0, erdLimits.maxColumns);
    if (columns.length === 0) {
      lines.push(`  ${id}${alias}`);
      continue;
    }
    lines.push(`  ${id}${alias} {`);
    const used = new Set<string>();
    for (const column of columns) {
      const keys = [column.pk !== undefined ? 'PK' : '', fk.get(table.name)?.has(column.name) ? 'FK' : ''].filter(Boolean);
      const base = mermaidWord(column.name, 'column');
      let name = base;
      for (let n = 2; used.has(name); n++) {
        name = `${base}_${n}`;
      }
      used.add(name);
      const comment = name === column.name ? '' : ` "${mermaidString(column.name)}"`;
      lines.push(`    ${mermaidWord(column.type, 'unknown')} ${name}${keys.length ? ` ${keys.join(',')}` : ''}${comment}`);
    }
    lines.push('  }');
  }
  const byName = new Map(subgraph.tables.map((table) => [table.name, table] as const));
  for (const edge of subgraph.edges) {
    const child = byName.get(edge.from);
    const parent = byName.get(edge.to);
    if (!child || !parent) {
      continue;
    }
    const required = edgeRequired(child, edge);
    const left = required ? '||' : '|o';
    // A dotted (non-identifying) line for what the database does not declare.
    const line = edge.origin ? '..' : '--';
    const label = edge.fromColumns.join(', ') + (edge.origin ? ` (${ERD_ORIGIN_LABELS[edge.origin]})` : '');
    lines.push(`  ${ids.get(edge.to)} ${left}${line}o{ ${ids.get(edge.from)} : "${mermaidString(label)}"`);
  }
  return `${lines.join('\n')}\n`;
}
