import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import {
  duckdbDropCurrentResult,
  duckdbDropResult,
  duckdbResultFilter,
  duckdbResultStats,
  duckdbTableFilter,
  duckdbTableStats,
  forgetDuckdbStats,
  isRetryableReloadFailure,
  listDuckdbTables,
  openDuckdbDatabase,
  type OpenDuckdbOptions,
  readSelectedTable,
  duckdbRunQuery,
  runExclusive,
  suggestQuery,
  type DuckdbHandle,
} from './duckdbParser';
import { reportStatsFailure } from './columnStats';
import {
  filterPayload,
  planFilter,
  reportFilterFailure,
  FILTER_FAILED_REASON,
  FILTER_UNKNOWN_TABLE_REASON,
} from './filter';
import { filterDataMessage, isFilterMessage, type FilterMessage, type FilterPayload } from './filterMessage';
import { isGetStatsMessage, statsDataMessage, type StatsPayload } from './statsMessage';
import {
  QUERY_UNAVAILABLE_MESSAGE,
  queryPayload,
  type CatalogPayload,
  type GetCatalogMessage,
  type QueryPayload,
  routeQueryMessage,
  type RunQueryMessage,
} from './queryMessage';
import { catalogPayload, forgetDuckdbCatalog } from './sqlCatalog';
import { duckdbErdPayload, forgetDuckdbErd } from './duckdbErd';
import { erdDataMessage, isGetErdMessage, type ErdPayload, type GetErdMessage } from './erdMessage';
import { emptyMultiTableData, trackShown, errorMessage, type MultiTableData, type MultiTableParseOutcome } from './tableData';
import { retryWhileChanging } from './reloadScheduler';
import { databaseStamp, fileStamp, readLogFile } from './fileStamp';
import { LiveRefresh, RefreshablePanels } from './liveRefresh';
import { columnDescriptionsFor, dbtRelationshipsFor, duckdbCatalogName, findTableRef, type DbtRelationship, type TableTarget } from './dbt';
import { watchSqlTheme } from './sqlThemeHost';
import { dbtProjectRootsReady } from './dbtCommands';
import { initWebview } from './webviewHtml';
import { getMaxRowsSetting } from './config';

/** Quiet period after the last file event before a changed file is re-read. */
const RELOAD_DEBOUNCE_MS = 750;
/** How long a burst of events may wait for the writer's `.wal` to go away. */
const RELOAD_MAX_WAIT_MS = 30_000;

/** `workspaceState` key of the table last shown for a file. */
function lastTableKey(uri: vscode.Uri): string {
  return `tablas.lastTable:${uri.toString()}`;
}

/**
 * Largest `.wal` that is read with the file. DuckDB checkpoints once its WAL passes
 * 16 MB by default, so a bigger one is a writer that turned that off or one huge
 * transaction; above this the file opens without it (the last checkpoint), rather
 * than holding it in the extension host on every refresh. Mutable for tests.
 */
export const walLimits = { maxBytes: 256 * 1024 * 1024 };

/**
 * The bytes of `<file>.wal` (see `OpenDuckdbOptions.wal`); `undefined` when there is
 * none (the usual case: DuckDB folds it into the file at every checkpoint and on
 * close), it is over `walLimits.maxBytes`, or it cannot be read.
 */
async function readWal(uri: vscode.Uri): Promise<{ wal?: Uint8Array; skipped?: true }> {
  const { wal, skipped } = await readLogFile(uri, '.wal', walLimits.maxBytes);
  return { wal, ...(skipped && { skipped: true as const }) };
}

/**
 * Reads the database and its `.wal`, **the WAL first** (see `OpenDuckdbOptions.wal`:
 * read after the main file, it can name blocks the copy lacks), and says how to
 * open the copy: its name (the catalog name) and its folder (relative paths inside
 * views resolve next to the source file, which only means something for a local
 * file). `prefetched` (the bytes the editor router already read, see
 * `DuckdbDocument.prefetched`) stands in for the main file only when there is no
 * WAL to pair it with, since it was read before the WAL.
 */
async function readDatabase(
  uri: vscode.Uri,
  prefetched?: Uint8Array
): Promise<{ bytes: Uint8Array; options: OpenDuckdbOptions; walSkipped?: true }> {
  const { wal, skipped } = await readWal(uri);
  const bytes = prefetched !== undefined && wal === undefined ? prefetched : await vscode.workspace.fs.readFile(uri);
  return {
    bytes,
    walSkipped: skipped,
    options: {
      searchDir: uri.scheme === 'file' ? path.dirname(uri.fsPath) : undefined,
      fileName: path.posix.basename(uri.path),
      wal,
    },
  };
}

function reloadFailed(message: string): MultiTableParseOutcome {
  return { success: false, errors: [{ type: 'DuckdbError', code: 'ReloadFailed', message }] };
}

/** How `revealTable` went: shown, or why not (see its doc). */
export type RevealOutcome = 'shown' | 'missing' | 'unavailable' | 'cancelled';

/**
 * How long a reveal waits for the file's first load to start (a file that never reaches this
 * provider). Once it has started the load itself answers, however long it takes. Mutable for tests.
 */
export const revealLimits = { handshakeMs: 15_000 };

/** A table to open on, waiting for the file's first load. */
interface PendingReveal {
  target: TableTarget;
  /** The load has started, so it will answer. */
  started: () => void;
  settle: (outcome: RevealOutcome) => void;
}

export class DuckdbDocument implements vscode.CustomDocument {
  /**
   * `prefetched`: the whole file, when the editor router had to read all of it to
   * sniff its header (a file system with no partial read), so the first load does
   * not read it again. Taken once (`takePrefetched`), then dropped.
   */
  constructor(
    public readonly uri: vscode.Uri,
    private prefetched?: Uint8Array
  ) {}
  takePrefetched(): Uint8Array | undefined {
    const bytes = this.prefetched;
    this.prefetched = undefined;
    return bytes;
  }
  /**
   * Unlike CsvDocument/ParquetDocument's bare stubs, this holds the live
   * database handle (and its backing temp file) for the document's
   * lifetime: switching tables re-queries the already-open database instead
   * of re-reading and re-opening the whole file on every dropdown change.
   * Undefined until the ready-handshake completes (or forever, if opening
   * the file/database failed).
   */
  handle?: DuckdbHandle;
  /** `seq` of the newest `filter` request received; an older one still queued is dropped. */
  filterSeq = 0;
  /** Same for `run-query`: a query still queued behind a newer one never runs. */
  querySeq = 0;
  /** The run in flight (or waiting its turn) and how to stop it (see `handleCancelQuery`). */
  queryRun?: { seq: number; controller: AbortController };
  /**
   * Counts table switches. One that finishes after a newer one started is
   * superseded and publishes nothing: the host's idea of the shown table
   * (`selectedTable`) must end up the same as the webview's.
   */
  selectSeq = 0;
  /** Table switches still running. */
  switching = 0;
  /**
   * True once the first load has been attempted (it may have failed or found an
   * empty file, leaving `handle` undefined). A reload may then do the load that
   * did not work, e.g. a warehouse opened while `dbt` was still creating it.
   */
  initialLoadDone = false;
  /**
   * `databaseStamp` of what `handle` was opened from, only when the file did not change while it was
   * read. A re-read of a file that still has it is skipped; unset = read again.
   */
  loadedStamp?: string;
  /** The table last posted to the webview; a reload keeps showing it. */
  selectedTable?: string;
  /** Its (total) row count, to report how a reload moved it. */
  shownRowCount?: number;
  private disposed = false;
  get isDisposed(): boolean {
    return this.disposed;
  }
  dispose(): void {
    this.disposed = true;
    // Not left running until its time limit on a connection that is closing.
    this.queryRun?.controller.abort();
    this.handle?.close();
  }
}

export class DuckdbEditorProvider
  implements vscode.CustomReadonlyEditorProvider<DuckdbDocument>
{
  public static readonly viewType = 'tablas.duckdbViewer';

  /** What the dbt "Preview Model" command can ask an open panel to do, keyed by document URI. */
  private readonly selectors = new Map<
    string,
    { reveal: () => void; select: (target: TableTarget) => Promise<RevealOutcome> }
  >();

  /**
   * A table to open on, for a file whose first load has not happened yet (the file
   * is not open, or its panel has not finished its handshake). `loadInitial` takes
   * it and settles the promise `revealTable` is waiting on.
   */
  private readonly pendingReveals = new Map<string, PendingReveal>();

  /**
   * Shows `target` (a table as dbt names it) in `uri`, opening the file if needed
   * and bringing its panel forward: the dbt "Preview Model" command. `'missing'`
   * = the file is open but has no such table (the model is not built yet, or is in
   * another file); `'unavailable'` = the file could not be opened or read;
   * `'cancelled'` = a newer request or the closing of the panel replaced it.
   */
  public async revealTable(uri: vscode.Uri, target: TableTarget): Promise<RevealOutcome> {
    const open = this.selectors.get(uri.toString());
    if (open) {
      open.reveal();
      return open.select(target);
    }
    return this.awaitFirstLoad(uri.toString(), target, () =>
      vscode.commands.executeCommand('vscode.openWith', uri, DuckdbEditorProvider.viewType)
    );
  }

  /**
   * Registers `target` for the first load of `key` and resolves with how that went
   * (`'unavailable'` if no load starts within `revealLimits.handshakeMs`). A request
   * already waiting for the file is cancelled.
   */
  private awaitFirstLoad(key: string, target: TableTarget, start?: () => Thenable<unknown>): Promise<RevealOutcome> {
    this.pendingReveals.get(key)?.settle('cancelled');
    return new Promise<RevealOutcome>((resolve) => {
      let done = false;
      const entry: PendingReveal = {
        target,
        started: () => clearTimeout(timer),
        settle: (outcome: RevealOutcome) => {
          if (done) {
            return;
          }
          done = true;
          clearTimeout(timer);
          if (this.pendingReveals.get(key) === entry) {
            this.pendingReveals.delete(key);
          }
          resolve(outcome);
        },
      };
      const timer = setTimeout(() => entry.settle('unavailable'), revealLimits.handshakeMs);
      this.pendingReveals.set(key, entry);
      start?.().then(undefined, () => entry.settle('unavailable'));
    });
  }

  private readonly _onDidPostDuckdbData = new vscode.EventEmitter<MultiTableParseOutcome>();
  /**
   * Fires whenever `duckdb-data` has been posted to a webview, with the
   * parsed outcome -- on the initial load *and* on every subsequent table
   * switch (unlike CSV/Parquet's equivalent events, which only fire once).
   */
  public readonly onDidPostDuckdbData: vscode.Event<MultiTableParseOutcome> =
    this._onDidPostDuckdbData.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly refreshables = new RefreshablePanels()
  ) {}

  dispose(): void {
    this._onDidPostDuckdbData.dispose();
  }

  openCustomDocument(uri: vscode.Uri): DuckdbDocument {
    return new DuckdbDocument(uri);
  }

  async resolveCustomEditor(
    document: DuckdbDocument,
    webviewPanel: vscode.WebviewPanel
  ): Promise<void> {
    const webview = webviewPanel.webview;

    initWebview(webview, this.context.extensionPath, 'DuckDB Viewer');

    // Unlike CSV/Parquet's one-shot 'ready' listener (which disposes
    // itself), this stays registered for the document's lifetime: it also
    // handles every subsequent 'select-table' request against the same
    // already-open database.
    let hasLoadedInitial = false;

    // ── Live refresh ──
    let panelDisposed = false;
    const post = (message: unknown): void => {
      if (panelDisposed) {
        return;
      }
      try {
        void webview.postMessage(message).then(undefined, () => undefined);
      } catch {
        // webview went away between the check and the call
      }
    };
    // Every table payload goes through here, so `onDidPostDuckdbData` sees exactly what was posted.
    const postData = (outcome: MultiTableParseOutcome): void => {
      post({ type: 'duckdb-data', payload: outcome });
      this._onDidPostDuckdbData.fire(outcome);
    };
    let initialLoading: Promise<unknown> | undefined;
    const filePath = document.uri.fsPath;
    const walPath = filePath + '.wal';
    const live = new LiveRefresh({
      uri: document.uri,
      logSuffix: '.wal',
      timings: { debounceMs: RELOAD_DEBOUNCE_MS, maxWaitMs: RELOAD_MAX_WAIT_MS },
      isWriteInProgress: () =>
        fs.promises.stat(walPath).then(
          () => true,
          () => false
        ),
      waitingState: 'building',
      ready: async () => {
        // A change that lands during the first load is not lost: it re-reads once that load has
        // been posted. Before the first load was attempted there is nothing to re-read.
        if (initialLoading) {
          await initialLoading.then(undefined, () => undefined);
        }
        return !panelDisposed && (document.handle !== undefined || document.initialLoadDone);
      },
      reload: (signal, manual) => this.reloadWithRetry(document, signal, manual),
      publish: postData,
      post,
    });
    const key = document.uri.toString();
    const registration = this.refreshables.register(webviewPanel, document.uri, () => live.run());

    // The dbt "Preview Model" command: switch this panel to a table of the host's choosing.
    const selectTable = async (target: TableTarget): Promise<RevealOutcome> => {
      if (panelDisposed) {
        return 'cancelled';
      }
      if (!initialLoading && !document.handle && !document.initialLoadDone) {
        // The webview has not said 'ready' yet: the first load will open on it.
        return this.awaitFirstLoad(key, target);
      }
      try {
        if (initialLoading) {
          await initialLoading.then(undefined, () => undefined);
        }
        const handle = document.handle;
        if (panelDisposed) {
          return 'cancelled';
        }
        if (!handle) {
          return 'unavailable';
        }
        const ref = findTableRef(await listDuckdbTables(handle), target);
        if (!ref) {
          return 'missing';
        }
        // With a switch still loading, "on screen" is about to change: select it, which overtakes that one.
        if (document.switching === 0 && document.selectedTable === ref.name && document.shownRowCount !== undefined) {
          // Already on screen: bringing the panel forward is all there is to do. Re-posting
          // it would throw away the user's filters, scroll position and query result. Only
          // a webview sitting in SQL mode has to be told to give way to the table.
          post({ type: 'show-table' });
          return 'shown';
        }
        const outcome = await this.handleSelectTable(document, ref.name);
        // No outcome: a newer preview or pick overtook this one.
        if (!outcome || panelDisposed) {
          return 'cancelled';
        }
        if (!outcome.success) {
          // A failure is not pushed: an error page would replace what the user is looking at.
          return 'unavailable';
        }
        // `hostSelected`: not the user's pick, so the webview must not drop it as a stale reply.
        // Posted whatever table it turned out to be, so the webview and the host agree.
        const pushed: MultiTableParseOutcome = { ...outcome, data: { ...outcome.data, hostSelected: true } };
        postData(pushed);
        // A reload can swap the handle between the lookup and the read; the table asked for
        // may be gone from the new one, and the read then falls back to another. One that was
        // found but could not be read is not "shown" either: the panel has an error under the picker.
        if (outcome.data.tableError !== undefined) {
          return 'unavailable';
        }
        return outcome.data.selectedTable === ref.name ? 'shown' : 'missing';
      } catch {
        return panelDisposed ? 'cancelled' : 'unavailable';
      }
    };
    const selectorEntry = { reveal: () => webviewPanel.reveal(), select: selectTable };
    this.selectors.set(key, selectorEntry);

    // The SQL box colours its text with the active theme's syntax colours, which a webview
    // is not given: send them now, and again when the theme or its customizations change.
    const theme = watchSqlTheme(post);
    webviewPanel.onDidDispose(() => {
      panelDisposed = true;
      registration.dispose();
      live.dispose();
      theme.dispose();
      // Like the registration: a newer panel for the same file may have registered before this one's dispose fires.
      if (this.selectors.get(key) === selectorEntry) {
        this.selectors.delete(key);
        // Left waiting, it would move the next open of the file to the previewed table.
        this.pendingReveals.get(key)?.settle('cancelled');
      }
    });

    webview.onDidReceiveMessage(async (message) => {
      if (message?.type === 'ready') {
        // A real webview only posts 'ready' once per panel lifetime, but
        // guard against a duplicate anyway: without this, re-entering
        // loadInitial would open a second database (and write a second
        // temp file) and overwrite document.handle without closing the
        // first one, leaking both for the process's lifetime.
        if (hasLoadedInitial) {
          return;
        }
        hasLoadedInitial = true;
        void theme.send();
        const first = this.loadInitial(document);
        // Without the outcome: `ready` would keep its rows alive as long as the panel.
        initialLoading = first.then(() => undefined);
        const outcome = await first;
        // `post`, not `webview.postMessage`: the panel may be gone by now, and an
        // unawaited async listener has nobody to catch the rejection.
        postData(outcome);
      } else if (message?.type === 'select-table' && typeof message.table === 'string') {
        const outcome = await this.handleSelectTable(document, message.table);
        // undefined means the database isn't open yet (shouldn't happen
        // given the ready-gate above, but cheap to guard) -- no-op.
        if (outcome) {
          postData(outcome);
        }
      } else if (message?.type === 'refresh') {
        await live.run();
      } else if (isGetStatsMessage(message)) {
        const payload = await this.handleGetStats(document, message.table, message.result);
        if (payload) {
          post(statsDataMessage(payload, message.seq));
        }
      } else if (isFilterMessage(message)) {
        const payload = await this.handleFilter(document, message);
        if (payload) {
          post(filterDataMessage(payload));
        }
      } else if (isGetErdMessage(message)) {
        post(erdDataMessage(await this.handleGetErd(document, message)));
      } else {
        await routeQueryMessage(
          message,
          {
            run: (run) => this.handleRunQuery(document, run),
            cancel: (seq) => this.handleCancelQuery(document, seq),
            close: (seq) => this.handleCloseResult(document, seq),
            catalog: (request) => this.handleGetCatalog(document, request),
          },
          post
        );
      }
    });
  }

  /**
   * The table the user last looked at in this file, kept in the workspace state
   * so reopening the file (or a new VS Code window on the same workspace) lands
   * on it instead of the first table. `workspaceState` is optional because tests
   * build the provider with a bare context.
   */
  private rememberedTable(document: DuckdbDocument): string | undefined {
    try {
      return this.context.workspaceState?.get<string>(lastTableKey(document.uri));
    } catch {
      return undefined;
    }
  }

  private rememberTable(document: DuckdbDocument, table: string): void {
    try {
      void this.context.workspaceState?.update(lastTableKey(document.uri), table)?.then(undefined, () => undefined);
    } catch {
      // best effort: forgetting the last table is not worth failing a table switch
    }
  }

  /**
   * First load: reads the file, opens the database, stashes the handle, reads
   * the remembered table (else the first one). Public so an integration test
   * can call it without a real webview.
   */
  public async loadInitial(document: DuckdbDocument): Promise<MultiTableParseOutcome> {
    // The request this load answers.
    const pending = this.pendingReveals.get(document.uri.toString());
    pending?.started();
    try {
      // Bytes the router read earlier are not the file as stamped now.
      const prefetched = document.takePrefetched();
      const stamp = prefetched === undefined ? await databaseStamp(document.uri, '.wal') : undefined;
      const { bytes, options, walSkipped } = await readDatabase(document.uri, prefetched);
      if (bytes.byteLength === 0) {
        // Still advertises refresh: the file may be about to be written.
        const empty = emptyMultiTableData();
        return { success: true, data: this.publish(document, empty), errors: [] };
      }

      // A dropped WAL (`walDropped`) is accepted here: a slightly stale view beats none.
      const opened = await openDuckdbDatabase(bytes, options);
      if ('error' in opened) {
        // Refreshable: the file may be half-written by a build that is still running.
        return { success: false, errors: [opened.error], capabilities: { refresh: true } };
      }

      let data: MultiTableData;
      let revealed: RevealOutcome | undefined;
      let revealedTable: string | undefined;
      try {
        const tables = await listDuckdbTables(opened);
        // A table the dbt command asked for beats the remembered one.
        const wanted = pending ? findTableRef(tables, pending.target) : undefined;
        if (pending) {
          revealed = wanted ? 'shown' : 'missing';
          revealedTable = wanted?.name;
        }
        data = await readSelectedTable(opened, tables, wanted?.name ?? this.rememberedTable(document), getMaxRowsSetting());
        data = await this.withColumnDescriptions(document, data);
      } catch (err) {
        opened.close();
        throw err;
      }
      // Without its WAL the view may lack changes, so a refresh must read again.
      const loadedStamp = walSkipped || opened.walDropped ? undefined : await this.unchangedStamp(document, stamp);
      if (document.isDisposed) {
        // The tab was closed while the file was being read: `dispose()` already ran
        // without a handle, so nobody else would ever close this one (and its temp copy).
        opened.close();
        return {
          success: false,
          errors: [{ type: 'IOError', code: 'Disposed', message: 'The editor was closed while the file was loading.' }],
        };
      }
      // Only now: a reload must not swap in while this first read is running.
      this.adopt(document, opened, loadedStamp);
      if (revealedTable !== undefined && data.tableError === undefined && data.selectedTable === revealedTable) {
        // Like a pick in the picker: reopening the file later lands on the previewed model.
        this.rememberTable(document, revealedTable);
      }
      if (revealed) {
        // A table that was found but could not be read is not "shown": the panel has an error under the picker.
        const settled: RevealOutcome =
          revealed === 'shown' && data.tableError !== undefined ? 'unavailable' : revealed;
        pending?.settle(settled);
      }
      return { success: true, data: this.publish(document, data), errors: [] };
    } catch (err) {
      const message = errorMessage(err);
      return {
        success: false,
        errors: [{ type: 'IOError', code: 'ReadFailed', message }],
        capabilities: { refresh: true },
      };
    } finally {
      document.initialLoadDone = true;
      // Whoever asked for a table and is still waiting: the file could not be opened.
      pending?.settle('unavailable');
    }
  }

  /**
   * Makes `opened` the document's database. The one it replaces (an earlier load or reload) is
   * closed once the queries already queued on it have finished.
   */
  private adopt(document: DuckdbDocument, opened: DuckdbHandle, loadedStamp: string | undefined): void {
    const old = document.handle;
    document.handle = opened;
    document.loadedStamp = loadedStamp;
    if (old) {
      void runExclusive(old, async () => undefined).then(() => old.close());
    }
  }

  /** `stamp` (taken before a read) if the file still has it now that the read is done. */
  private async unchangedStamp(document: DuckdbDocument, stamp: string | undefined): Promise<string | undefined> {
    return stamp !== undefined && (await databaseStamp(document.uri, '.wal')) === stamp ? stamp : undefined;
  }

  /**
   * The selected table read through `handle`, with its dbt descriptions. A table pick can land
   * while this runs, so it is read again (up to 3 times) if `document.selectedTable` changed.
   */
  private async readShownTable(
    document: DuckdbDocument,
    handle: DuckdbHandle
  ): Promise<{ data: MultiTableData; target: string | undefined }> {
    const tables = await listDuckdbTables(handle);
    // What is on screen, else (a first load that failed, so nothing is) what the
    // user last looked at, like `loadInitial` would have opened.
    const wanted = (): string | undefined => document.selectedTable ?? this.rememberedTable(document);
    let attempts = 0;
    let target: string | undefined;
    let data: MultiTableData;
    do {
      target = wanted();
      data = await readSelectedTable(handle, tables, target, getMaxRowsSetting());
      // Inside the loop: this await takes real time (project and manifest files), and a pick
      // that lands during it must send the loop round again, not be overwritten by `publish`.
      data = await this.withColumnDescriptions(document, data);
    } while (wanted() !== target && ++attempts < 3);
    return { data, target };
  }

  /**
   * A refresh the user asked for of a file that did not change: the open database is queried again
   * (a view over outside files can have new rows), without reading or copying the file.
   */
  private async requery(document: DuckdbDocument, handle: DuckdbHandle): Promise<MultiTableParseOutcome> {
    try {
      await forgetDuckdbStats(handle);
      forgetDuckdbCatalog(handle);
      forgetDuckdbErd(handle);
      const { data } = await this.readShownTable(document, handle);
      if (data.tableError !== undefined) {
        return reloadFailed(`Could not read "${data.selectedTable}": ${data.tableError}`);
      }
      return { success: true, data: this.publish(document, data, new Date().toISOString()), errors: [] };
    } catch (err) {
      return reloadFailed(errorMessage(err));
    }
  }

  /**
   * Adds dbt's column descriptions for the selected table, when the file belongs to
   * a dbt project whose manifest knows it. Never throws and never delays a table by
   * more than reading (and, once, parsing) the manifest.
   */
  private async withColumnDescriptions(document: DuckdbDocument, data: MultiTableData): Promise<MultiTableData> {
    if (document.uri.scheme !== 'file' || data.tableError !== undefined) {
      return data;
    }
    const ref = data.tables.find((t) => t.name === data.selectedTable);
    if (!ref) {
      return data;
    }
    try {
      const columnDescriptions = await columnDescriptionsFor(document.uri.fsPath, ref, dbtProjectRootsReady);
      return columnDescriptions ? { ...data, columnDescriptions } : data;
    } catch {
      return data;
    }
  }

  /**
   * Final touches on a payload before it goes to the webview: remembers what is
   * on screen (so a reload can keep the table and report the row delta) and
   * advertises what the host can do. `reloadAt` marks the payload as a re-read.
   */
  private publish(document: DuckdbDocument, data: MultiTableData, reloadAt?: string): MultiTableData {
    const reload = trackShown(document, data, reloadAt);
    // Without a handle (an empty file so far) there is nothing to query yet.
    const handle = document.handle;
    return {
      ...data,
      capabilities: { refresh: true, query: handle !== undefined, erd: handle !== undefined },
      ...(handle !== undefined && data.selectedTable !== '' && { querySuggestion: suggestQuery(handle, data.selectedTable) }),
      ...reload,
    };
  }

  /**
   * A file that has not changed since it was loaded is not read again: with `manual` (the user
   * asked) the open database is queried again, otherwise the answer is `unchanged`.
   *
   * Else re-reads the file into a fresh database handle and, if that works, swaps it
   * in and returns the same table's new contents (`reload` set). On any failure
   * -- the file is unreadable, empty or corrupt, or the shown table cannot be
   * read from it (e.g. a view whose source files are missing mid-build) -- the
   * old handle and what the webview shows stay untouched and a `success: false`
   * outcome says why. If the first load had failed (no handle yet), a successful
   * reload is that first load. `undefined` = nothing to do (the first load has
   * not been attempted yet, or the document was disposed meanwhile). Public so an
   * integration test can call it without a real webview.
   *
   * A table pick can land while this runs: the table is read from
   * `document.selectedTable` and re-read if it changed meanwhile, so a reload
   * never records (or shows) a table the user already left.
   *
   * The old handle is closed only after queries already queued on it finished,
   * and the reload never holds a lock on the source file (it works on a copy), so
   * a running `dbt build` is never blocked.
   */
  public async handleReload(
    document: DuckdbDocument,
    { manual = true }: { manual?: boolean } = {}
  ): Promise<MultiTableParseOutcome | undefined> {
    if (!document.handle && !document.initialLoadDone) {
      return undefined;
    }
    const old = document.handle;
    let opened: DuckdbHandle;
    let data: MultiTableData;
    // Set when the WAL could not be replayed although the file did not change while it was read.
    let walDropped = false;
    let target: string | undefined;
    let walSkipped: true | undefined;
    const stamp = await databaseStamp(document.uri, '.wal');
    if (old && stamp !== undefined && stamp === document.loadedStamp) {
      if (!manual) {
        return { success: true, unchanged: true, data: emptyMultiTableData(), errors: [] };
      }
      return this.requery(document, old);
    }
    try {
      const stampBefore = await fileStamp(document.uri);
      const read = await readDatabase(document.uri);
      const { bytes, options } = read;
      walSkipped = read.walSkipped;
      if (bytes.byteLength === 0) {
        return reloadFailed('The file is empty right now (it may still be being written).');
      }
      const result = await openDuckdbDatabase(bytes, options);
      if ('error' in result) {
        return { success: false, errors: [result.error] };
      }
      if (result.walDropped) {
        const stampAfter = await fileStamp(document.uri);
        if (stampBefore === undefined || stampAfter !== stampBefore) {
          // The writer checkpointed between the two reads. Without its WAL the copy may lack
          // what is on screen (a table only in the WAL, so the view would fall back to another);
          // the file changed meanwhile, so `reloadWithRetry` reads it again.
          result.close();
          return reloadFailed('The file changed while it was being read.');
        }
        // The file did not change: the WAL itself cannot be replayed (it would fail every time),
        // so accept the last checkpoint, as the first load does, unless that loses the table on
        // screen (checked below).
        walDropped = true;
      }
      opened = result;
      try {
        ({ data, target } = await this.readShownTable(document, opened));
      } catch (err) {
        opened.close();
        throw err;
      }
    } catch (err) {
      return reloadFailed(errorMessage(err));
    }

    // Before the checks and the swap: from the swap to `publish` nothing may be awaited, or a
    // table pick could land in between and be overwritten.
    const loadedStamp = walSkipped || walDropped ? undefined : await this.unchangedStamp(document, stamp);
    if (document.isDisposed) {
      opened.close();
      return undefined;
    }
    if (data.tableError !== undefined) {
      opened.close();
      return reloadFailed(`Could not read "${data.selectedTable}": ${data.tableError}`);
    }
    if (walDropped && target !== undefined && data.selectedTable !== target) {
      opened.close();
      return reloadFailed(`"${target}" is only in the file's .wal, which could not be read.`);
    }
    this.adopt(document, opened, loadedStamp);
    return { success: true, data: this.publish(document, data, new Date().toISOString()), errors: [] };
  }

  /**
   * `handleReload`, tried again a moment later (`reloadRetry`) when it failed while the file was
   * changing under it: a read that caught a writer mid-way. A failure on a file that did not
   * change meanwhile (a view whose source files are gone, a corrupt file) is final, since reading
   * it again would give the same answer at the cost of another full read and copy; so is a file
   * from a newer DuckDB. An aborted `signal` (a newer refresh is waiting, or the panel closed)
   * gives up quietly and ends a wait at once. Public so an integration test can call it.
   */
  public reloadWithRetry(
    document: DuckdbDocument,
    signal?: AbortSignal,
    manual = true
  ): Promise<MultiTableParseOutcome | undefined> {
    return retryWhileChanging(() => this.handleReload(document, { manual }), {
      failed: (outcome) => !outcome.success,
      final: (outcome) => !isRetryableReloadFailure(outcome),
      stamp: () => fileStamp(document.uri),
      signal,
    });
  }

  /**
   * Re-queries the already-open database for a different table. Exposed as
   * a directly-callable, public method (rather than folded straight into
   * the message listener) specifically so a unit test can exercise the
   * table-switch logic without a real webview -- `vscode-test`/
   * `@vscode/test-electron` has no way to drive a real webview's table picker
   * from Node-side test code. See test/integration/duckdbEditorProvider.test.ts
   * (it can't live under test/unit/ -- this file imports 'vscode', which
   * only exists inside a real Extension Development Host).
   *
   * Returns `undefined` (a no-op for the caller) if the document's database
   * isn't open yet.
   */
  public async handleSelectTable(
    document: DuckdbDocument,
    table: string
  ): Promise<MultiTableParseOutcome | undefined> {
    if (!document.handle) {
      return undefined;
    }
    const seq = ++document.selectSeq;
    document.switching++;
    // A table pick ends the query result: a run still going would only make the pick wait behind it.
    document.queryRun?.controller.abort();
    // ...and the result (if one was still held): its table is dead weight.
    void duckdbDropCurrentResult(document.handle);
    try {
      // One handle for the list and the read: the table list of one database must not be
      // paired with the rows of another. A reload that swapped `document.handle` while the
      // list waited in the (busy) old handle's queue has queued that handle's close behind
      // it, so reading from the old one would hit a closed connection: go again on the new.
      let handle = document.handle;
      let tables = await listDuckdbTables(handle);
      for (let retries = 0; document.handle !== handle && document.handle && retries < 3; retries++) {
        handle = document.handle;
        tables = await listDuckdbTables(handle);
      }
      const data = await this.withColumnDescriptions(
        document,
        await readSelectedTable(handle, tables, table, getMaxRowsSetting())
      );
      if (document.selectSeq !== seq) {
        // A newer switch started meanwhile (the manifest read above takes real time);
        // publishing this one afterwards would leave `selectedTable` on the wrong table.
        return undefined;
      }
      if (data.tableError === undefined && data.selectedTable !== '') {
        this.rememberTable(document, data.selectedTable);
      }
      return { success: true, data: this.publish(document, data), errors: [] };
    } catch (err) {
      const message = errorMessage(err);
      // The page that shows this has no picker; a refresh is the way back to the tables.
      return {
        success: false,
        errors: [{ type: 'DuckdbError', code: 'ReadFailed', message }],
        capabilities: { refresh: true },
      };
    } finally {
      document.switching--;
    }
  }

  /**
   * Column statistics for one table, computed against the already-open
   * database when the webview first asks for them. Like `handleSelectTable`,
   * public so an integration test can call it without a real webview.
   * Returns `undefined` if the database isn't open yet; an unknown or
   * missing table (or a failure) yields a payload without `stats`. Stats
   * queue behind any other query on the same connection (see
   * `runExclusive`), so a slow scan can't collide with a table switch.
   */
  public async handleGetStats(
    document: DuckdbDocument,
    table?: string,
    result?: number
  ): Promise<StatsPayload | undefined> {
    if (!document.handle) {
      return undefined;
    }
    if (result !== undefined) {
      // A query result the host kept as a table (see `duckdbRunQuery`); `undefined` stats if it is gone.
      try {
        return { result, stats: await duckdbResultStats(document.handle, result) };
      } catch (err) {
        reportStatsFailure(err);
        return { result, stats: undefined };
      }
    }
    try {
      const known = table !== undefined && (await listDuckdbTables(document.handle)).some((t) => t.name === table);
      return { table, stats: known ? await duckdbTableStats(document.handle, table) : undefined };
    } catch (err) {
      reportStatsFailure(err);
      return { table, stats: undefined };
    }
  }

  /**
   * Runs the SQL the user typed in the query box against the already-open
   * database (reads only, capped at `tablas.maxRows` rows; see `duckdbRunQuery`)
   * and answers with the rows or the error text. Every request gets an answer
   * (an error when the database is not open, or anything unexpected went wrong),
   * so the box never waits forever, except one that a newer request overtook while
   * it waited in the connection's queue: that one returns `undefined` (nothing to
   * post; the newer one is answered). A newer run cancels this one if it is still
   * going (its answer would be dropped anyway). The text is not kept anywhere: the box
   * opens on a suggestion each time, and the query is never run unless the user asks,
   * except that a refresh re-runs the last query the webview itself sent.
   * Public so an integration test can call it without a real webview.
   */
  public async handleRunQuery(document: DuckdbDocument, message: RunQueryMessage): Promise<QueryPayload | undefined> {
    if (!document.handle) {
      return queryPayload(message, { error: QUERY_UNAVAILABLE_MESSAGE });
    }
    document.querySeq = message.seq;
    document.queryRun?.controller.abort();
    const run = { seq: message.seq, controller: new AbortController() };
    document.queryRun = run;
    try {
      const outcome = await duckdbRunQuery(document.handle, message.sql, getMaxRowsSetting(), {
        shouldRun: () => document.querySeq === message.seq,
        resultSeq: message.seq,
        signal: run.controller.signal,
      });
      return outcome === undefined ? undefined : queryPayload(message, outcome);
    } catch (err) {
      return queryPayload(message, { error: errorMessage(err) });
    } finally {
      if (document.queryRun === run) {
        document.queryRun = undefined;
      }
    }
  }

  /**
   * Stops the run `seq` if it is the one in flight (or still waiting its turn); anything
   * else is left alone. Answers nothing itself: the run answers `cancelled`, which the
   * webview has already moved past. Public so an integration test can call it.
   */
  public handleCancelQuery(document: DuckdbDocument, seq: number): void {
    if (document.queryRun?.seq === seq) {
      document.queryRun.controller.abort();
    }
  }

  /**
   * The webview stopped showing the result made by `run-query` `seq`: drop its table.
   * A newer result is left alone. Public so an integration test can call it without a webview.
   */
  public async handleCloseResult(document: DuckdbDocument, seq: number): Promise<void> {
    if (document.handle) {
      await duckdbDropResult(document.handle, seq);
    }
  }

  /**
   * The ER diagram of the open database: declared foreign keys, plus what dbt states for a file it
   * built (read on each request, so a new manifest counts). Public so an integration test can call it
   * without a webview.
   */
  public async handleGetErd(document: DuckdbDocument, message: GetErdMessage): Promise<ErdPayload> {
    let dbt: { relationships: readonly DbtRelationship[]; catalog: string } | undefined;
    if (document.uri.scheme === 'file') {
      const { fsPath } = document.uri;
      try {
        const relationships = await dbtRelationshipsFor(fsPath, dbtProjectRootsReady);
        dbt = { relationships, catalog: duckdbCatalogName(fsPath) };
      } catch {
        // dbt is optional: the declared keys are still drawn.
      }
    }
    // Read the handle last: a reload may have swapped it while the manifest was read.
    return duckdbErdPayload(message, document.handle, dbt);
  }

  /**
   * The SQL box's completion catalog (tables with their columns, functions, keywords) of the open
   * database, cached per handle, so a reload's new handle gets a fresh one. Answers the error text
   * when the file is not open. Public so an integration test can call it without a webview.
   */
  public handleGetCatalog(document: DuckdbDocument, message: GetCatalogMessage): Promise<CatalogPayload> {
    return catalogPayload(message, document.handle, QUERY_UNAVAILABLE_MESSAGE);
  }

  /**
   * Filters (and sorts) one table/view of the already-open database for the webview's
   * filter row and sort buttons: up to `tablas.maxRows` matching rows plus the exact match
   * count. Returns `undefined` (nothing to post) when the database isn't open,
   * the filters and the sort were cleared, or a newer request superseded this one. An
   * unknown table yields a failed filter. Public so an integration test can
   * call it without a real webview.
   *
   * All connection work is queued per handle (`runExclusive`), so a stale
   * request waits behind the one running; listing the tables first is that
   * wait, and the `filterSeq` check right after it is what lets a stale
   * request skip the expensive query.
   */
  public async handleFilter(document: DuckdbDocument, message: FilterMessage): Promise<FilterPayload | undefined> {
    if (!document.handle) {
      return undefined;
    }
    document.filterSeq = message.seq;
    const plan = planFilter(message);
    if (plan.kind === 'cleared') {
      return undefined;
    }
    if (plan.kind === 'invalid') {
      return plan.payload;
    }
    if (message.result !== undefined) {
      // A query result: the same SQL as for a table, over the result's own table. Like the table
      // path, wait in the connection's queue first (that is where a stale request is overtaken)
      // and drop the request if a newer one arrived meanwhile.
      try {
        const handle = document.handle;
        await runExclusive(handle, async () => undefined);
        if (document.filterSeq !== message.seq) {
          return undefined;
        }
        return filterPayload(
          message,
          await duckdbResultFilter(handle, message.result, plan.specs, getMaxRowsSetting(), plan.sort)
        );
      } catch (err) {
        reportFilterFailure(err);
        return filterPayload(message, { failedReason: FILTER_FAILED_REASON });
      }
    }
    try {
      const table = message.table;
      const known = table !== undefined && (await listDuckdbTables(document.handle)).some((t) => t.name === table);
      if (document.filterSeq !== message.seq) {
        return undefined;
      }
      if (!known || table === undefined) {
        return filterPayload(message, { failedReason: FILTER_UNKNOWN_TABLE_REASON });
      }
      return filterPayload(
        message,
        await duckdbTableFilter(document.handle, table, plan.specs, getMaxRowsSetting(), plan.sort)
      );
    } catch (err) {
      reportFilterFailure(err);
      return filterPayload(message, { failedReason: FILTER_FAILED_REASON });
    }
  }
}
