/**
 * The first word of each statement in a SQL text (upper-cased), in one forward
 * scan, so the host can refuse a writer before DuckDB binds it. Comments, strings,
 * quoted names, `$$..$$` and `;` are skipped the way DuckDB's lexer skips them
 * (block comments nest, `--` ends at `\n` or `\r`, Unicode spaces are blank): a
 * word this scan misses is a word the early refusal misses. DuckDB stays the
 * authority on what a statement is; this does not parse SQL.
 */

const WHITESPACE = /\s/;

// Any non-ASCII character that is not whitespace counts as a letter, so it is looked up like any word.
function isWordStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || (code >= 128 && !WHITESPACE.test(ch));
}

function isWordPart(ch: string): boolean {
  return isWordStart(ch) || (ch >= '0' && ch <= '9') || ch === '$';
}

/**
 * One entry per statement that has any content: its first word upper-cased, or `''` when it
 * starts with anything else (`(SELECT ..)`, a quoted name, an unterminated comment). An empty
 * result means there is nothing to run (only whitespace, `;` and closed comments).
 */
export function leadingWords(sql: string): string[] {
  return statementTokens(sql, 1, false).map((tokens) => tokens[0]);
}

/**
 * The first `count` tokens of each statement that has any content, scanned like `leadingWords`
 * (so a comment, string or quoted name never shows up as a token): a word is upper-cased, a quoted
 * name, a string or a `$$` body is `''`, and any other character (punctuation, a digit) is that
 * character itself (all of them `''` when `punctuation` is false), so `PRAGMA main.table_info(t)` is `PRAGMA`, `MAIN`, `.`, `TABLE_INFO`, `(` and
 * `PRAGMA query_only = 0` has `=` where the first has `.`. Used to read what a `PRAGMA` names. With
 * `stopAfter`, scanning ends once that many statements have their `count` tokens.
 */
export function statementTokens(sql: string, count: number, punctuation = true, stopAfter?: number): string[][] {
  const n = sql.length;
  const statements: string[][] = [];
  let current: string[] | undefined; // the statement being read, once it has produced a token
  const add = (token: string): void => {
    if (current === undefined) {
      current = [];
      statements.push(current);
    }
    if (current.length < count) {
      current.push(token);
    }
  };
  let i = 0;
  while (i < n) {
    // `stopAfter` statements have their tokens: the rest of the text is not scanned.
    if (stopAfter !== undefined && statements.length >= stopAfter && current !== undefined && current.length >= count) {
      break;
    }
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === ';') {
      current = undefined;
      i++;
    } else if (WHITESPACE.test(ch)) {
      i++;
    } else if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n' && sql[i] !== '\r') {
        i++;
      }
    } else if (ch === '/' && next === '*') {
      const close = endOfBlockComment(sql, i);
      if (close === -1) {
        add(''); // unterminated: DuckDB reports it, so it counts as content
      }
      i = close === -1 ? n : close;
    } else if (isWordStart(ch)) {
      let j = i + 1;
      while (j < n && isWordPart(sql[j])) {
        j++;
      }
      // `E'..'` is an escape string: the letter belongs to the string, not to a word.
      const isEscapeString = j === i + 1 && (ch === 'E' || ch === 'e') && sql[j] === "'";
      add(isEscapeString ? '' : sql.slice(i, j).toUpperCase());
      i = isEscapeString ? endOfQuoted(sql, j, true) : j;
    } else if (ch === "'" || ch === '"') {
      add('');
      i = endOfQuoted(sql, i, false);
    } else if (ch === '$' && next === '$') {
      add('');
      const close = sql.indexOf('$$', i + 2);
      i = close === -1 ? n : close + 2;
    } else {
      add(punctuation ? ch : '');
      i++;
    }
  }
  return statements;
}

/** Index just past the (nesting) block comment that opens at `start`; -1 when it never closes. */
function endOfBlockComment(sql: string, start: number): number {
  const n = sql.length;
  let depth = 1;
  let j = start + 2;
  while (j < n) {
    if (sql[j] === '*' && sql[j + 1] === '/') {
      j += 2;
      if (--depth === 0) {
        return j;
      }
    } else if (sql[j] === '/' && sql[j + 1] === '*') {
      depth++;
      j += 2;
    } else {
      j++;
    }
  }
  return -1;
}

/** Index just past the quoted run that opens at `start` (the end of the text when unterminated). */
function endOfQuoted(sql: string, start: number, backslashEscapes: boolean): number {
  const quote = sql[start];
  const n = sql.length;
  let j = start + 1;
  while (j < n) {
    const c = sql[j];
    if (backslashEscapes && c === '\\') {
      j += 2;
    } else if (c === quote) {
      if (sql[j + 1] === quote) {
        j += 2; // a doubled quote is an escaped one
      } else {
        return j + 1;
      }
    } else {
      j++;
    }
  }
  return n;
}
