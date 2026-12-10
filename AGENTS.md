# AGENTS.md

Tablas: a read-only VS Code custom-editor extension (CSV/TSV, Parquet, SQLite, DuckDB, XLSX) published to the Marketplace as `gerardovitale.tablas`.

`CLAUDE.md` is the detailed architecture reference (~85 KB). OpenCode no longer loads it automatically now that this file exists, so **read the matching `CLAUDE.md` section before changing an area**: fidelity rules, `.db` format detection, SQLite, XLSX, DuckDB (SQL box, live refresh, dbt, engine version), Parquet/CSV through DuckDB, column statistics, column filtering, column sort, `.vscodeignore`, test setup. Its status lines ("0.1.0 published") are out of date. `package.json` and `CHANGELOG.md` give the current version.

## Commands

```bash
npm run compile        # esbuild: dist/extension.js (host) + media/webview.js (webview); both gitignored
npm run lint           # eslint (bans innerHTML/outerHTML assignment)
npm run check-types    # tsc --noEmit
npm run test:unit      # c8 + mocha via ts-node on test/unit/**, no Electron; fails below 80% line coverage
npm test               # compile + tsc (emits out/) + vscode-test: unit AND integration in Electron
npx mocha --require ts-node/register test/unit/csvParser.test.ts   # one file, no coverage gate
```

- CI order (`.github/workflows/package.yml`): `lint` -> `check-types` -> `test:unit`. Husky pre-commit runs those three, and pre-push runs the full `npm test`. Never use `--no-verify`.
- `npm test` downloads VS Code into `.vscode-test/` and needs a display on Linux (`xvfb-run -a npm test` when headless).
- `tsc` never deletes stale `out/` files. After you delete or rename a source or test file, `rm -rf out` before `npm test`, or the old compiled test still runs.
- Anything touching a `*EditorProvider.ts`, `extension.ts`, `databaseEditors.ts` or the webview handshake needs `npm test`. `test:unit` cannot reach them.
- `node scripts/smoke-package.js` (after `npm run compile:production`, needs `vsce` on PATH) checks the packaged file list and opens a DuckDB and a SQLite fixture from that layout.

## Architecture rules that are easy to break

- **The host parses and the webview only renders.** Keep format-specific logic out of `src/webview/main.js`. A new single-table format produces `ParsedTable` (`src/tableData.ts`), and a new multi-table one produces `MultiTableParseOutcome`.
- `src/webview/main.js` is one plain-JS IIFE with **no imports**: `test/unit/webview/render.test.ts` loads its source text through `vm` in jsdom. The only globals are `window`, `document` and `acquireVsCodeApi`, so use `window.setTimeout`.
- Webview DOM writes use only `textContent`/`setAttribute`, because file content is untrusted. The CSP has no `'unsafe-inline'`: set styles through CSSOM (`el.style.x = ..`), never a `style=""` attribute, and build SVG with `createElementNS`.
- **Showing values exactly:** a cell is `string | null` (NULL is never `''`). Value text comes from the engine (DuckDB `::VARCHAR`, SQLite `CAST(.. AS TEXT)`, XLSX stored value, CSV as written). Never re-format numbers or dates in JS. `test/unit/fidelity.test.ts` pins this.
- **Mirrored code, so change both sides:** `filterPredicateSql` (`duckdbParser.ts`) and `compileCellPredicate` (`filter.ts`), guarded by `filterParity.test.ts` across all 5 formats. The sort order of `sortedOrder` (`sort.ts`, CSV/XLSX) and the `ORDER BY` of `sortOrderSql` (`duckdbParser.ts`) and `textSelect` (`sqliteParser.ts`), guarded by `SORT_CASES` in the same test (in DuckDB's `ORDER BY`, qualify columns as `s.cK`: a bare `cK` binds to the `::VARCHAR` select list and sorts as text). `binLabel` (`main.js`) and `planHistogram` (`columnStats.ts`). The webview's find (`runFind` in `main.js`) uses a filter box's "contains" rule (`toLowerCase().includes`, but untrimmed): keep it in step with `compileCellPredicate` unless you change both on purpose (BACKLOG T-9 will mirror it per engine). `MAX_QUERY_LENGTH` (`main.js`) and `queryLimits.maxSqlLength`.
- **DuckDB:** all work on a handle goes through `runExclusive(handle, ..)`, because `interrupt()` is connection-wide. Never nest it on the same handle. A streamed result must be `closeSync()`ed, or every later query on the connection fails. Files open `READ_ONLY` from a temp copy that keeps the source file's name, because DuckDB derives the catalog from it. Tests that write a DuckDB file use `DuckDBInstance.create` directly.
- A DuckDB file named `.db` opens under the **`tablas.sqliteViewer`** viewType (`databaseEditors.ts` sniffs the header). Don't use `activeCustomEditorId` to mean "a DuckDB panel". Use the `tablas.duckdbResources` context key.
- Limits (row and byte caps, timeouts) are code constants, not settings, because workspace settings can come from an untrusted repo. `tablas.maxRows` is in `capabilities.untrustedWorkspaces.restrictedConfigurations`.
- `engines.vscode` `^1.90.0` matches esbuild's `node20` target. Don't lower one without the other (`test/unit/packageManifest.test.ts` guards this).
- Cell editing would need a real `CustomDocument` with an edit, undo and save model. If asked to implement editing, raise this first rather than adding writes to the read-only providers.

## Testing quirks

- A file that imports `vscode` can never be under `test/unit/`, because the ts-node run has no `vscode` module. Provider logic is tested in `test/integration/` by calling public methods directly (`handleSelectTable`, `handleGetStats`, `handleFilter`, `handleReload`, `loadInitial`), since a webview-to-host message cannot be simulated.
- Put new logic in vscode-free modules so it gets unit coverage. A new `src` file that imports `vscode` must be added to the `exclude` list in `.c8rc.json` (`all: true` plus the 80% gate).
- Mocha uses BDD (`describe`/`it`). Build fixture paths from `process.cwd()`, not `__dirname`, so they work under both ts-node and `out/`. Integration tests run with `test/fixtures` as the workspace.
- Binary fixtures are generated, never hand-edited: `scripts/generate-{duckdb,xlsx}-fixtures.js` (Node) and `scripts/generate-{parquet,sqlite}-fixtures.py` (pyarrow / stdlib). `generate-duckdb-legacy-fixtures.py` needs `pip install "duckdb<2"`. A generator rewrites **every** fixture of its format with new bytes, so pass a target (`node scripts/generate-duckdb-fixtures.js schemas`) or `git checkout` the unrelated ones. Never regenerate the storage-v64 DuckDB fixtures; they cover backward compatibility.
- jsdom has no layout. Check visual or CSS changes in a real browser scratch page (see "Webview/CSP" in `CLAUDE.md`).

## Packaging and dependencies

- `.vscodeignore` uses vsce's flat rule: a file ships if it matches **any** `!` line. List exact files to re-include, never a broad `!pkg/**`. A new root-level file ships in the `.vsix` unless it is listed there, and the smoke test allows at most 25 files.
- Only `sql.js` (its `.wasm`) and `@duckdb/node-bindings-*` (native) are esbuild `external`. Everything else is bundled.
- `@duckdb/node-api` is pinned **exactly** (`2.0.1-r.1`; `-r.N` is its revision suffix, not a pre-release), and that pin sets the newest DuckDB file Tablas can read. To upgrade: `npm view @duckdb/node-api dist-tags`, bump the pin, run the full `npm test`.
- Use `exceljs`, not SheetJS `xlsx` (npm's `xlsx` has unfixed CVEs).

## Workflow conventions

- When a `BACKLOG.md` item ships, delete it there (IDs are stable, so don't renumber) and add a line under `## [Unreleased]` in `CHANGELOG.md`. Update `CLAUDE.md` in the same change when documented behaviour changes.
- Commits have no Co-Authored-By or AI attribution.
- **Releases:** follow `.claude/skills/release/SKILL.md`, which drives `scripts/release.sh prepare|commit|tag X.Y.Z` (details in `PUBLISHING.md`). Pushing a `vX.Y.Z` tag publishes to the Marketplace, and a published version cannot be replaced. Never push a tag without the user's explicit yes, and never move or delete one that published. Don't edit `.github/workflows/publish.yml`: the Marketplace Trusted Publishing policy names that exact file, with no `environment:`.
