import { parentPort } from 'worker_threads';
import { openSqliteDatabase, type SqliteHandle } from './sqliteParser';
import {
  sqliteCatalog,
  sqliteDropResult,
  sqliteResultFilter,
  sqliteResultStats,
  sqliteRunQuery,
} from './sqliteQuery';
import type { SqliteWorkerRequest, SqliteWorkerResponse } from './sqliteQueryProtocol';
import { errorMessage } from './tableData';

/**
 * The thread behind the SQLite SQL box. It owns its own copy of the database (opened from the
 * bytes `init` sends) and answers one request at a time, so a long query only blocks this thread:
 * the extension host stays free, and `SqliteQueryEngine` ends the thread to cancel or time one out
 * (sql.js cannot be interrupted from inside). Bundled on its own as `dist/sqliteQueryWorker.js`.
 */

let handle: SqliteHandle | undefined;

function open(): SqliteHandle {
  if (!handle) {
    throw new Error('The database is not open.');
  }
  return handle;
}

async function answer(request: SqliteWorkerRequest): Promise<unknown> {
  switch (request.op) {
    case 'init': {
      handle?.close();
      handle = undefined;
      const opened = await openSqliteDatabase(request.bytes);
      if ('error' in opened) {
        throw new Error(opened.error.message);
      }
      handle = opened;
      return undefined;
    }
    case 'run':
      return sqliteRunQuery(open(), request.sql, request.maxRows, { resultSeq: request.resultSeq });
    case 'stats':
      return sqliteResultStats(open(), request.result);
    case 'filter':
      return sqliteResultFilter(open(), request.result, request.specs, request.maxRows, request.sort);
    case 'drop':
      sqliteDropResult(open(), request.seq);
      return undefined;
    case 'catalog':
      return sqliteCatalog(open());
  }
}

if (parentPort) {
  const port = parentPort;
  port.on('message', (request: SqliteWorkerRequest) => {
    answer(request).then(
      (value): void => port.postMessage({ id: request.id, ok: true, value } satisfies SqliteWorkerResponse),
      (err): void => port.postMessage({ id: request.id, ok: false, error: errorMessage(err) } satisfies SqliteWorkerResponse)
    );
  });
}
