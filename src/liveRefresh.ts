import * as vscode from 'vscode';
import * as path from 'path';
import { ReloadRunner, ReloadScheduler } from './reloadScheduler';
import { databaseStamp } from './fileStamp';
import { getAutoRefreshSetting } from './config';
import type { MultiTableParseOutcome } from './tableData';

/** Context key: the files (as `Uri.toString()`) open in a panel that can refresh, whatever its viewType. */
export const REFRESHABLE_RESOURCES_CONTEXT = 'tablas.refreshableResources';

/**
 * The open panels that can re-read their file, of every provider: behind `tablas.refresh` and its
 * button. There is one of these, because the context key holds a single list.
 *
 * The button's `when` uses `resource in tablas.refreshableResources`: `activeCustomEditorId` names
 * the viewType, not the engine that opened the file (see `databaseEditors.ts`). Both keys are per
 * editor group in the title bar, so the button shows exactly on the groups showing such a file.
 */
export class RefreshablePanels {
  private readonly panels = new Map<vscode.WebviewPanel, { key: string; refresh: () => Promise<void> }>();

  register(panel: vscode.WebviewPanel, uri: vscode.Uri, refresh: () => Promise<void>): vscode.Disposable {
    this.panels.set(panel, { key: uri.toString(), refresh });
    this.updateContext();
    return new vscode.Disposable(() => {
      this.panels.delete(panel);
      this.updateContext();
    });
  }

  /**
   * `tablas.refresh`: from the editor title bar VS Code passes the file of that editor group; from
   * the command palette there is none and the active tab's file is used.
   */
  async refreshActive(resource?: unknown): Promise<void> {
    let uri = resource instanceof vscode.Uri ? resource : undefined;
    if (!uri) {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      uri = input instanceof vscode.TabInputCustom ? input.uri : undefined;
    }
    const key = uri?.toString();
    // The newest panel of that file.
    await [...this.panels.values()].reverse().find((p) => p.key === key)?.refresh();
  }

  private updateContext(): void {
    const resources = [...new Set([...this.panels.values()].map((p) => p.key))];
    void Promise.resolve(vscode.commands.executeCommand('setContext', REFRESHABLE_RESOURCES_CONTEXT, resources)).then(
      undefined,
      () => undefined
    );
  }
}

export interface LiveRefreshOptions {
  uri: vscode.Uri;
  /** `<file><logSuffix>` is the write-ahead log: watched with the file. */
  logSuffix: string;
  /** Other companion files whose events matter. */
  alsoWatch?: string[];
  timings: { debounceMs: number; maxWaitMs: number; minIntervalMs?: number };
  isWriteInProgress: () => Promise<boolean>;
  /** The `reload-status` state posted while a write is in progress. */
  waitingState: 'building' | 'writing';
  /**
   * Also looks at the file's stamp this often, while the panel is visible, for writers whose
   * changes the watcher does not report (on macOS, none for a file that is kept open).
   */
  poll?: {
    intervalMs: number;
    panel: vscode.WebviewPanel;
    /** False until the first load was attempted: there is nothing to compare with before. */
    isLoaded: () => boolean;
    loadedStamp: () => string | undefined;
  };
  /** True = only say the file changed; the user's ↻ still re-reads it. */
  autoRefreshBlocked?: () => Promise<boolean>;
  /** False = there is nothing to re-read (yet); see `ReloadRunner`. */
  ready: () => Promise<boolean>;
  reload: (signal: AbortSignal, manual: boolean) => Promise<MultiTableParseOutcome | undefined>;
  /** Shows new data. Failures and unchanged files are reported by `post` here instead. */
  publish: (outcome: MultiTableParseOutcome) => void;
  post: (message: unknown) => void;
}

/**
 * One panel's live refresh: watches the file, decides when to re-read it (`ReloadScheduler`), runs
 * one re-read at a time (`ReloadRunner`) and reports how it went. Watching is for local files only;
 * `run` works for any.
 */
export class LiveRefresh {
  private readonly runner: ReloadRunner<MultiTableParseOutcome>;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(options: LiveRefreshOptions) {
    const { post } = options;
    const status = (state: string, message?: string): void =>
      post({ type: 'reload-status', state, ...(message !== undefined && { message }) });
    this.runner = new ReloadRunner<MultiTableParseOutcome>({
      ready: options.ready,
      reload: options.reload,
      onStart: () => status('refreshing'),
      publish: (outcome, manual) => {
        if (!outcome.success) {
          // Keep what is on screen; just say why it is not up to date.
          status('failed', outcome.errors.map((e) => e.message).join('\n'));
        } else if (outcome.unchanged) {
          // Only a user's refresh is answered; an automatic one leaves what the line said.
          status(manual ? 'unchanged' : 'idle');
        } else {
          options.publish(outcome);
        }
      },
    });
    if (options.uri.scheme !== 'file') {
      return;
    }

    const scheduler = new ReloadScheduler({
      ...options.timings,
      isWriteInProgress: options.isWriteInProgress,
      onWaiting: () => status(options.waitingState),
      reload: async () => {
        if (await options.autoRefreshBlocked?.()) {
          status('stale');
          return;
        }
        await this.runner.run();
      },
    });
    this.disposables.push(new vscode.Disposable(() => scheduler.dispose()));

    const filePath = options.uri.fsPath;
    const watched = new Set(
      ['', options.logSuffix, ...(options.alsoWatch ?? [])].map((suffix) => filePath + suffix)
    );
    // Non-recursive: the file and its companions live in one folder, which may sit outside the
    // workspace. Watches every file there and filters by exact path: a pattern built from the file
    // name would misfire for names holding glob characters (`sales[2024].duckdb`, `{prod}.duckdb`).
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.dirname(filePath)), '*')
    );
    const onFileEvent = (uri: vscode.Uri): void => {
      if (watched.has(uri.fsPath) && getAutoRefreshSetting()) {
        scheduler.notify();
      }
    };
    watcher.onDidChange(onFileEvent);
    watcher.onDidCreate(onFileEvent);
    watcher.onDidDelete(onFileEvent);
    this.disposables.push(watcher);

    const { poll } = options;
    if (poll) {
      let seen: string | undefined;
      let looking = false;
      const timer = setInterval(() => {
        if (looking || !poll.panel.visible || !poll.isLoaded() || !getAutoRefreshSetting()) {
          return;
        }
        looking = true;
        void databaseStamp(options.uri, options.logSuffix)
          .then((stamp) => {
            if (stamp === undefined) {
              return;
            }
            // `seen` only keeps one change from being reported on every tick.
            const fresh = stamp !== seen && stamp !== poll.loadedStamp();
            seen = stamp;
            if (fresh) {
              scheduler.notify();
            }
          })
          .finally(() => {
            looking = false;
          });
      }, poll.intervalMs);
      this.disposables.push(new vscode.Disposable(() => clearInterval(timer)));
    }
  }

  /** A re-read the user asked for. */
  run(): Promise<void> {
    return this.runner.run({ manual: true });
  }

  dispose(): void {
    this.runner.dispose();
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }
}
