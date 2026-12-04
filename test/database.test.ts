import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { copyDatabase } from '../server/database/copy.ts';
import { PostgresDatabase, numberPlaceholders } from '../server/database/postgres.ts';
import { SqliteDatabase } from '../server/database/sqlite.ts';
import { isUniqueViolation, type Database } from '../server/database/types.ts';
import { APP_TABLES, LATEST_VERSION, MigrationError, getSchemaVersion, migrate } from '../server/migrations.ts';

/**
 * The database layer itself: both adapters, the PostgreSQL schema against
 * SQLite's, and copying an install from one to the other. PostgreSQL is PGlite
 * (in-process, WebAssembly) reached through the real driver.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bambu-controller-database-'));
let pglite: PGlite;
let server: PGLiteSocketServer;
let port = 0;

/**
 * An empty PostgreSQL database: PGlite serves a single database, so the tests
 * share one pool and each starts from an empty schema. `close` is left to the
 * end of the file.
 */
let shared: PostgresDatabase;
async function postgres(): Promise<Database> {
  await shared.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  return {
    dialect: shared.dialect,
    description: shared.description,
    get: shared.get,
    all: shared.all,
    run: shared.run,
    exec: shared.exec,
    transaction: (fn) => shared.transaction(fn),
    close: async () => {},
  };
}
const sqlite = (name: string) => new SqliteDatabase(path.join(dir, `${name}.db`));

before(async () => {
  pglite = await PGlite.create();
  // pg drops a client after a failed query and reconnects while the old
  // socket is still closing: the default of one connection would refuse it.
  server = new PGLiteSocketServer({ db: pglite, maxConnections: 4, host: '127.0.0.1', port: 0 });
  await server.start();
  port = Number(server.getServerConn().split(':').at(-1));
  shared = new PostgresDatabase({ host: '127.0.0.1', port, database: 'postgres', user: 'postgres', password: null, ssl: null, poolSize: 1 }, () => {});
});

after(async () => {
  await shared.close();
  await server.stop();
  await pglite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('PostgreSQL placeholders', () => {
  it('numbers ? outside strings, quoted names and comments', () => {
    assert.equal(numberPlaceholders('SELECT ? , ?'), 'SELECT $1 , $2');
    assert.equal(numberPlaceholders(`SELECT '?' AS "a?", ? -- what?\n, ?`), `SELECT '?' AS "a?", $1 -- what?\n, $2`);
    assert.equal(numberPlaceholders(`SELECT 'it''s ?', ?`), `SELECT 'it''s ?', $1`);
  });
});

describe('unique violations', () => {
  it('are recognised from both databases', async () => {
    for (const open of [() => Promise.resolve(sqlite('unique')), postgres]) {
      const db = await open();
      await db.exec('CREATE TABLE t (name TEXT UNIQUE)');
      await db.run('INSERT INTO t (name) VALUES (?)', 'a');
      await assert.rejects(db.run('INSERT INTO t (name) VALUES (?)', 'a'), (err) => isUniqueViolation(err));
      assert.equal(isUniqueViolation(new Error('something else')), false);
      await db.close();
    }
  });
});

describe('both adapters', () => {
  for (const kind of ['sqlite', 'postgres'] as const) {
    const open = () => (kind === 'sqlite' ? Promise.resolve(sqlite(`adapter-${Date.now()}`)) : postgres());

    it(`${kind}: returns numbers for big integers, counts and sums, and 1 / 0 for booleans`, async () => {
      const db = await open();
      await db.exec('CREATE TABLE t (id BIGINT, at BIGINT)');
      await db.run('INSERT INTO t (id, at) VALUES (?, ?), (?, ?)', 1, 1_700_000_000_000, 2, 1_700_000_000_001);
      const row = await db.get<Record<string, unknown>>(
        'SELECT COUNT(*) AS n, SUM(at) AS total, MAX(at) AS last, EXISTS (SELECT 1 FROM t WHERE id = 2) AS has_two, 1 = 2 AS nope FROM t',
      );
      assert.deepEqual({ ...row }, { n: 2, total: 3_400_000_000_001, last: 1_700_000_000_001, has_two: 1, nope: 0 });
      assert.equal(await db.run('UPDATE t SET at = at + 1'), 2);
      assert.equal(await db.get('SELECT 1 FROM t WHERE id = ?', 3), undefined);
      await db.close();
    });

    it(`${kind}: a transaction commits, or rolls back when it throws`, async () => {
      const db = await open();
      await db.exec('CREATE TABLE t (v TEXT)');
      await db.transaction(async (tx) => void (await tx.run("INSERT INTO t VALUES ('kept')")));
      await assert.rejects(
        db.transaction(async (tx) => {
          await tx.run("INSERT INTO t VALUES ('dropped')");
          throw new Error('boom');
        }),
        /boom/,
      );
      assert.deepEqual((await db.all<{ v: string }>('SELECT v FROM t')).map((r) => r.v), ['kept']);
      await db.close();
    });
  }

  it('sqlite: queries from outside wait for an open transaction instead of landing in it', async () => {
    const db = sqlite('isolation');
    await db.exec('CREATE TABLE t (v TEXT)');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const tx = db.transaction(async (t) => {
      await t.run("INSERT INTO t VALUES ('inside')");
      await gate;
      throw new Error('rolled back');
    });
    const outside = db.run("INSERT INTO t VALUES ('outside')");
    release();
    await assert.rejects(tx, /rolled back/);
    await outside;
    assert.deepEqual((await db.all<{ v: string }>('SELECT v FROM t')).map((r) => r.v), ['outside']);
    await db.close();
  });
});

describe('PostgreSQL schema', () => {
  it('has the same tables and columns as SQLite after every migration', async () => {
    const lite = sqlite('schema');
    const pg = await postgres();
    assert.equal(await migrate(lite), LATEST_VERSION);
    assert.equal(await migrate(pg), LATEST_VERSION);
    assert.equal(await getSchemaVersion(pg, 'postgres'), LATEST_VERSION);

    for (const table of APP_TABLES) {
      const liteColumns = await lite.all<{ name: string; notnull: number; pk: number; dflt_value: string | null }>(`PRAGMA table_info(${table})`);
      const pgColumns = await pg.all<{ name: string; nullable: string; dflt: string | null }>(
        `SELECT column_name AS name, is_nullable AS nullable, column_default AS dflt
         FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position`,
        table,
      );
      assert.deepEqual(
        pgColumns.map((c) => c.name).sort(),
        liteColumns.map((c) => c.name).sort(),
        `columns of ${table}`,
      );
      for (const lc of liteColumns) {
        const pc = pgColumns.find((c) => c.name === lc.name)!;
        // SQLite's INTEGER PRIMARY KEY may be NULL in the declaration but never is.
        const liteRequired = lc.notnull === 1 || lc.pk > 0;
        assert.equal(pc.nullable === 'NO', liteRequired, `${table}.${lc.name} NOT NULL`);
        // Same defaults (identity columns have none to compare).
        if (lc.dflt_value !== null) assert.ok(pc.dflt?.startsWith(lc.dflt_value), `${table}.${lc.name} default ${lc.dflt_value}, got ${pc.dflt}`);
      }
    }
    // Usernames and emails are unique whatever their case, as with SQLite's NOCASE.
    await pg.run(`INSERT INTO users (username, password_hash, created_at, email) VALUES ('Alice', 'x', 0, 'A@x.org')`);
    await assert.rejects(pg.run(`INSERT INTO users (username, password_hash, created_at) VALUES ('alice', 'x', 0)`), isUniqueViolation);
    await assert.rejects(pg.run(`INSERT INTO users (username, password_hash, created_at, email) VALUES ('bob', 'x', 0, 'a@X.org')`), isUniqueViolation);
    await lite.close();
    await pg.close();
  });

  it('is only created in an empty database', async () => {
    const pg = await postgres();
    await pg.exec('CREATE TABLE users (id INTEGER)');
    await assert.rejects(migrate(pg), (err) => err instanceof MigrationError && /point DATABASE_URL at an empty database/.test(err.message));
    await pg.close();
  });
});

describe('copying an install', () => {
  async function seed(db: Database) {
    await db.run(`INSERT INTO users (id, username, password_hash, role, created_at, email) VALUES (3, 'admin', 'h', 'admin', 1, 'a@x.org')`);
    await db.run(`INSERT INTO printers (id, name, model, serial, ip, access_code, created_at) VALUES (5, 'P', 'P1S', 'S5', '10.0.0.5', 'enc:v1:x', 2)`);
    await db.run(`INSERT INTO print_jobs (printer_id, printer_name, status, started_at, updated_at) VALUES (5, 'P', 'finished', 3, 4)`);
    await db.run(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('t', 3, 9999999999999)`);
    await db.run(`INSERT INTO recovery_codes (user_id, code_hash) VALUES (3, 'c1'), (3, 'c2')`);
    await db.run(`INSERT INTO app_settings (key, value) VALUES ('require_2fa', '"admins"')`);
  }
  const dump = async (db: Database) => {
    const out: Record<string, unknown[]> = {};
    for (const table of APP_TABLES) out[table] = (await db.all(`SELECT * FROM ${table} ORDER BY 1, 2`)).map((r) => ({ ...r }));
    return out;
  };

  it('moves every row from SQLite to PostgreSQL and back, and new ids continue after the copied ones', async () => {
    const from = sqlite('copy-from');
    const pg = await postgres();
    const back = sqlite('copy-back');
    for (const db of [from, pg, back]) await migrate(db);
    await seed(from);

    const { rows } = await copyDatabase(from, pg);
    assert.equal(rows.users, 1);
    assert.equal(rows.recovery_codes, 2);
    assert.deepEqual(await dump(pg), await dump(from));
    const next = await pg.get<{ id: number }>(`INSERT INTO users (username, password_hash, created_at) VALUES ('new', 'h', 5) RETURNING id`);
    assert.equal(next!.id, 4);
    await pg.run(`DELETE FROM users WHERE username = 'new'`);

    await copyDatabase(pg, back);
    assert.deepEqual(await dump(back), await dump(from));
    for (const db of [from, pg, back]) await db.close();
  });

  it('refuses a target that already has data, or another schema version', async () => {
    const from = sqlite('copy-full-from');
    const to = sqlite('copy-full-to');
    await migrate(from);
    await migrate(to);
    await seed(to);
    await assert.rejects(copyDatabase(from, to), /not empty \(users has rows\)/);
    const old = sqlite('copy-old');
    await migrate(old, {}, (await import('../server/migrations.ts')).migrations.filter((m) => m.version <= 3));
    await assert.rejects(copyDatabase(old, from), /different schema versions/);
    for (const db of [from, to, old]) await db.close();
  });
});
