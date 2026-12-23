import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { LiveRefresh, type LiveRefreshOptions } from '../../src/liveRefresh';
import { emptyMultiTableData } from '../../src/tableData';

describe('LiveRefresh', () => {
  let dir: string;
  let file: string;
  let live: LiveRefresh | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablas-live-'));
    file = path.join(dir, 'app.db');
    fs.writeFileSync(file, 'a');
  });

  afterEach(() => {
    live?.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function start(overrides: Partial<LiveRefreshOptions> = {}) {
    const states: string[] = [];
    let reloads = 0;
    live = new LiveRefresh({
      uri: vscode.Uri.file(file),
      logSuffix: '-wal',
      timings: { debounceMs: 20, maxWaitMs: 200 },
      isWriteInProgress: async () => false,
      waitingState: 'writing',
      // The stamp alone: what a writer that keeps its file open leaves to go on.
      poll: {
        intervalMs: 20,
        panel: { visible: true } as vscode.WebviewPanel,
        isLoaded: () => true,
        loadedStamp: () => 'as it was loaded',
      },
      ready: async () => true,
      reload: async () => {
        reloads++;
        return { success: true, unchanged: true, data: emptyMultiTableData(), errors: [] };
      },
      publish: () => undefined,
      post: (message) => states.push((message as { state: string }).state),
      ...overrides,
    });
    return { states, reloads: () => reloads };
  }

  async function waitUntil(condition: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 200 && !condition(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(condition(), what);
  }

  it('re-reads when the stamp differs from the loaded one', async () => {
    const { states, reloads } = start();
    await waitUntil(() => states.includes('idle'), 'a re-read was reported');
    assert.ok(reloads() > 0);
  });

  it('only says the file changed when automatic refresh is blocked, and still obeys the button', async () => {
    const { states, reloads } = start({ autoRefreshBlocked: async () => true });
    await waitUntil(() => states.includes('stale'), 'the change was reported');
    assert.strictEqual(reloads(), 0);
    await live!.run();
    assert.strictEqual(reloads(), 1);
  });
});
