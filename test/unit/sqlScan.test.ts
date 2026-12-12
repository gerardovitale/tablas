import * as assert from 'assert';
import { leadingWords } from '../../src/sqlScan';

describe('leadingWords', () => {
  it('is empty for text with only whitespace, semicolons and comments', () => {
    for (const sql of ['', '   \n', ' ; ;', '-- just a note', '/* nothing */ ;', '-- a\n/* b */\n;', '\t\r\n']) {
      assert.deepStrictEqual(leadingWords(sql), [], JSON.stringify(sql));
    }
  });

  it('reads the first word of each statement, upper-cased', () => {
    assert.deepStrictEqual(leadingWords("select 1; With x as (select 2) select * from x ;\n  copy (select 1) to 'f'"), [
      'SELECT',
      'WITH',
      'COPY',
    ]);
  });

  it('skips comments before the first word', () => {
    assert.deepStrictEqual(leadingWords('-- hi\n/* a */ explain /* b */ select 1'), ['EXPLAIN']);
  });

  it('does not split at a semicolon inside a string, a name, a comment or $$', () => {
    for (const sql of [
      'select 1 /* ; copy */',
      'select 1 -- ; copy\n',
      'select $$ ; copy $$',
      "select ';' from t",
      'select ";" from t',
      "select 'it''s; fine'",
      "select E'a\\';b'",
    ]) {
      assert.deepStrictEqual(leadingWords(sql), ['SELECT'], sql);
    }
    assert.deepStrictEqual(leadingWords("select ';' ; select 1"), ['SELECT', 'SELECT']);
  });

  it('gives an empty word to a statement that does not start with a word', () => {
    assert.deepStrictEqual(leadingWords('(select 1); "x"; \'s\'; E\'a\'; 1'), ['', '', '', '', '']);
  });

  it("finds the first word the way DuckDB's lexer does", () => {
    for (const sql of [
      "SELECT 1; \u00a0EXPORT DATABASE 'x'",
      "SELECT 1; \u3000\u2003EXPORT DATABASE 'x'",
      "SELECT 1; /* /* inner */ still a comment */ EXPORT DATABASE 'x'",
      "SELECT 1; -- note\rEXPORT DATABASE 'x'",
    ]) {
      assert.deepStrictEqual(leadingWords(sql), ['SELECT', 'EXPORT'], JSON.stringify(sql));
    }
    assert.deepStrictEqual(leadingWords('-- note\rSELECT 1'), ['SELECT']);
  });

  it('counts an unterminated block comment or string as content, so DuckDB reports it', () => {
    assert.deepStrictEqual(leadingWords('/* never closed'), ['']);
    assert.deepStrictEqual(leadingWords("'never closed"), ['']);
    assert.deepStrictEqual(leadingWords('/* /* a */ b'), ['']); // the outer comment never closes
    assert.deepStrictEqual(leadingWords('-- never closed'), []);
    // What follows an unterminated block comment is inside it.
    assert.deepStrictEqual(leadingWords('select 1; /* copy ; copy'), ['SELECT', '']);
  });

  it('is linear on a long unterminated block comment, string or run of openers', () => {
    for (const sql of ['/*'.repeat(50_000), '/* ' + 'x'.repeat(100_000), "'" + 'a'.repeat(100_000), '"'.repeat(100_000), '('.repeat(100_000)]) {
      const started = Date.now();
      leadingWords(sql);
      assert.ok(Date.now() - started < 100, 'took ' + (Date.now() - started) + ' ms');
    }
  });
});
