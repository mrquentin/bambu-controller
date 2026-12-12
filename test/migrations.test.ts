import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SqliteDatabase } from '../server/database/sqlite.ts';
import { LATEST_VERSION, MigrationError, migrate as migrateDb, migrations, type MigrateOptions, type Migration } from '../server/migrations.ts';

/** The migrations run through the app's database interface, on a connection the test also inspects directly. */
const migrate = (db: DatabaseSync, options: MigrateOptions = {}, list: readonly Migration[] = migrations) =>
  migrateDb(new SqliteDatabase(db), options, list);
const getUserVersion = (db: DatabaseSync) => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);

/** Version 1 only: what the pre-versioning releases are compared with. */
const BASELINE = migrations.filter((m) => m.version === 1);

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bambu-controller-migrations-'));
  const dbPath = path.join(dir, 'bambu-controller.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  return { dir, dbPath, db };
}

/** Everything that defines the schema, independent of how the SQL was written. */
function schemaOf(db: DatabaseSync) {
  const tables = (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as {
      name: string;
    }[]
  ).map((t) => t.name);
  return Object.fromEntries(
    tables.map((t) => [
      t,
      {
        columns: db.prepare(`PRAGMA table_info(${t})`).all(),
        indexes: (db.prepare(`PRAGMA index_list(${t})`).all() as { name: string; unique: number }[])
          .map((i) => ({ ...i, columns: db.prepare(`PRAGMA index_info(${i.name})`).all() }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        foreignKeys: db.prepare(`PRAGMA foreign_key_list(${t})`).all(),
      },
    ]),
  );
}

// The oldest released schema (first commit): no tls_verify, sessions without
// the metadata columns, no print history and no push subscriptions.
const OLDEST_SCHEMA = `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT    NOT NULL,
    created_at    INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT    PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE printers (
    id          INTEGER PRIMARY KEY,
    name        TEXT    NOT NULL,
    model       TEXT    NOT NULL,
    serial      TEXT    NOT NULL UNIQUE,
    ip          TEXT    NOT NULL,
    access_code TEXT    NOT NULL,
    camera      TEXT    NOT NULL DEFAULT 'auto',
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE audit_log (
    id       INTEGER PRIMARY KEY,
    at       INTEGER NOT NULL,
    user_id  INTEGER,
    username TEXT,
    ip       TEXT,
    action   TEXT    NOT NULL,
    outcome  TEXT    NOT NULL DEFAULT 'success',
    detail   TEXT
  );
  CREATE INDEX audit_log_at ON audit_log(at);
`;

// What the last pre-versioning release produced on a fresh install: the
// statements of the former db.ts, in order (tables, then the additive ALTERs).
const LAST_UNVERSIONED_SCHEMA = `
  ${OLDEST_SCHEMA}
  ALTER TABLE printers ADD COLUMN tls_verify INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN ip TEXT;
  ALTER TABLE sessions ADD COLUMN user_agent TEXT;
  CREATE TABLE print_jobs (
    id                INTEGER PRIMARY KEY,
    printer_id        INTEGER REFERENCES printers(id) ON DELETE SET NULL,
    printer_name      TEXT    NOT NULL,
    task              TEXT,
    gcode_file        TEXT,
    status            TEXT    NOT NULL,
    started_at        INTEGER NOT NULL,
    ended_at          INTEGER,
    updated_at        INTEGER NOT NULL,
    observed_midway   INTEGER NOT NULL DEFAULT 0,
    total_layers      INTEGER,
    last_layer        INTEGER,
    last_percent      INTEGER,
    remaining_minutes INTEGER,
    print_error       INTEGER,
    paused_ms         INTEGER NOT NULL DEFAULT 0,
    paused_at         INTEGER
  );
  CREATE INDEX print_jobs_printer ON print_jobs(printer_id, started_at);
  CREATE INDEX print_jobs_started ON print_jobs(started_at);
  CREATE TABLE push_subscriptions (
    id              INTEGER PRIMARY KEY,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint        TEXT    NOT NULL UNIQUE,
    p256dh          TEXT    NOT NULL,
    auth            TEXT    NOT NULL,
    user_agent      TEXT,
    on_started      INTEGER NOT NULL DEFAULT 0,
    on_finished     INTEGER NOT NULL DEFAULT 1,
    on_failed       INTEGER NOT NULL DEFAULT 1,
    on_paused       INTEGER NOT NULL DEFAULT 1,
    on_hms          INTEGER NOT NULL DEFAULT 1,
    created_at      INTEGER NOT NULL,
    last_success_at INTEGER
  );
  CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
`;

test('a fresh database ends at the latest version', async () => {
  const { dir, dbPath, db } = tempDb();
  assert.equal(await migrate(db, { dbPath }), LATEST_VERSION);
  assert.equal(getUserVersion(db), LATEST_VERSION);
  // Nothing to protect on a fresh install.
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.bak-v')), []);
});

test('the baseline migration on a fresh database gives the pre-versioning schema', async () => {
  const { db } = tempDb();
  assert.equal(await migrate(db, {}, BASELINE), 1);

  const reference = new DatabaseSync(':memory:');
  reference.exec(LAST_UNVERSIONED_SCHEMA);
  assert.deepEqual(schemaOf(db), schemaOf(reference));
  assert.deepEqual(Object.keys(schemaOf(db)), [
    'audit_log',
    'print_jobs',
    'printers',
    'push_subscriptions',
    'sessions',
    'users',
  ]);
});

test('running the migrations again is a no-op', async () => {
  const { dbPath, db } = tempDb();
  await migrate(db, { dbPath });
  const before = schemaOf(db);
  assert.equal(await migrate(db, { dbPath }), LATEST_VERSION);
  assert.deepEqual(schemaOf(db), before);
});

test('a database from the oldest release is upgraded in place and keeps its rows', async () => {
  const { dir, dbPath, db } = tempDb();
  db.exec(OLDEST_SCHEMA);
  db.prepare(`INSERT INTO users (id, username, password_hash, created_at) VALUES (1, 'admin', 'hash', 100)`).run();
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('tok', 1, 999)`).run();
  db.prepare(
    `INSERT INTO printers (id, name, model, serial, ip, access_code, camera, created_at)
     VALUES (1, 'X1C', 'X1C', '00M00A000000000', '192.0.2.10', 'enc:code', 'auto', 200)`,
  ).run();
  db.prepare(`INSERT INTO audit_log (at, user_id, username, ip, action) VALUES (300, 1, 'admin', '192.0.2.1', 'login')`).run();
  assert.equal(getUserVersion(db), 0);

  assert.equal(await migrate(db, { dbPath }, BASELINE), 1);

  const reference = new DatabaseSync(':memory:');
  reference.exec(LAST_UNVERSIONED_SCHEMA);
  assert.deepEqual(schemaOf(db), schemaOf(reference));

  assert.deepEqual({ ...db.prepare('SELECT * FROM users').get() }, {
    id: 1,
    username: 'admin',
    password_hash: 'hash',
    created_at: 100,
  });
  assert.deepEqual({ ...db.prepare('SELECT * FROM sessions').get() }, {
    token_hash: 'tok',
    user_id: 1,
    expires_at: 999,
    created_at: 0,
    last_seen_at: 0,
    ip: null,
    user_agent: null,
  });
  const printer = db.prepare('SELECT serial, access_code, tls_verify FROM printers').get();
  assert.deepEqual({ ...printer }, { serial: '00M00A000000000', access_code: 'enc:code', tls_verify: 1 });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n, 1);

  // The new tables are usable, including their foreign keys to old rows.
  db.prepare(
    `INSERT INTO print_jobs (printer_id, printer_name, status, started_at, updated_at) VALUES (1, 'X1C', 'running', 1, 1)`,
  ).run();
  db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (1, 'https://p', 'k', 'a', 1)`).run();

  // A backup of the pre-migration database was taken, owner-only, with the rows.
  const backups = fs.readdirSync(dir).filter((f) => f.includes('.bak-v'));
  assert.deepEqual(backups, ['bambu-controller.db.bak-v0']);
  const backupPath = path.join(dir, backups[0]!);
  if (process.platform !== 'win32') assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
  const copy = new DatabaseSync(backupPath, { readOnly: true });
  assert.equal(getUserVersion(copy), 0);
  assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM printers').get() as { n: number }).n, 1);
  copy.close();
});

test('a database from the last pre-versioning release is stamped without changes', async () => {
  const { db } = tempDb();
  db.exec(LAST_UNVERSIONED_SCHEMA);
  const before = schemaOf(db);
  assert.equal(await migrate(db, {}, BASELINE), 1);
  assert.deepEqual(schemaOf(db), before);
});

test('version 2: existing users become admins, account links are constrained', async () => {
  const { db } = tempDb();
  await migrate(db, {}, BASELINE);
  db.prepare(`INSERT INTO users (id, username, password_hash, created_at) VALUES (1, 'admin', 'hash', 100)`).run();
  db.prepare(`INSERT INTO users (id, username, password_hash, created_at) VALUES (2, 'bob', 'hash', 200)`).run();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 2)), 2);

  assert.deepEqual(
    db.prepare('SELECT username, role FROM users ORDER BY id').all().map((r) => ({ ...r })),
    [
      { username: 'admin', role: 'admin' },
      { username: 'bob', role: 'admin' },
    ],
  );
  assert.throws(() => db.prepare(`UPDATE users SET role = 'root' WHERE id = 2`).run(), /CHECK constraint/);

  const insert = db.prepare(
    'INSERT INTO account_links (token_hash, kind, role, user_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, 1, 0, 1)',
  );
  insert.run('a', 'invite', 'viewer', null);
  insert.run('b', 'reset', null, 2);
  assert.throws(() => insert.run('c', 'invite', null, null), /CHECK constraint/);
  assert.throws(() => insert.run('d', 'reset', 'admin', 2), /CHECK constraint/);
  // A user's pending reset goes with the user; their invitations stay, without an author.
  db.prepare('DELETE FROM users WHERE id = 1').run();
  assert.deepEqual({ ...db.prepare('SELECT created_by FROM account_links WHERE token_hash = ?').get('a') }, { created_by: null });
  db.prepare('DELETE FROM users WHERE id = 2').run();
  assert.equal(db.prepare('SELECT 1 FROM account_links WHERE token_hash = ?').get('b'), undefined);
});

test('version 4: API tokens are constrained and go with their owner', async () => {
  const { db } = tempDb();
  await migrate(db, {}, migrations.filter((m) => m.version <= 3));
  db.prepare(`INSERT INTO users (id, username, password_hash, role, created_at) VALUES (1, 'admin', 'hash', 'admin', 100)`).run();
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('tok', 1, 999)`).run();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 4)), 4);

  // Existing rows are untouched.
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1);

  const insert = db.prepare(
    'INSERT INTO api_tokens (user_id, name, token_hash, hint, role, created_at, expires_at) VALUES (1, ?, ?, ?, ?, 0, ?)',
  );
  insert.run('ha', 'h1', 'bc_abcd', 'viewer', null);
  insert.run('script', 'h2', 'bc_efgh', 'admin', 1000);
  assert.throws(() => insert.run('bad', 'h3', 'bc_x', 'root', null), /CHECK constraint/);
  assert.throws(() => insert.run('dup', 'h1', 'bc_x', 'viewer', null), /UNIQUE constraint/);
  assert.throws(
    () => db.prepare(`INSERT INTO api_tokens (user_id, name, token_hash, hint, role, created_at) VALUES (9, 'x', 'h4', 'h', 'viewer', 0)`).run(),
    /FOREIGN KEY constraint/,
  );
  db.prepare('DELETE FROM users WHERE id = 1').run();
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM api_tokens').get() as { n: number }).n, 0);
});

test('version 5: two-factor columns start off, codes and challenges go with their user', async () => {
  const { db } = tempDb();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 3)), 3);
  db.prepare(`INSERT INTO users (id, username, password_hash, created_at) VALUES (1, 'admin', 'hash', 100)`).run();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 5)), 5);

  assert.deepEqual(
    { ...db.prepare('SELECT totp_secret, totp_pending_secret, totp_last_step, totp_enabled_at FROM users WHERE id = 1').get() },
    { totp_secret: null, totp_pending_secret: null, totp_last_step: null, totp_enabled_at: null },
  );
  db.prepare(`INSERT INTO recovery_codes (user_id, code_hash) VALUES (1, 'h1'), (1, 'h2')`).run();
  assert.throws(() => db.prepare(`INSERT INTO recovery_codes (user_id, code_hash) VALUES (1, 'h1')`).run(), /UNIQUE/);
  db.prepare(`INSERT INTO login_challenges (token_hash, user_id, created_at, expires_at) VALUES ('t', 1, 0, 1)`).run();
  db.exec('PRAGMA foreign_keys = ON');
  db.prepare('DELETE FROM users WHERE id = 1').run();
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM recovery_codes').get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM login_challenges').get() as { n: number }).n, 0);
});

test('version 6: sessions get a sign-in method; passkeys, OIDC links and their pending steps go with their user', async () => {
  const { db } = tempDb();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 5)), 5);
  db.prepare(`INSERT INTO users (id, username, password_hash, created_at) VALUES (1, 'admin', 'hash', 100)`).run();
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('tok', 1, 999)`).run();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 6)), 6);

  assert.deepEqual({ ...db.prepare('SELECT method FROM sessions').get() }, { method: 'password' });
  assert.deepEqual({ ...db.prepare('SELECT webauthn_id FROM users').get() }, { webauthn_id: null });
  db.prepare(`INSERT INTO users (id, username, password_hash, created_at, webauthn_id) VALUES (2, 'bob', 'hash', 100, 'h')`).run();
  assert.throws(() => db.prepare(`UPDATE users SET webauthn_id = 'h' WHERE id = 1`).run(), /UNIQUE/);

  const passkey = db.prepare(
    `INSERT INTO passkeys (user_id, credential_id, public_key, algorithm, rp_id, name, created_at) VALUES (1, ?, 'k', -7, 'localhost', 'Phone', 0)`,
  );
  passkey.run('c1');
  assert.throws(() => passkey.run('c1'), /UNIQUE/);
  db.prepare(`INSERT INTO oidc_identities (user_id, issuer, subject, created_at) VALUES (1, 'https://idp', 's1', 0)`).run();
  assert.throws(() => db.prepare(`INSERT INTO oidc_identities (user_id, issuer, subject, created_at) VALUES (2, 'https://idp', 's1', 0)`).run(), /UNIQUE/);
  db.prepare(`INSERT INTO webauthn_challenges (challenge, purpose, user_id, rp_id, origin, created_at, expires_at) VALUES ('c', 'register', 1, 'localhost', 'http://localhost', 0, 1)`).run();
  assert.throws(
    () => db.prepare(`INSERT INTO webauthn_challenges (challenge, purpose, rp_id, origin, created_at, expires_at) VALUES ('d', 'other', 'x', 'y', 0, 1)`).run(),
    /CHECK/,
  );
  const state = db.prepare(`INSERT INTO oidc_states (state_hash, mode, user_id, nonce, verifier, created_at, expires_at) VALUES (?, ?, ?, 'n', 'v', 0, 1)`);
  state.run('s1', 'link', 1);
  state.run('s2', 'login', null);
  assert.throws(() => state.run('s3', 'link', null), /CHECK/);
  assert.throws(() => state.run('s4', 'login', 1), /CHECK/);
  db.prepare(`INSERT INTO app_settings (key, value) VALUES ('require_2fa', '"admin"')`).run();

  db.exec('PRAGMA foreign_keys = ON');
  db.prepare('DELETE FROM users WHERE id = 1').run();
  for (const table of ['passkeys', 'oidc_identities', 'webauthn_challenges']) {
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
  }
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM oidc_states').get() as { n: number }).n, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM app_settings').get() as { n: number }).n, 1);
});

test('version 8: spools and job filaments; existing jobs and printers gain empty usage and cost columns', async () => {
  const { db } = tempDb();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 7)), 7);
  db.prepare(`INSERT INTO printers (id, name, model, serial, ip, access_code, created_at) VALUES (1, 'P1S', 'P1S', 'S1', '1.2.3.4', 'x', 0)`).run();
  db.prepare(`INSERT INTO print_jobs (id, printer_id, printer_name, task, status, started_at, updated_at) VALUES (1, 1, 'P1S', 'Benchy', 'finished', 0, 0)`).run();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 8)), 8);

  assert.deepEqual({ ...db.prepare('SELECT power_w FROM printers').get() }, { power_w: null });
  assert.deepEqual(
    { ...db.prepare('SELECT file_path, plate, estimated_s, used_g, filament_cost, energy_kwh, energy_cost, timelapse FROM print_jobs').get() },
    { file_path: null, plate: null, estimated_s: null, used_g: null, filament_cost: null, energy_kwh: null, energy_cost: null, timelapse: null },
  );
  const spool = db.prepare(`INSERT INTO spools (material, color, weight_g, remaining_g, printer_id, tray, tag_uid, created_at) VALUES ('PLA', '#000000', 1000, 812.5, 1, 0, ?, 0) RETURNING id`);
  const { id } = spool.get('AA') as { id: number };
  assert.throws(() => spool.get('AA'), /UNIQUE/);
  db.prepare(`INSERT INTO job_filaments (job_id, slot, planned_g, spool_id) VALUES (1, 1, 12.5, ?)`).run(id);
  assert.throws(() => db.prepare(`INSERT INTO job_filaments (job_id, slot, planned_g) VALUES (1, 1, 3)`).run(), /UNIQUE/);
  assert.deepEqual({ ...db.prepare('SELECT remaining_g FROM spools').get() }, { remaining_g: 812.5 });

  db.exec('PRAGMA foreign_keys = ON');
  // A removed printer leaves its spools unassigned; a removed spool leaves job usage without it; jobs take their usage along.
  db.prepare('DELETE FROM printers WHERE id = 1').run();
  assert.deepEqual({ ...db.prepare('SELECT printer_id FROM spools').get() }, { printer_id: null });
  db.prepare('DELETE FROM spools').run();
  assert.deepEqual({ ...db.prepare('SELECT spool_id FROM job_filaments').get() }, { spool_id: null });
  db.prepare('DELETE FROM print_jobs').run();
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM job_filaments').get() as { n: number }).n, 0);
});

test('version 9: no account starts withdrawn; accounts the proxy made (no password, no OIDC link) become proxy-managed', async () => {
  const { db } = tempDb();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 8)), 8);
  const user = db.prepare(`INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'viewer', 0)`);
  user.run(1, 'admin', 'scrypt$x');
  user.run(2, 'proxied', '!proxy');
  user.run(3, 'sso', '!proxy');
  db.prepare(`INSERT INTO oidc_identities (user_id, issuer, subject, created_at) VALUES (3, 'https://idp', 'sub-3', 0)`).run();
  assert.equal(await migrate(db, {}, migrations.filter((m) => m.version <= 9)), 9);

  assert.deepEqual(
    db.prepare('SELECT id, access_revoked_at, proxy_managed FROM users ORDER BY id').all().map((r) => ({ ...r })),
    [
      { id: 1, access_revoked_at: null, proxy_managed: 0 },
      { id: 2, access_revoked_at: null, proxy_managed: 1 },
      { id: 3, access_revoked_at: null, proxy_managed: 0 },
    ],
  );
  // New accounts default to not managed.
  user.run(4, 'new', 'scrypt$y');
  assert.deepEqual({ ...db.prepare('SELECT proxy_managed FROM users WHERE id = 4').get() }, { proxy_managed: 0 });
});

test('a database newer than the code is refused', async () => {
  const { db } = tempDb();
  await migrate(db);
  db.exec(`PRAGMA user_version = ${LATEST_VERSION + 1}`);
  await assert.rejects(migrate(db), (err: Error) => err instanceof MigrationError && /newer than this release/.test(err.message));
  assert.equal(getUserVersion(db), LATEST_VERSION + 1);
});

test('a failing migration rolls back and leaves the previous version', async () => {
  const { dir, dbPath, db } = tempDb();
  await migrate(db, { dbPath });
  db.prepare(`INSERT INTO users (username, password_hash, created_at) VALUES ('admin', 'hash', 1)`).run();
  const list: Migration[] = [
    ...migrations,
    {
      version: LATEST_VERSION + 1,
      description: 'test migration',
      sqlite: async (d) => {
        await d.exec('ALTER TABLE users ADD COLUMN extra TEXT');
        await d.exec('INSERT INTO nope VALUES (1)');
      },
    },
  ];
  await assert.rejects(migrate(db, { dbPath }, list),
    (err: Error) => err instanceof MigrationError && /test migration\) failed and was rolled back/.test(err.message),
  );
  assert.equal(getUserVersion(db), LATEST_VERSION);
  const columns = (db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(!columns.includes('extra'));
  assert.equal(db.isTransaction, false);
  // Only the newest backup is kept.
  fs.writeFileSync(path.join(dir, 'bambu-controller.db.bak-v0'), 'old');
  await assert.rejects(migrate(db, { dbPath }, list), MigrationError);
  assert.deepEqual(
    fs.readdirSync(dir).filter((f) => f.includes('.bak-v')),
    [`bambu-controller.db.bak-v${LATEST_VERSION}`],
  );
});

