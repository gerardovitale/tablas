import * as vscode from 'vscode';

/** The file's size and modification time, to tell whether it changed between two looks; `undefined` if it cannot be looked at. */
export async function fileStamp(uri: vscode.Uri): Promise<string | undefined> {
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    return `${stat.size}:${stat.mtime}`;
  } catch {
    return undefined;
  }
}

/**
 * `fileStamp` of a database and of its write-ahead log (`<file><logSuffix>`), where committed
 * changes can live for a long time. A missing log and an empty one count as the same.
 * `undefined` if the database itself cannot be looked at.
 */
export async function databaseStamp(uri: vscode.Uri, logSuffix: string): Promise<string | undefined> {
  const file = await fileStamp(uri);
  if (file === undefined) {
    return undefined;
  }
  const log = await fileStamp(uri.with({ path: `${uri.path}${logSuffix}` }));
  return `${file}|${log === undefined || log.startsWith('0:') ? '' : log}`;
}

/**
 * `<file><logSuffix>`, the write-ahead log: its bytes, nothing when there is none, or why one that
 * exists was not read (over `maxBytes`, or unreadable).
 */
export async function readLogFile(
  uri: vscode.Uri,
  logSuffix: string,
  maxBytes: number
): Promise<{ wal?: Uint8Array; skipped?: 'too-large' | 'unreadable' }> {
  const logUri = uri.with({ path: `${uri.path}${logSuffix}` });
  let size: number;
  try {
    size = (await vscode.workspace.fs.stat(logUri)).size;
  } catch {
    return {};
  }
  if (size > maxBytes) {
    return { skipped: 'too-large' };
  }
  try {
    return { wal: await vscode.workspace.fs.readFile(logUri) };
  } catch {
    return { skipped: 'unreadable' };
  }
}
