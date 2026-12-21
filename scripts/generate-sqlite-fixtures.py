#!/usr/bin/env python3
"""
Regenerates the binary .db fixtures under test/fixtures/.

SQLite files are binary and can't be hand-authored like the CSV fixtures,
so this script exists to make them reproducible instead of opaque committed
binaries. Uses only Python's stdlib sqlite3 module -- unlike the Parquet
fixture script, no extra `pip install` is needed. Run from the repo root:

    python3 scripts/generate-sqlite-fixtures.py
"""

import os
import sqlite3
import shutil
import sys
import tempfile

FIXTURES_DIR = os.path.join(os.path.dirname(__file__), '..', 'test', 'fixtures')


def write(name, build):
    path = os.path.join(FIXTURES_DIR, name)
    if os.path.exists(path):
        os.remove(path)
    conn = sqlite3.connect(path)
    try:
        build(conn)
        conn.commit()
    finally:
        conn.close()
    print(f'wrote {path}')


def build_fidelity(conn):
    # fidelity.db -- values a viewer can get wrong: NULL next to '', whitespace
    # and control characters, integers past 2^53, whole REALs, blobs. The golden
    # texts in test/unit/fidelity.test.ts are SQLite's own `CAST(x AS TEXT)`
    # (BLOBs: `quote(x)`). Write only this one with:
    #
    #     python3 scripts/generate-sqlite-fixtures.py fidelity
    conn.execute('CREATE TABLE values_table (id INTEGER, txt TEXT, big INTEGER, r REAL, bin BLOB)')
    conn.executemany(
        'INSERT INTO values_table VALUES (?, ?, ?, ?, ?)',
        [
            (1, 'plain', 9007199254740993, 1.0, bytes([0x00, 0xFF, 0x41])),
            (2, '', -9223372036854775808, 0.1, b''),
            (3, None, None, 1e300, None),
            (4, '  pad  ', 9223372036854775807, -0.5, None),
            (5, 'line1\nline2\ttab', None, 123456789.125, None),
        ],
    )


def build_erd(conn):
    """Foreign keys for the ER diagram: every shape `PRAGMA foreign_key_list` can report."""
    conn.executescript('''
        CREATE TABLE customers (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            referred_by INTEGER REFERENCES customers(id)      -- self-reference
        );
        CREATE TABLE products (
            sku TEXT, region TEXT, price REAL,
            PRIMARY KEY (sku, region)
        ) WITHOUT ROWID;
        CREATE TABLE orders (
            id INTEGER PRIMARY KEY,
            customer_id INTEGER NOT NULL REFERENCES customers,   -- `to` omitted: the parent's primary key
            coupon_id INTEGER REFERENCES coupons(id),            -- parent table does not exist
            placed TEXT
        );
        CREATE TABLE order_lines (
            order_id INTEGER NOT NULL REFERENCES orders(id),
            sku TEXT NOT NULL, region TEXT NOT NULL, qty INTEGER,
            FOREIGN KEY (sku, region) REFERENCES products(sku, region)   -- composite key
        );
        CREATE TABLE "Odd ""name"" 表" (
            "id col" INTEGER PRIMARY KEY,
            customer INTEGER REFERENCES CUSTOMERS(id)          -- parent spelled in another case
        );
        CREATE TABLE lonely (note TEXT);
        CREATE VIEW big_orders AS SELECT * FROM orders;
    ''')
    wide = ', '.join(f'col_{i:02d} INTEGER' for i in range(1, 31))
    conn.execute(f'CREATE TABLE wide (id INTEGER PRIMARY KEY, {wide})')
    conn.execute("INSERT INTO customers VALUES (1, 'Acme', NULL), (2, 'Globex', 1)")


def write_wal_fixtures():
    # wal.db + wal.db-wal -- a database in WAL mode stopped before its last checkpoint, as
    # an app killed mid-run leaves it. wal.db alone holds one table and 2 rows (what the
    # last checkpoint folded in); wal.db-wal holds the rest: 3 more rows, an UPDATE of row 1
    # (so the newest frame of a page must win), a second table, and one DELETE. wal-only.db
    # is a 0-byte main file next to a log holding everything (a database whose first
    # transactions were never checkpointed). Python checkpoints and removes the log when the
    # connection closes, so the files are copied while it is still open. Write only these with:
    #
    #     python3 scripts/generate-sqlite-fixtures.py wal
    for name, checkpoint_first in (('wal', True), ('wal-only', False)):
        with tempfile.TemporaryDirectory() as tmp:
            source = os.path.join(tmp, 'src.db')
            conn = sqlite3.connect(source, isolation_level=None)
            conn.execute('PRAGMA journal_mode=WAL')
            conn.execute('PRAGMA wal_autocheckpoint=0')
            conn.execute('BEGIN')
            conn.execute('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)')
            conn.executemany('INSERT INTO items VALUES (?, ?)', [(1, 'one'), (2, 'two')])
            conn.execute('COMMIT')
            if checkpoint_first:
                conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
            conn.execute("INSERT INTO items VALUES (3, 'three')")
            conn.execute('BEGIN')
            conn.executemany('INSERT INTO items VALUES (?, ?)', [(4, 'four'), (5, 'five')])
            conn.execute("UPDATE items SET label = 'ONE (updated)' WHERE id = 1")
            conn.execute('COMMIT')
            conn.execute('CREATE TABLE extra (k TEXT, v INTEGER)')
            conn.execute("INSERT INTO extra VALUES ('a', 1)")
            conn.execute('DELETE FROM items WHERE id = 2')
            if checkpoint_first:
                shutil.copyfile(source, os.path.join(FIXTURES_DIR, f'{name}.db'))
            else:
                open(os.path.join(FIXTURES_DIR, f'{name}.db'), 'wb').close()
            shutil.copyfile(source + '-wal', os.path.join(FIXTURES_DIR, f'{name}.db-wal'))
            conn.close()
            print(f'wrote {name}.db and {name}.db-wal')


def main():
    if len(sys.argv) > 1 and sys.argv[1] == 'fidelity':
        write('fidelity.db', build_fidelity)
        return
    if len(sys.argv) > 1 and sys.argv[1] == 'erd':
        write('erd.db', build_erd)
        return
    if len(sys.argv) > 1 and sys.argv[1] == 'wal':
        write_wal_fixtures()
        return
    # simple.db -- mixed types mirroring simple.csv/simple.parquet's shape,
    # so readSqliteTable/stringifySqliteCell get real coverage of SQLite's
    # dynamic typing (INTEGER/REAL/TEXT/BLOB).
    def build_simple(conn):
        conn.execute('CREATE TABLE people (id INTEGER, name TEXT, score REAL, active INTEGER)')
        conn.executemany(
            'INSERT INTO people VALUES (?, ?, ?, ?)',
            [
                (1, 'Alice', 9.5, 1),
                (2, 'Bob', 4.0, 0),
                (3, 'Carol', 7.25, 1),
            ],
        )
    write('simple.db', build_simple)

    # empty.db -- valid schema, zero rows (mirrors empty.parquet's intent:
    # headers must come from the schema/prepared-statement columns, not from
    # row data).
    def build_empty(conn):
        conn.execute('CREATE TABLE items (id INTEGER, label TEXT)')
    write('empty.db', build_empty)

    # multi-table.db -- two tables plus one view, to exercise the dropdown
    # and the table/view distinction in listSqliteTables.
    def build_multi_table(conn):
        conn.execute('CREATE TABLE customers (id INTEGER, name TEXT)')
        conn.executemany('INSERT INTO customers VALUES (?, ?)', [(1, 'Acme'), (2, 'Globex')])
        conn.execute('CREATE TABLE orders (id INTEGER, customer_id INTEGER, total REAL)')
        conn.executemany(
            'INSERT INTO orders VALUES (?, ?, ?)',
            [(1, 1, 19.99), (2, 1, 5.5), (3, 2, 42.0)],
        )
        conn.execute('CREATE VIEW customer_totals AS '
                      'SELECT customers.name, SUM(orders.total) AS total '
                      'FROM customers JOIN orders ON orders.customer_id = customers.id '
                      'GROUP BY customers.name')
    write('multi-table.db', build_multi_table)

    # nulls.db -- null-heavy, mirrors nulls.parquet's intent.
    def build_nulls(conn):
        conn.execute('CREATE TABLE readings (a INTEGER, b TEXT)')
        conn.executemany(
            'INSERT INTO readings VALUES (?, ?)',
            [(1, None), (None, None), (3, 'x')],
        )
    write('nulls.db', build_nulls)

    # stats.db -- one column per storage-class situation readSqliteTable's
    # column statistics care about: an INTEGER beyond 2^53 (exact min/max
    # text), REAL, TEXT, a column mixing INTEGER/TEXT/REAL, a BLOB, an
    # all-NULL column, and an identifier needing quote-doubling. Plus a
    # zero-row table and a view, which take the same stats path.
    def build_stats(conn):
        conn.execute(
            'CREATE TABLE mixed (id INTEGER, big INTEGER, ratio REAL, label TEXT, '
            'mixedcol, payload BLOB, all_null TEXT, "odd ""name""" INTEGER)'
        )
        conn.executemany(
            'INSERT INTO mixed VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                (1, 9007199254740993, 1.5, 'b', 1, b'\x00\xff', None, 10),
                (2, 1, 2.5, 'a', 'x', b'\x00\xff', None, 20),
                (3, None, None, None, 2.5, None, None, 30),
                (4, 3, 4.0, 'c', None, b'\x01', None, 40),
                (5, 4, 10.0, 'a', 'x', None, None, 50),
            ],
        )
        conn.execute('CREATE TABLE empty_table (a INTEGER, b TEXT)')
        conn.execute('CREATE VIEW label_counts AS SELECT label, COUNT(*) AS n FROM mixed GROUP BY label')
    write('stats.db', build_stats)

    # filter.db -- the shared "filter parity" table (same logical rows as
    # filter.csv/.parquet/.xlsx/.duckdb; test/unit/filterParity.test.ts asserts
    # every format filters it identically), plus a view with duplicate column
    # names (the filter query must not trip on them). `d`/`ts` are declared
    # DATE/TIMESTAMP but hold ISO text, which is how SQLite stores dates.
    def build_filter(conn):
        conn.execute('CREATE TABLE items (id INTEGER, name TEXT, city TEXT, qty INTEGER, price REAL, day TEXT, d DATE, ts TIMESTAMP)')
        conn.executemany(
            'INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                (1, 'Alice', 'Rome', 10, 9.5, '2024-01-15', '2024-01-01', '2024-01-01 10:30:00'),
                (2, 'bob', 'Paris', 9, 120.25, '2023-12-31', '2023-12-31', '2023-12-31 23:59:59'),
                (3, '\u00c9mile', 'Oslo', 100, 7.75, '2024-03-01', '2024-01-02', '2024-01-02 00:00:00'),
                (4, 'CAROL', 'rome', None, 1000.5, '2024-03-01', '2024-01-01', '2024-01-01 00:00:00'),
                (5, 'Dave', None, 5, None, None, None, None),
                (6, 'Zo\u00eb', 'Lima', 20, 45.5, '2022-07-04', '2022-07-04', '2022-07-04 12:00:00'),
                (7, 'Smith, Jo', 'New York', 1, 0.5, '2024-12-31', '2024-12-31', '2024-12-31 23:59:59'),
            ],
        )
        conn.execute('CREATE VIEW dup_names AS SELECT id AS x, name AS x FROM items')
    write('filter.db', build_filter)

    # no-tables.db -- a valid SQLite database (correct header, openable)
    # with zero tables/views. Distinct from a 0-byte file: this exercises
    # parseSqlite's "opened fine, nothing to show" branch specifically.
    def build_no_tables(conn):
        # sqlite3.connect() alone doesn't write the SQLite header to disk
        # until something is actually persisted, so force a page write by
        # creating and dropping a table -- final state is a valid, openable
        # database with zero rows in sqlite_master.
        conn.execute('CREATE TABLE tmp (x)')
        conn.execute('DROP TABLE tmp')
    write('no-tables.db', build_no_tables)
    write('erd.db', build_erd)

    # corrupt.db -- not a SQLite file at all, to exercise the magic-byte
    # sniff in openSqliteDatabase.
    corrupt_path = os.path.join(FIXTURES_DIR, 'corrupt.db')
    with open(corrupt_path, 'wb') as f:
        f.write(b'this is not a valid sqlite database')
    print(f'wrote {corrupt_path}')


if __name__ == '__main__':
    main()
