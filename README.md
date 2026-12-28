# Tablas — CSV, Parquet, SQLite, DuckDB & Excel Viewer for VS Code

Open data files in a pretty, theme-aware table view — right inside VS Code, no leaving the editor.

## Vision

VS Code has no first-class way to *look at* structured data files. JetBrains editors (DataGrip, IntelliJ's built-in CSV/table viewer) get this right: open a data file, see a real table, search it, tweak a cell, done. Tablas aims to bring that experience to VS Code.

**Where we are:** read-only viewing for CSV, Parquet, SQLite (`.db`/`.sqlite`/`.sqlite3`), DuckDB (`.duckdb`/`.ddb`, or a DuckDB file named `.db`: databases are told apart by their contents), and Excel (`.xlsx`) files — parse → render as `<table>`, theme-aware, XSS-safe. SQLite/DuckDB databases and Excel workbooks all get a dropdown to switch between their tables/views or sheets. Every column header shows a profile — type, null share, and a mini histogram (or distinct count for text) — with a detail card on click (nulls, distinct, min/max/mean, full histogram). Everything is computed over the whole table, not just the rows shown. Every column also has a filter box under its header — type text to match, or use `=x`, `!x`, `>10`, `<=2024-01-01`, `=` (empty) — and filters run over the whole table too, in every format. Alt+click a cell to filter by its value. The arrow beside a column name (shown when you point at the header) sorts the whole table by that column, ascending, then descending, then back to the file's own order; it works together with the filters. Cmd/Ctrl+F opens a find bar that highlights the cells (and column names) containing your text and steps through them with Enter / Shift+Enter or F3; it searches the rows on screen, so it follows the filters and the sort. SQLite and DuckDB files also have a **Diagram** button that draws the file's entity-relationship diagram from its declared foreign keys, plus, for a dbt-built DuckDB file, the `relationships` tests and `foreign_key` constraints of the dbt manifest as dotted lines (pan, zoom, focus on one table and its neighbours, copy as Mermaid).

**For dbt + DuckDB (dbt-duckdb) developers:** the build-and-look loop works inside VS Code. A DuckDB file refreshes by itself when `dbt build` finishes (your table, filters, sort and scroll stay), tables in every schema (`staging`, `marts`, …) are in the picker with approximate row counts, the **SQL** panel above the table runs read-only queries against the file (it suggests table, column and function names as you type, or on Ctrl+Space, including the names your own `WITH` queries and subqueries define; the result gets the same type badges, profiles, filters and sorting as a table); Parquet and CSV files get the same panel (the file is a view named after it), and so do SQLite files (SQLite's own SQL, on a copy of the file, in a separate thread so a query that never ends can be cancelled), and on a model's `.sql` file **Tablas: Preview dbt Model** (editor title bar, right-click menu, or the command palette) opens the DuckDB file on the table that model built. When the project has a `target/manifest.json`, column descriptions from your dbt docs show in the header tooltips and the column details card.

**Where we're going**, roughly in order:
1. **Basic in-place editing** — edit a cell and persist it back to the source file. This is the point where the editor stops being `CustomReadonlyEditorProvider` and needs real document/edit-model semantics (undo/redo, dirty state, save).

## Settings and commands

| | |
|---|---|
| `tablas.maxRows` | Rows loaded per file, and the most a filter, sort, SQL query or table switch shows (default 5000). |
| `tablas.autoRefresh` | Re-read a DuckDB or SQLite file automatically when it changes on disk (default on). A SQLite file over 256 MB only says it changed; use `↻`. |
| `Tablas: Refresh` | Re-read the open DuckDB or SQLite file now (also the `↻` toolbar button). |
| `Tablas: Preview dbt Model` | On a dbt model's `.sql` file: open the DuckDB file on the table it built. |

## Current status

CSV, Parquet, SQLite, DuckDB, and Excel (`.xlsx`), read-only. Requires VS Code 1.90 or newer. Install it from the Visual Studio Marketplace (search for **Tablas**, publisher `gerardovitale`); it works in untrusted workspaces too, except that a workspace cannot change `tablas.maxRows`. To build from source, `npm run install:local` packages the extension and installs it into your VS Code. See `CLAUDE.md` for architecture and how the pieces fit together if you're changing code here.

## Development

```bash
npm run compile      # build both bundles (extension + webview)
npm run lint         # eslint (includes a project rule banning innerHTML assignment)
npm run check-types  # tsc --noEmit
npm run test:unit    # fast unit tests + c8 coverage report, no Electron
npm test             # full suite: compile + typecheck + vscode-test (unit + integration)
                     # VS Code windows stay hidden; TABLAS_SHOW_TESTS=1 npm test shows them
```

`npm run install:local` builds, tests, packages, and installs the extension into your local VS Code. Releases are built per platform and published from GitHub Actions; see `PUBLISHING.md` (or `scripts/install-local.sh --publish-help`) for the steps.

### Test gates

`npm install` installs [husky](https://typicode.github.io/husky/) git hooks:
- **pre-commit**: `lint` + `check-types` + `test:unit` — fast, no Electron.
- **pre-push**: full `npm test`, including the Electron-backed integration suite.

On GitHub, `.github/workflows/package.yml` runs lint, type checks and the unit tests on every push, and builds and smoke-tests one `.vsix` per platform.

Coverage (`npm run test:unit`, via `c8`, config in `.c8rc.json`) only instruments the unit suite. `src/csvEditorProvider.ts` and `src/extension.ts` are explicitly excluded from it: both `import 'vscode'`, a module that only exists inside a real Extension Development Host, so they can only ever be exercised by the integration suite (which `c8` can't instrument — it runs in a separate Electron process). Everything else under `src/` uses `all: true`, so a new unit-testable file with no tests shows up as 0% rather than being silently absent from the report.
