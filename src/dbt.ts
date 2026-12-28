import * as fs from 'fs';
import * as path from 'path';
import { readFileHeadAt, sniffFormat } from './formatSniff';
import { errorMessage, MAIN_SCHEMA, type TableRef } from './tableData';

/**
 * Light dbt awareness, no `vscode` import (unit-tested from `test/unit/`): find a
 * dbt project and its `manifest.json`, index what dbt built (models, seeds,
 * snapshots, sources) by file and by relation, and match a dbt relation to a table
 * in a DuckDB file. Everything degrades to "nothing found" -- a missing or odd
 * manifest must never break opening a table.
 */

export const DBT_PROJECT_FILE = 'dbt_project.yml';
const DEFAULT_TARGET_PATH = 'target';

/** Longest description kept, so one verbose doc block cannot bloat every payload. */
const MAX_DESCRIPTION_LENGTH = 2000;
/**
 * A manifest larger than this is not parsed: `JSON.parse` runs synchronously on the extension
 * host shared with every other extension. Measured at about 1.5 ms per MB to parse plus 0.4 ms per
 * MB to index (so ~0.1 s at the limit) and several times the file size in heap while parsing; a
 * 300 MB manifest would hold the host for seconds and take around a gigabyte.
 */
export const MANIFEST_MAX_BYTES = 50 * 1024 * 1024;

/** Resource types that end up as a table or view the viewer can show. */
const RELATION_TYPES: ReadonlySet<string> = new Set(['model', 'seed', 'snapshot', 'source']);

export interface DbtProjectInfo {
  root: string;
  /** `name:` of dbt_project.yml; models of other packages carry another `package_name`. */
  name?: string;
  /** `target-path:` (default `target`), relative to the root. */
  targetPath: string;
}

/**
 * Reads `name:` and `target-path:` from dbt_project.yml with two line patterns, not
 * a YAML parser (only top-level scalars matter; a templated value falls back to
 * the default).
 */
export function parseProjectYaml(text: string): { name?: string; targetPath: string } {
  const scalar = (key: string): string | undefined => {
    const match = new RegExp(`^${key}:[ \\t]*(?:"([^"\\n]*)"|'([^'\\n]*)'|([^#\\n]*))`, 'm').exec(text);
    const value = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
    return value === '' || value.includes('{{') ? undefined : value;
  };
  return { name: scalar('name'), targetPath: scalar('target-path') ?? DEFAULT_TARGET_PATH };
}

/** Walks up from `startDir` to the first folder holding a dbt_project.yml. */
export function findProjectRoot(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, DBT_PROJECT_FILE))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** `<target-path>/manifest.json`; an absolute `target-path:` stands on its own instead of going under the root. */
export function manifestPath(project: DbtProjectInfo): string {
  return path.resolve(project.root, project.targetPath, 'manifest.json');
}

export async function readProject(root: string): Promise<DbtProjectInfo> {
  let text = '';
  try {
    text = await fs.promises.readFile(path.join(root, DBT_PROJECT_FILE), 'utf8');
  } catch {
    // unreadable: the defaults still point at <root>/target
  }
  return { root, ...parseProjectYaml(text) };
}

/**
 * `findProjectRoot` and `readProject` run on every first load, table switch and reload
 * of a DuckDB file (up to three times per reload), each with synchronous `existsSync`
 * calls up the folder tree. Their answers change only when a `dbt_project.yml` appears,
 * disappears or is edited, so they are remembered: the root per folder for a short
 * time (a project created outside the workspace has no watcher to tell us), the parsed
 * project until the file's mtime or size changes.
 */
const ROOT_CACHE_TTL_MS = 30_000;
const rootCache = new Map<string, { root: string | undefined; at: number }>();
const projectCache = new Map<string, { mtimeMs: number; size: number; info: DbtProjectInfo }>();

/** Forgets what the project lookups remember (a `dbt_project.yml` was created or deleted). */
export function clearDbtProjectCache(): void {
  rootCache.clear();
  projectCache.clear();
}

function findProjectRootCached(startDir: string): string | undefined {
  const key = path.resolve(startDir);
  const hit = rootCache.get(key);
  if (hit && Date.now() - hit.at < ROOT_CACHE_TTL_MS) {
    return hit.root;
  }
  const root = findProjectRoot(key);
  rootCache.set(key, { root, at: Date.now() });
  return root;
}

async function readProjectCached(root: string): Promise<DbtProjectInfo> {
  let stat: fs.Stats | undefined;
  try {
    stat = await fs.promises.stat(path.join(root, DBT_PROJECT_FILE));
  } catch {
    // gone or unreadable: readProject falls back to the defaults
  }
  const hit = projectCache.get(root);
  if (stat && hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.info;
  }
  const info = await readProject(root);
  if (stat) {
    projectCache.set(root, { mtimeMs: stat.mtimeMs, size: stat.size, info });
  } else {
    projectCache.delete(root);
  }
  return info;
}

/** One relation dbt knows about. */
export interface DbtRelation {
  resourceType: string;
  /** dbt's node name (the model's file name without extension). */
  name: string;
  packageName?: string;
  /** Catalog dbt wrote to; for dbt-duckdb that is the database file's name without extension. */
  database?: string;
  schema: string;
  /** The table or view name in the database: `alias`, else `name` (a source's `identifier`). */
  relation: string;
  materialized?: string;
  /** Path relative to its package root, with forward slashes. */
  originalFilePath: string;
  /** Column name -> non-empty description. */
  columns: Record<string, string>;
}

/** Where a relationship dbt states, and the database does not declare, comes from. */
export type DbtRelationshipOrigin = 'dbt-constraint' | 'dbt-test';

/** `from`'s columns reference `to`'s, in order: a `relationships` test or a `foreign_key` constraint. */
export interface DbtRelationship {
  from: DbtRelation;
  fromColumns: string[];
  to: DbtRelation;
  toColumns: string[];
  origin: DbtRelationshipOrigin;
}

export interface DbtManifestIndex {
  /** The foreign keys dbt states. */
  relationships: DbtRelationship[];
  /** Every node by `original_file_path` (tests and analyses too, to say what a file is). */
  byFile: Map<string, DbtRelation[]>;
  /** Models, seeds, snapshots and sources by `relationKey`. */
  byRelation: Map<string, DbtRelation[]>;
}

/** Case-insensitive key: DuckDB identifiers are, and dbt keeps the case the author wrote. */
export function relationKey(schema: string, relation: string): string {
  return `${schema.toLowerCase()}.${relation.toLowerCase()}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function columnDescriptions(columns: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, column] of Object.entries(asRecord(columns) ?? {})) {
    const description = asString(asRecord(column)?.description)?.trim();
    if (description) {
      result[key] = description.length > MAX_DESCRIPTION_LENGTH ? `${description.slice(0, MAX_DESCRIPTION_LENGTH)}…` : description;
    }
  }
  return result;
}

function toRelation(raw: unknown): DbtRelation | undefined {
  const node = asRecord(raw);
  if (!node) {
    return undefined;
  }
  const resourceType = asString(node.resource_type);
  const schema = asString(node.schema);
  const name = asString(node.name);
  const originalFilePath = asString(node.original_file_path);
  if (!resourceType || !name || !originalFilePath) {
    return undefined;
  }
  const isSource = resourceType === 'source';
  const relation = (isSource ? asString(node.identifier) : asString(node.alias)) ?? name;
  return {
    resourceType,
    name,
    packageName: asString(node.package_name),
    database: asString(node.database),
    // A test or analysis has no schema of its own; only relations need one.
    schema: schema ?? '',
    relation,
    materialized: asString(asRecord(node.config)?.materialized),
    originalFilePath: originalFilePath.replace(/\\/g, '/'),
    columns: columnDescriptions(node.columns),
  };
}

/** A node with the facts only `ref()`/`source()` resolution needs. */
interface ManifestNode {
  relation: DbtRelation;
  raw: Record<string, unknown>;
}

/** `"a ""b"""` -> `a "b"`; anything else as it is. dbt keeps the quotes a YAML column name was written with. */
function unquoteIdentifier(name: string): string {
  const trimmed = name.trim();
  return trimmed.length > 1 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1).replace(/""/g, '"') : trimmed;
}

/** A non-empty list of column names, else `undefined`. */
function columnList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const columns = value.map((item) => asString(item));
  return columns.every((c): c is string => c !== undefined) ? columns.map(unquoteIdentifier) : undefined;
}

interface RefTarget {
  kind: 'ref' | 'source';
  /** The package of a two-argument `ref`, or the source name of a `source`. */
  scope?: string;
  name: string;
  version?: string;
}

/** Reads `ref('a')`, `ref('pkg', 'a')`, `ref('a', v=2)` or `source('s', 't')`. */
function parseRefExpression(text: string): RefTarget | undefined {
  const call = /^\s*(ref|source)\s*\(([^()]*)\)\s*$/.exec(text);
  if (!call) {
    return undefined;
  }
  const kind = call[1] as 'ref' | 'source';
  const names: string[] = [];
  let version: string | undefined;
  for (const argument of call[2].split(',')) {
    const keyword = /^\s*(?:v|version)\s*=\s*['"]?([\w.]+)['"]?\s*$/.exec(argument);
    const literal = /^\s*(?:'([^']*)'|"([^"]*)")\s*$/.exec(argument);
    if (keyword) {
      version = keyword[1];
    } else if (literal) {
      names.push(literal[1] ?? literal[2]);
    } else {
      return undefined;
    }
  }
  if (kind === 'source') {
    return names.length === 2 ? { kind, scope: names[0], name: names[1] } : undefined;
  }
  if (names.length === 1) {
    return { kind, name: names[0], version };
  }
  return names.length === 2 ? { kind, scope: names[0], name: names[1], version } : undefined;
}

function matchesRef(node: ManifestNode, target: RefTarget): boolean {
  const { relation, raw } = node;
  if (relation.name !== target.name) {
    return false;
  }
  if (target.kind === 'source') {
    return relation.resourceType === 'source' && asString(raw.source_name) === target.scope;
  }
  return (
    relation.resourceType !== 'source' &&
    (target.scope === undefined || relation.packageName === target.scope) &&
    (target.version === undefined || String(raw.version) === target.version)
  );
}

/** The one node `candidates` means, preferring `packageName` and then the latest version; `undefined` when ambiguous. */
function onlyNode(candidates: ManifestNode[], packageName: string | undefined): ManifestNode | undefined {
  let left = candidates;
  for (const prefer of [
    (n: ManifestNode) => n.relation.packageName === packageName,
    (n: ManifestNode) => n.raw.version !== undefined && String(n.raw.version) === String(n.raw.latest_version),
  ]) {
    const narrowed = left.filter(prefer);
    left = narrowed.length > 0 ? narrowed : left;
  }
  return left.length === 1 ? left[0] : undefined;
}

/** `"db"."schema"."table"` (or `schema.table`), as dbt writes a relation name once it has compiled it. */
function parseRelationName(text: string): string[] | undefined {
  const part = /\s*("(?:[^"]|"")*"|[^".\s()]+)\s*(\.|$)/y;
  const parts: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = part.exec(text))) {
    parts.push(unquoteIdentifier(match[1]));
    if (match[2] === '') {
      return parts.length === 2 || parts.length === 3 ? parts : undefined;
    }
  }
  return undefined;
}

/** The parent of a `foreign_key` constraint of `child`: its `to` is a `ref`/`source`, or a compiled relation name. */
function constraintParent(
  to: string,
  child: DbtRelation,
  byName: ReadonlyMap<string, ManifestNode[]>,
  index: DbtManifestIndex
): DbtRelation | undefined {
  const ref = parseRefExpression(to);
  if (ref) {
    return onlyNode((byName.get(ref.name) ?? []).filter((n) => matchesRef(n, ref)), child.packageName)?.relation;
  }
  const parts = parseRelationName(to);
  if (!parts) {
    return undefined;
  }
  const [schema, relation] = parts.slice(-2);
  const database = parts.length === 3 ? parts[0] : undefined;
  return relationForFile(index.byRelation.get(relationKey(schema, relation)), database, child.packageName);
}

function constraintRelationships(
  child: ManifestNode,
  byName: ReadonlyMap<string, ManifestNode[]>,
  index: DbtManifestIndex
): DbtRelationship[] {
  const found: DbtRelationship[] = [];
  const add = (raw: unknown, column?: string) => {
    const constraint = asRecord(raw);
    const to = asString(constraint?.to);
    if (constraint?.type !== 'foreign_key' || !to) {
      return;
    }
    const fromColumns = column === undefined ? columnList(constraint.columns) : [unquoteIdentifier(column)];
    const toColumns = columnList(constraint.to_columns);
    const parent = constraintParent(to, child.relation, byName, index);
    if (parent && fromColumns && toColumns && fromColumns.length === toColumns.length) {
      found.push({ from: child.relation, fromColumns, to: parent, toColumns, origin: 'dbt-constraint' });
    }
  };
  if (Array.isArray(child.raw.constraints)) {
    child.raw.constraints.forEach((constraint) => add(constraint));
  }
  for (const [key, column] of Object.entries(asRecord(child.raw.columns) ?? {})) {
    const constraints = asRecord(column)?.constraints;
    if (Array.isArray(constraints)) {
      constraints.forEach((constraint) => add(constraint, asString(asRecord(column)?.name) ?? key));
    }
  }
  return found;
}

/**
 * The relationship a generic `relationships` test states. The parent is the test's own dependency
 * that `to` names; the child is `attached_node`, else the other dependency (a test of a source has
 * no attached node).
 */
function testRelationship(test: Record<string, unknown>, byId: ReadonlyMap<string, ManifestNode>): DbtRelationship | undefined {
  const metadata = asRecord(test.test_metadata);
  const namespace = asString(metadata?.namespace);
  if (metadata?.name !== 'relationships' || (namespace !== undefined && namespace !== 'dbt')) {
    return undefined;
  }
  const kwargs = asRecord(metadata.kwargs);
  const column = asString(kwargs?.column_name) ?? asString(test.column_name);
  const field = asString(kwargs?.field);
  const target = parseRefExpression(asString(kwargs?.to) ?? '');
  const dependencies = asRecord(test.depends_on)?.nodes;
  if (!column || !field || !target || !Array.isArray(dependencies)) {
    return undefined;
  }
  const depends = [...new Set(dependencies)].flatMap((id) => byId.get(String(id)) ?? []);
  const attached = byId.get(asString(test.attached_node) ?? '');
  let parents = depends.filter((node) => matchesRef(node, target));
  if (parents.length > 1) {
    parents = parents.filter((node) => node !== attached);
  }
  if (parents.length !== 1) {
    return undefined;
  }
  const others = depends.filter((node) => node !== parents[0]);
  // A table that references itself depends on one node only.
  const child = attached ?? (others.length > 1 ? undefined : (others[0] ?? parents[0]));
  return (
    child && {
      from: child.relation,
      fromColumns: [unquoteIdentifier(column)],
      to: parents[0].relation,
      toColumns: [unquoteIdentifier(field)],
      origin: 'dbt-test',
    }
  );
}

/** Indexes a parsed manifest.json. Tolerates anything: unknown shapes just yield an empty index. */
export function indexManifest(manifest: unknown): DbtManifestIndex {
  const index: DbtManifestIndex = { byFile: new Map(), byRelation: new Map(), relationships: [] };
  const root = asRecord(manifest);
  const byId = new Map<string, ManifestNode>();
  const tests: Record<string, unknown>[] = [];
  for (const section of [asRecord(root?.nodes), asRecord(root?.sources)]) {
    for (const [id, raw] of Object.entries(section ?? {})) {
      const relation = toRelation(raw);
      if (!relation) {
        continue;
      }
      push(index.byFile, relation.originalFilePath, relation);
      if (RELATION_TYPES.has(relation.resourceType) && relation.schema !== '') {
        push(index.byRelation, relationKey(relation.schema, relation.relation), relation);
      }
      if (RELATION_TYPES.has(relation.resourceType)) {
        byId.set(id, { relation, raw: asRecord(raw)! });
      } else if (relation.resourceType === 'test') {
        tests.push(asRecord(raw)!);
      }
    }
  }
  // Second pass: a relationship points at nodes that may come later in the file.
  const byName = new Map<string, ManifestNode[]>();
  for (const node of byId.values()) {
    push(byName, node.relation.name, node);
  }
  for (const node of byId.values()) {
    index.relationships.push(...constraintRelationships(node, byName, index));
  }
  for (const test of tests) {
    const relationship = testRelationship(test, byId);
    if (relationship) {
      index.relationships.push(relationship);
    }
  }
  return index;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
}

/**
 * What dbt built from `originalFilePath` (relative to the project root, forward
 * slashes). `original_file_path` is relative to each *package*, so an installed
 * package can have a node at the same path as a file of the project: with a known
 * `projectName` only the project's own node counts (a file the manifest does not
 * list yet must read as "not a model", not as the package's). Without a name, the
 * first match.
 */
export function findNodeForFile(
  index: DbtManifestIndex,
  originalFilePath: string,
  projectName?: string
): DbtRelation | undefined {
  const candidates = index.byFile.get(originalFilePath);
  return projectName === undefined ? candidates?.[0] : candidates?.find((c) => c.packageName === projectName);
}

/**
 * The catalog name DuckDB (and so dbt-duckdb) gives the database file at `dbFilePath`: the first
 * dot-separated part of its name, leading dots aside (`jaffle.dev.duckdb` is `jaffle`).
 */
export function duckdbCatalogName(dbFilePath: string): string {
  return path.basename(dbFilePath).replace(/^\.+/, '').split('.')[0];
}

/**
 * Whether dbt built `relation` into the DuckDB file whose catalog is `catalog` (see
 * `duckdbCatalogName`). A node without a database matches any file.
 */
export function builtInto(relation: DbtRelation, catalog: string): boolean {
  return relation.database === undefined || relation.database.toLowerCase() === catalog.toLowerCase();
}

/**
 * Which of the nodes sharing a relation name describes the table in the DuckDB
 * file whose catalog is `catalog`. A node whose `database` is another name was
 * built somewhere else: it is not this table. A node without a database matches
 * any file, and no `catalog` matches any node. The project's own package wins
 * over an installed one.
 */
function relationForFile(
  candidates: readonly DbtRelation[] | undefined,
  catalog: string | undefined,
  projectName?: string
): DbtRelation | undefined {
  const here = (candidates ?? []).filter((c) => catalog === undefined || builtInto(c, catalog));
  return here.find((c) => projectName !== undefined && c.packageName === projectName) ?? here[0];
}

export type ManifestResult =
  | { index: DbtManifestIndex }
  | { error: 'missing' | 'too-large' | 'invalid'; message: string };

const manifestCache = new Map<string, { mtimeMs: number; size: number; index: DbtManifestIndex }>();
/** A read in progress, so callers that ask for the same file version share one parse. */
const manifestReads = new Map<string, { version: string; promise: Promise<ManifestResult> }>();

async function readManifest(file: string, stat: fs.Stats): Promise<ManifestResult> {
  try {
    const index = indexManifest(JSON.parse(await fs.promises.readFile(file, 'utf8')));
    manifestCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, index });
    return { index };
  } catch (err) {
    manifestCache.delete(file);
    return { error: 'invalid', message: `The manifest at ${file} could not be read: ${errorMessage(err)}` };
  }
}

/**
 * Reads and indexes a manifest, remembering it until the file changes (size or mtime). Callers
 * that arrive while a read of the same version is running (a first load, a table switch and a
 * reload of several panels all want it) wait for that one read instead of parsing it again.
 */
export async function loadDbtManifest(file: string): Promise<ManifestResult> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return { error: 'missing', message: `No manifest at ${file}.` };
  }
  if (stat.size > MANIFEST_MAX_BYTES) {
    return { error: 'too-large', message: `The manifest at ${file} is too large to read.` };
  }
  const cached = manifestCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { index: cached.index };
  }
  const version = `${stat.mtimeMs}:${stat.size}`;
  const running = manifestReads.get(file);
  if (running && running.version === version) {
    return running.promise;
  }
  const promise = readManifest(file, stat);
  manifestReads.set(file, { version, promise });
  try {
    return await promise;
  } finally {
    // Only the entry this call made: a newer version may have replaced it meanwhile.
    if (manifestReads.get(file)?.promise === promise) {
      manifestReads.delete(file);
    }
  }
}

/** A table named the way dbt names it. */
export interface TableTarget {
  schema: string;
  table: string;
}

/** The listed table matching `target`: exact first, then ignoring case. */
export function findTableRef(tables: readonly TableRef[], target: TableTarget): TableRef | undefined {
  const schemaOf = (ref: TableRef) => ref.schema ?? MAIN_SCHEMA;
  const tableOf = (ref: TableRef) => ref.table ?? ref.name;
  return (
    tables.find((ref) => schemaOf(ref) === target.schema && tableOf(ref) === target.table) ??
    tables.find(
      (ref) =>
        schemaOf(ref).toLowerCase() === target.schema.toLowerCase() &&
        tableOf(ref).toLowerCase() === target.table.toLowerCase()
    )
  );
}

/**
 * The workspace's dbt project folders: the list, or a function that waits for it. The function is
 * only called for a file with no project above it, so no other file waits for a workspace scan.
 */
export type WorkspaceRoots = readonly string[] | (() => Promise<readonly string[]>);

/** `promise`'s value, or `fallback()` if it fails or takes longer than `ms`. */
export function settledWithin<T>(promise: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback()), ms);
    const settle = (value: T) => {
      clearTimeout(timer);
      resolve(value);
    };
    promise.then(settle, () => settle(fallback()));
  });
}

/**
 * Waits for the run `latest` returns and, if another one was started meanwhile, for that one too:
 * a superseded workspace scan settles without having published anything.
 */
export async function untilLatestSettles(latest: () => Promise<void>): Promise<void> {
  let waited: Promise<void>;
  do {
    waited = latest();
    await waited;
  } while (waited !== latest());
}

/** The dbt project and manifest of a DuckDB file: the project above it, else the workspace's only one. */
async function dbtContextFor(
  dbFilePath: string,
  workspaceRoots: WorkspaceRoots
): Promise<{ project: DbtProjectInfo; index: DbtManifestIndex } | undefined> {
  let root = findProjectRootCached(path.dirname(dbFilePath));
  if (!root) {
    const roots = typeof workspaceRoots === 'function' ? await workspaceRoots() : workspaceRoots;
    root = roots.length === 1 ? roots[0] : undefined;
  }
  if (!root) {
    return undefined;
  }
  const project = await readProjectCached(root);
  const loaded = await loadDbtManifest(manifestPath(project));
  return 'error' in loaded ? undefined : { project, index: loaded.index };
}

/** Every relationship dbt states in the project of `dbFilePath`; empty when there is no project or manifest. */
export async function dbtRelationshipsFor(dbFilePath: string, workspaceRoots: WorkspaceRoots): Promise<readonly DbtRelationship[]> {
  return (await dbtContextFor(dbFilePath, workspaceRoots))?.index.relationships ?? [];
}

/**
 * Column descriptions dbt has for `ref`, for a DuckDB file. `undefined` whenever any
 * step finds nothing -- no project, no manifest, table not in it, no descriptions.
 */
export async function columnDescriptionsFor(
  dbFilePath: string,
  ref: TableRef,
  workspaceRoots: WorkspaceRoots
): Promise<Record<string, string> | undefined> {
  const context = await dbtContextFor(dbFilePath, workspaceRoots);
  if (!context) {
    return undefined;
  }
  const { project, index } = context;
  const hit = relationForFile(
    index.byRelation.get(relationKey(ref.schema ?? MAIN_SCHEMA, ref.table ?? ref.name)),
    duckdbCatalogName(dbFilePath),
    project.name
  );
  return hit && Object.keys(hit.columns).length > 0 ? hit.columns : undefined;
}

/**
 * Extensions a dbt-duckdb warehouse file may have: DuckDB's own, and the SQLite ones (a
 * profile's `path: dev.db` is common; Tablas opens those by header, see `formatSniff.ts`).
 */
export const DUCKDB_FILE_GLOB = '{duckdb,ddb,db,sqlite,sqlite3}';

/**
 * Whether a candidate warehouse file is a DuckDB database: a `.duckdb`/`.ddb` is taken by its
 * name (even empty or still being written, as before), any other extension only when its header
 * says DuckDB, so the SQLite databases of a workspace are not offered. Never throws.
 */
export async function isDuckdbWarehouseFile(fsPath: string): Promise<boolean> {
  if (/\.(duckdb|ddb)$/i.test(fsPath)) {
    return true;
  }
  try {
    return sniffFormat(await readFileHeadAt(fsPath)) === 'duckdb';
  } catch {
    return false;
  }
}
