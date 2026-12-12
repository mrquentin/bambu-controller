import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteDatabase } from './database/sqlite.ts';
import type { Database, Dialect, Queryable } from './database/types.ts';

/**
 * Versioned schema migrations. The version is SQLite's `PRAGMA user_version`,
 * or the schema_version table on PostgreSQL (0 on a database never migrated).
 *
 * How to add a migration:
 *   - Append a new entry at the end of `migrations` with the next version
 *     number, with both a `sqlite` and a `postgres` step. Never edit, reorder
 *     or remove an entry that has been released: existing installs have
 *     already applied it and will never run it again.
 *   - Each step runs inside a transaction together with the version bump, so
 *     a failure leaves the database exactly as it was. Avoid statements SQLite
 *     refuses inside a transaction (VACUUM, PRAGMA foreign_keys/journal_mode).
 *   - SQLite table rebuilds (the "create new, copy, drop, rename" dance) need
 *     foreign_keys checks in mind: dropping a parent table with ON DELETE
 *     CASCADE children deletes their rows.
 *   - PostgreSQL: BIGINT for every integer column (ids, millisecond
 *     timestamps, flags), and keep the same column names as SQLite.
 *   - Add a test in test/migrations.test.ts that upgrades a database from the
 *     previous version with some rows in it.
 *
 * PostgreSQL support started at version 7: its first step (POSTGRES_BASELINE)
 * creates that whole schema at once, and earlier entries have no postgres step.
 */
export interface Migration {
  version: number;
  description: string;
  sqlite?: (db: Queryable) => Promise<void>;
  postgres?: (db: Queryable) => Promise<void>;
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    description: 'baseline schema',
    // The baseline must also bring pre-versioning databases (user_version 0,
    // created by releases that used CREATE TABLE IF NOT EXISTS + additive
    // ALTERs) up to date, whatever release created them. That is why, unlike
    // every later migration, it is written to be idempotent: IF NOT EXISTS
    // everywhere and columns added only when missing. On a fresh database the
    // result is identical to what those releases produced.
    sqlite: async (db) => {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id            INTEGER PRIMARY KEY,
          username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
          password_hash TEXT    NOT NULL,
          created_at    INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
          token_hash   TEXT    PRIMARY KEY,
          user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at   INTEGER NOT NULL,
          created_at   INTEGER NOT NULL DEFAULT 0,
          last_seen_at INTEGER NOT NULL DEFAULT 0,
          ip           TEXT,
          user_agent   TEXT
        );

        CREATE TABLE IF NOT EXISTS printers (
          id          INTEGER PRIMARY KEY,
          name        TEXT    NOT NULL,
          model       TEXT    NOT NULL,
          serial      TEXT    NOT NULL UNIQUE,
          ip          TEXT    NOT NULL,
          access_code TEXT    NOT NULL,
          camera      TEXT    NOT NULL DEFAULT 'auto',
          created_at  INTEGER NOT NULL,
          tls_verify  INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS audit_log (
          id       INTEGER PRIMARY KEY,
          at       INTEGER NOT NULL,
          user_id  INTEGER,
          username TEXT,
          ip       TEXT,
          action   TEXT    NOT NULL,
          outcome  TEXT    NOT NULL DEFAULT 'success',
          detail   TEXT
        );
        CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log(at);

        -- Print history (see history.ts). Jobs outlive their printer: removing a
        -- printer only detaches its jobs (printer_id NULL) so statistics and the
        -- global history stay complete; printer_name keeps them readable.
        CREATE TABLE IF NOT EXISTS print_jobs (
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
        CREATE INDEX IF NOT EXISTS print_jobs_printer ON print_jobs(printer_id, started_at);
        CREATE INDEX IF NOT EXISTS print_jobs_started ON print_jobs(started_at);

        -- Web Push subscriptions: one row per browser/device, bound to a user. The
        -- on_* columns are the events this device wants to be notified about.
        CREATE TABLE IF NOT EXISTS push_subscriptions (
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
        CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions(user_id);
      `);
      // Columns added after the first releases: present already when the
      // tables were just created above, missing on older databases.
      await addColumnIfMissing(db, 'printers', 'tls_verify', 'INTEGER NOT NULL DEFAULT 1');
      await addColumnIfMissing(db, 'sessions', 'created_at', 'INTEGER NOT NULL DEFAULT 0');
      await addColumnIfMissing(db, 'sessions', 'last_seen_at', 'INTEGER NOT NULL DEFAULT 0');
      await addColumnIfMissing(db, 'sessions', 'ip', 'TEXT');
      await addColumnIfMissing(db, 'sessions', 'user_agent', 'TEXT');
    },
  },
  {
    version: 2,
    description: 'user roles and account links',
    sqlite: async (db) => {
      await db.exec(`
        -- Every account used to be an administrator: existing ones stay admins.
        ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'
          CHECK (role IN ('viewer', 'operator', 'admin'));

        -- One-time links (see auth.ts): an invitation to create an account with
        -- the given role, or a password reset for user_id. Only the token hash
        -- is stored.
        CREATE TABLE account_links (
          token_hash TEXT    PRIMARY KEY,
          kind       TEXT    NOT NULL CHECK (kind IN ('invite', 'reset')),
          role       TEXT    CHECK (role IN ('viewer', 'operator', 'admin')),
          user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
          note       TEXT,
          created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          CHECK ((kind = 'invite' AND role IS NOT NULL AND user_id IS NULL)
              OR (kind = 'reset' AND user_id IS NOT NULL AND role IS NULL))
        );
        CREATE INDEX account_links_expires ON account_links(expires_at);
      `);
    },
  },
  {
    version: 3,
    description: 'account emails',
    sqlite: async (db) => {
      await db.exec(`
        -- Optional; when set, signs in like the username and receives password
        -- resets. Unique, ignoring case (NULLs don't collide).
        ALTER TABLE users ADD COLUMN email TEXT COLLATE NOCASE;
        CREATE UNIQUE INDEX users_email ON users(email);

        -- Invitations sent by email: the account created from it gets this address.
        ALTER TABLE account_links ADD COLUMN email TEXT;
      `);
    },
  },
  {
    version: 4,
    description: 'API tokens',
    sqlite: async (db) => {
      await db.exec(`
        -- Personal API tokens (see api-tokens.ts): only the token hash is
        -- stored. A request gets the lesser of role and the owner's current
        -- role; the tokens go with their owner. expires_at NULL: no expiry.
        CREATE TABLE api_tokens (
          id           INTEGER PRIMARY KEY,
          user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name         TEXT    NOT NULL,
          token_hash   TEXT    NOT NULL UNIQUE,
          hint         TEXT    NOT NULL,
          role         TEXT    NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
          created_at   INTEGER NOT NULL,
          expires_at   INTEGER,
          last_used_at INTEGER,
          last_used_ip TEXT
        );
        CREATE INDEX api_tokens_user ON api_tokens(user_id);
      `);
    },
  },
  {
    version: 5,
    description: 'two-factor authentication',
    sqlite: async (db) => {
      await db.exec(`
        -- TOTP (see totp.ts). Keys are encrypted like printer access codes. A
        -- pending key waits for its first code before it is turned on;
        -- totp_last_step is the time step of the last accepted code (each code
        -- works once).
        ALTER TABLE users ADD COLUMN totp_secret TEXT;
        ALTER TABLE users ADD COLUMN totp_pending_secret TEXT;
        ALTER TABLE users ADD COLUMN totp_last_step INTEGER;
        ALTER TABLE users ADD COLUMN totp_enabled_at INTEGER;

        -- One-time recovery codes, as keyed hashes (secrets.ts keyedHash).
        CREATE TABLE recovery_codes (
          user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          code_hash TEXT    NOT NULL,
          PRIMARY KEY (user_id, code_hash)
        ) WITHOUT ROWID;

        -- Sign-ins whose password was right, waiting for the second factor.
        -- Only the token hash is stored.
        CREATE TABLE login_challenges (
          token_hash TEXT    PRIMARY KEY,
          user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          attempts   INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX login_challenges_expires ON login_challenges(expires_at);
      `);
    },
  },
  {
    version: 6,
    description: 'passkeys, OIDC sign-in and the two-factor policy',
    sqlite: async (db) => {
      await db.exec(`
        -- Server-wide settings changed in the app (not the environment), as
        -- key / JSON value pairs (see settings.ts).
        CREATE TABLE app_settings (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) WITHOUT ROWID;

        -- How the session was signed in (password, 2fa, passkey, oidc, setup,
        -- link): the two-factor policy trusts the OIDC provider's own checks
        -- for 'oidc' sessions when OIDC_2FA=provider.
        ALTER TABLE sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'password';

        -- WebAuthn user handle (random, base64url): the same for all of a
        -- user's passkeys, created with the first one.
        ALTER TABLE users ADD COLUMN webauthn_id TEXT;
        CREATE UNIQUE INDEX users_webauthn_id ON users(webauthn_id);

        -- Passkeys (see webauthn.ts). The public key is SPKI DER (base64);
        -- rp_id is the host name it was registered for.
        CREATE TABLE passkeys (
          id            INTEGER PRIMARY KEY,
          user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          credential_id TEXT    NOT NULL UNIQUE,
          public_key    TEXT    NOT NULL,
          algorithm     INTEGER NOT NULL,
          rp_id         TEXT    NOT NULL,
          sign_count    INTEGER NOT NULL DEFAULT 0,
          transports    TEXT,
          backed_up     INTEGER NOT NULL DEFAULT 0,
          name          TEXT    NOT NULL,
          created_at    INTEGER NOT NULL,
          last_used_at  INTEGER
        );
        CREATE INDEX passkeys_user ON passkeys(user_id);

        -- WebAuthn challenges waiting for the authenticator's answer. purpose:
        -- register, login (passwordless), second-factor (after the password:
        -- login_challenge is that sign-in's token hash), reauth.
        CREATE TABLE webauthn_challenges (
          challenge       TEXT    PRIMARY KEY,
          purpose         TEXT    NOT NULL CHECK (purpose IN ('register', 'login', 'second-factor', 'reauth')),
          user_id         INTEGER REFERENCES users(id) ON DELETE CASCADE,
          rp_id           TEXT    NOT NULL,
          origin          TEXT    NOT NULL,
          login_challenge TEXT,
          created_at      INTEGER NOT NULL,
          expires_at      INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE INDEX webauthn_challenges_expires ON webauthn_challenges(expires_at);

        -- Accounts at the OIDC provider (issuer + subject) linked to users.
        CREATE TABLE oidc_identities (
          id           INTEGER PRIMARY KEY,
          user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          issuer       TEXT    NOT NULL,
          subject      TEXT    NOT NULL,
          email        TEXT,
          created_at   INTEGER NOT NULL,
          last_used_at INTEGER,
          UNIQUE (issuer, subject)
        );
        CREATE INDEX oidc_identities_user ON oidc_identities(user_id);

        -- OIDC sign-ins in progress (state hash -> nonce, PKCE verifier). mode
        -- link: attach the identity to user_id instead of signing in.
        CREATE TABLE oidc_states (
          state_hash TEXT    PRIMARY KEY,
          mode       TEXT    NOT NULL CHECK (mode IN ('login', 'link')),
          user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
          nonce      TEXT    NOT NULL,
          verifier   TEXT    NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          CHECK ((mode = 'link') = (user_id IS NOT NULL))
        ) WITHOUT ROWID;
        CREATE INDEX oidc_states_expires ON oidc_states(expires_at);
      `);
    },
  },
  {
    version: 7,
    description: 'notification channels (ntfy, Gotify, Discord, Telegram, webhook)',
    sqlite: async (db) => {
      await db.exec(`
        -- Server-wide notification channels set up by admins (see channels.ts).
        -- settings: the type's settings as JSON, encrypted under APP_SECRET
        -- (tokens, webhook URLs). The on_* columns are the notified events, as
        -- in push_subscriptions.
        CREATE TABLE notification_channels (
          id              INTEGER PRIMARY KEY,
          name            TEXT    NOT NULL,
          type            TEXT    NOT NULL,
          enabled         INTEGER NOT NULL DEFAULT 1,
          settings        TEXT    NOT NULL,
          on_started      INTEGER NOT NULL DEFAULT 0,
          on_finished     INTEGER NOT NULL DEFAULT 1,
          on_failed       INTEGER NOT NULL DEFAULT 1,
          on_paused       INTEGER NOT NULL DEFAULT 1,
          on_hms          INTEGER NOT NULL DEFAULT 1,
          created_at      INTEGER NOT NULL,
          last_success_at INTEGER,
          last_error      TEXT,
          last_error_at   INTEGER
        );
      `);
    },
    postgres: (db) => db.exec(POSTGRES_BASELINE),
  },
  {
    version: 8,
    description: 'filament spools, job usage and costs, timelapse links',
    sqlite: (db) => db.exec(MIGRATION_8.replaceAll('{id}', 'INTEGER PRIMARY KEY').replaceAll('{int}', 'INTEGER')),
    postgres: (db) => db.exec(MIGRATION_8.replaceAll('{id}', 'BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY').replaceAll('{int}', 'BIGINT').replaceAll(' REAL', ' DOUBLE PRECISION')),
  },
  {
    version: 9,
    description: 'access withdrawn by identity-provider groups, accounts managed by the reverse proxy',
    sqlite: (db) => db.exec(MIGRATION_9.replaceAll('{int}', 'INTEGER')),
    postgres: (db) => db.exec(MIGRATION_9.replaceAll('{int}', 'BIGINT')),
  },
];

/**
 * Version 9 (both databases; {int} is each one's integer type).
 *
 * access_revoked_at: when the identity provider's groups (OIDC_GROUPS_CLAIM,
 * AUTH_PROXY_GROUPS_HEADER) refused the account. Its sessions and API tokens
 * were deleted then, and every other way in (password, passkey) stays closed
 * until the groups let it in again or an admin sets its role.
 *
 * proxy_managed: the reverse proxy created the account (AUTH_PROXY_AUTO_CREATE),
 * so its groups decide the role. The proxy never changes the role of other
 * accounts that it signs in by name. Existing accounts the proxy made have no
 * password and no linked OIDC account.
 */
const MIGRATION_9 = `
  ALTER TABLE users ADD COLUMN access_revoked_at {int};
  ALTER TABLE users ADD COLUMN proxy_managed {int} NOT NULL DEFAULT 0;
  UPDATE users SET proxy_managed = 1
    WHERE password_hash = '!proxy' AND NOT EXISTS (SELECT 1 FROM oidc_identities o WHERE o.user_id = users.id);
`;

/**
 * Version 8, written once for both databases: {id} and {int} stand for each
 * one's id and integer types, and REAL becomes DOUBLE PRECISION on PostgreSQL.
 * Weights are grams and prices are in the currency of the cost settings
 * (settings.ts), both as floating point.
 */
const MIGRATION_8 = `
  -- Filament spools (see spools.ts). printer_id + tray: the AMS tray (or the
  -- external spool holder, 254) the spool sits in. tag_uid: the RFID tag of a
  -- Bambu spool, learned when it is assigned, so the spool is found again in
  -- whatever tray it moves to.
  CREATE TABLE spools (
    id           {id},
    name         TEXT,
    brand        TEXT,
    material     TEXT  NOT NULL,
    color        TEXT  NOT NULL,
    weight_g     REAL  NOT NULL,
    remaining_g  REAL  NOT NULL,
    price        REAL,
    printer_id   {int} REFERENCES printers(id) ON DELETE SET NULL,
    tray         {int},
    tag_uid      TEXT  UNIQUE,
    notes        TEXT,
    created_at   {int} NOT NULL,
    last_used_at {int},
    archived_at  {int}
  );
  CREATE INDEX spools_printer ON spools(printer_id, tray);

  -- Filament a job used, per slicer filament (slot), from the project's
  -- slice_info: planned_g when it starts, used_g (scaled by progress for jobs
  -- that didn't finish) and cost when it ends.
  CREATE TABLE job_filaments (
    id         {id},
    job_id     {int} NOT NULL REFERENCES print_jobs(id) ON DELETE CASCADE,
    slot       {int} NOT NULL,
    material   TEXT,
    color      TEXT,
    planned_g  REAL  NOT NULL,
    tray       {int},
    spool_id   {int} REFERENCES spools(id) ON DELETE SET NULL,
    used_g     REAL,
    cost       REAL,
    UNIQUE (job_id, slot)
  );
  CREATE INDEX job_filaments_spool ON job_filaments(spool_id);

  -- Average power draw while printing, for the energy cost of jobs.
  ALTER TABLE printers ADD COLUMN power_w REAL;

  -- The project a job printed (path on the printer, plate) and its slicer
  -- estimates; what it used and cost, written when it ends; its timelapse.
  ALTER TABLE print_jobs ADD COLUMN file_path TEXT;
  ALTER TABLE print_jobs ADD COLUMN plate {int};
  ALTER TABLE print_jobs ADD COLUMN estimated_s {int};
  ALTER TABLE print_jobs ADD COLUMN used_g REAL;
  ALTER TABLE print_jobs ADD COLUMN filament_cost REAL;
  ALTER TABLE print_jobs ADD COLUMN energy_kwh REAL;
  ALTER TABLE print_jobs ADD COLUMN energy_cost REAL;
  ALTER TABLE print_jobs ADD COLUMN timelapse TEXT;
`;


export const LATEST_VERSION = migrations.at(-1)?.version ?? 0;

/**
 * The PostgreSQL schema at version 7: the same tables and columns as SQLite
 * after migrations 1 to 7. Differences: BIGINT integers, identity ids, and
 * case-insensitive uniqueness through lower() indexes (SQLite: COLLATE NOCASE).
 */
const POSTGRES_BASELINE = `
  CREATE TABLE users (
    id                  BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    username            TEXT   NOT NULL,
    password_hash       TEXT   NOT NULL,
    created_at          BIGINT NOT NULL,
    role                TEXT   NOT NULL DEFAULT 'admin' CHECK (role IN ('viewer', 'operator', 'admin')),
    email               TEXT,
    totp_secret         TEXT,
    totp_pending_secret TEXT,
    totp_last_step      BIGINT,
    totp_enabled_at     BIGINT,
    webauthn_id         TEXT
  );
  CREATE UNIQUE INDEX users_username ON users (lower(username));
  CREATE UNIQUE INDEX users_email ON users (lower(email));
  CREATE UNIQUE INDEX users_webauthn_id ON users (webauthn_id);

  CREATE TABLE sessions (
    token_hash   TEXT   PRIMARY KEY,
    user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at   BIGINT NOT NULL,
    created_at   BIGINT NOT NULL DEFAULT 0,
    last_seen_at BIGINT NOT NULL DEFAULT 0,
    ip           TEXT,
    user_agent   TEXT,
    method       TEXT   NOT NULL DEFAULT 'password'
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE printers (
    id          BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    name        TEXT   NOT NULL,
    model       TEXT   NOT NULL,
    serial      TEXT   NOT NULL UNIQUE,
    ip          TEXT   NOT NULL,
    access_code TEXT   NOT NULL,
    camera      TEXT   NOT NULL DEFAULT 'auto',
    created_at  BIGINT NOT NULL,
    tls_verify  BIGINT NOT NULL DEFAULT 1
  );

  CREATE TABLE audit_log (
    id       BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    at       BIGINT NOT NULL,
    user_id  BIGINT,
    username TEXT,
    ip       TEXT,
    action   TEXT   NOT NULL,
    outcome  TEXT   NOT NULL DEFAULT 'success',
    detail   TEXT
  );
  CREATE INDEX audit_log_at ON audit_log(at);

  CREATE TABLE print_jobs (
    id                BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    printer_id        BIGINT REFERENCES printers(id) ON DELETE SET NULL,
    printer_name      TEXT   NOT NULL,
    task              TEXT,
    gcode_file        TEXT,
    status            TEXT   NOT NULL,
    started_at        BIGINT NOT NULL,
    ended_at          BIGINT,
    updated_at        BIGINT NOT NULL,
    observed_midway   BIGINT NOT NULL DEFAULT 0,
    total_layers      BIGINT,
    last_layer        BIGINT,
    last_percent      BIGINT,
    remaining_minutes BIGINT,
    print_error       BIGINT,
    paused_ms         BIGINT NOT NULL DEFAULT 0,
    paused_at         BIGINT
  );
  CREATE INDEX print_jobs_printer ON print_jobs(printer_id, started_at);
  CREATE INDEX print_jobs_started ON print_jobs(started_at);

  CREATE TABLE push_subscriptions (
    id              BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    user_id         BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint        TEXT   NOT NULL UNIQUE,
    p256dh          TEXT   NOT NULL,
    auth            TEXT   NOT NULL,
    user_agent      TEXT,
    on_started      BIGINT NOT NULL DEFAULT 0,
    on_finished     BIGINT NOT NULL DEFAULT 1,
    on_failed       BIGINT NOT NULL DEFAULT 1,
    on_paused       BIGINT NOT NULL DEFAULT 1,
    on_hms          BIGINT NOT NULL DEFAULT 1,
    created_at      BIGINT NOT NULL,
    last_success_at BIGINT
  );
  CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);

  CREATE TABLE account_links (
    token_hash TEXT   PRIMARY KEY,
    kind       TEXT   NOT NULL CHECK (kind IN ('invite', 'reset')),
    role       TEXT   CHECK (role IN ('viewer', 'operator', 'admin')),
    user_id    BIGINT REFERENCES users(id) ON DELETE CASCADE,
    note       TEXT,
    created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    email      TEXT,
    CHECK ((kind = 'invite' AND role IS NOT NULL AND user_id IS NULL)
        OR (kind = 'reset' AND user_id IS NOT NULL AND role IS NULL))
  );
  CREATE INDEX account_links_expires ON account_links(expires_at);

  CREATE TABLE api_tokens (
    id           BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT   NOT NULL,
    token_hash   TEXT   NOT NULL UNIQUE,
    hint         TEXT   NOT NULL,
    role         TEXT   NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
    created_at   BIGINT NOT NULL,
    expires_at   BIGINT,
    last_used_at BIGINT,
    last_used_ip TEXT
  );
  CREATE INDEX api_tokens_user ON api_tokens(user_id);

  CREATE TABLE recovery_codes (
    user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT   NOT NULL,
    PRIMARY KEY (user_id, code_hash)
  );

  CREATE TABLE login_challenges (
    token_hash TEXT   PRIMARY KEY,
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    attempts   BIGINT NOT NULL DEFAULT 0
  );
  CREATE INDEX login_challenges_expires ON login_challenges(expires_at);

  CREATE TABLE app_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE passkeys (
    id            BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    user_id       BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT   NOT NULL UNIQUE,
    public_key    TEXT   NOT NULL,
    algorithm     BIGINT NOT NULL,
    rp_id         TEXT   NOT NULL,
    sign_count    BIGINT NOT NULL DEFAULT 0,
    transports    TEXT,
    backed_up     BIGINT NOT NULL DEFAULT 0,
    name          TEXT   NOT NULL,
    created_at    BIGINT NOT NULL,
    last_used_at  BIGINT
  );
  CREATE INDEX passkeys_user ON passkeys(user_id);

  CREATE TABLE webauthn_challenges (
    challenge       TEXT   PRIMARY KEY,
    purpose         TEXT   NOT NULL CHECK (purpose IN ('register', 'login', 'second-factor', 'reauth')),
    user_id         BIGINT REFERENCES users(id) ON DELETE CASCADE,
    rp_id           TEXT   NOT NULL,
    origin          TEXT   NOT NULL,
    login_challenge TEXT,
    created_at      BIGINT NOT NULL,
    expires_at      BIGINT NOT NULL
  );
  CREATE INDEX webauthn_challenges_expires ON webauthn_challenges(expires_at);

  CREATE TABLE oidc_identities (
    id           BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    issuer       TEXT   NOT NULL,
    subject      TEXT   NOT NULL,
    email        TEXT,
    created_at   BIGINT NOT NULL,
    last_used_at BIGINT,
    UNIQUE (issuer, subject)
  );
  CREATE INDEX oidc_identities_user ON oidc_identities(user_id);

  CREATE TABLE oidc_states (
    state_hash TEXT   PRIMARY KEY,
    mode       TEXT   NOT NULL CHECK (mode IN ('login', 'link')),
    user_id    BIGINT REFERENCES users(id) ON DELETE CASCADE,
    nonce      TEXT   NOT NULL,
    verifier   TEXT   NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    CHECK ((mode = 'link') = (user_id IS NOT NULL))
  );
  CREATE INDEX oidc_states_expires ON oidc_states(expires_at);

  CREATE TABLE notification_channels (
    id              BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    name            TEXT   NOT NULL,
    type            TEXT   NOT NULL,
    enabled         BIGINT NOT NULL DEFAULT 1,
    settings        TEXT   NOT NULL,
    on_started      BIGINT NOT NULL DEFAULT 0,
    on_finished     BIGINT NOT NULL DEFAULT 1,
    on_failed       BIGINT NOT NULL DEFAULT 1,
    on_paused       BIGINT NOT NULL DEFAULT 1,
    on_hms          BIGINT NOT NULL DEFAULT 1,
    created_at      BIGINT NOT NULL,
    last_success_at BIGINT,
    last_error      TEXT,
    last_error_at   BIGINT
  );
`;

/** Every table the app owns, parents before children (copying and restoring insert in this order). */
export const APP_TABLES = [
  'users',
  'printers',
  'sessions',
  'audit_log',
  'print_jobs',
  'push_subscriptions',
  'account_links',
  'api_tokens',
  'recovery_codes',
  'login_challenges',
  'app_settings',
  'passkeys',
  'webauthn_challenges',
  'oidc_identities',
  'oidc_states',
  'notification_channels',
  'spools',
  'job_filaments',
] as const;

/** Only for the baseline: later migrations know the exact shape they start from. */
async function addColumnIfMissing(db: Queryable, table: string, column: string, definition: string) {
  const columns = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!columns.some((c) => c.name === column)) await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** A migration problem the operator has to act on; the message is meant to be shown as is. */
export class MigrationError extends Error {
  override name = 'MigrationError';
}

/** Arbitrary constant: the advisory lock that keeps two instances from migrating a PostgreSQL database at once. */
const MIGRATION_LOCK = 0x62616d62; // "bamb"

async function ensureVersionTable(db: Queryable) {
  await db.exec('CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)');
}

export async function getSchemaVersion(db: Queryable, dialect: Dialect): Promise<number> {
  if (dialect === 'sqlite') return Number((await db.get<{ user_version: number }>('PRAGMA user_version'))!.user_version);
  const table = await db.get<{ t: string | null }>("SELECT to_regclass('schema_version')::text AS t");
  if (!table?.t) return 0;
  return Number((await db.get<{ version: number }>('SELECT version FROM schema_version WHERE id = 1'))?.version ?? 0);
}

async function setSchemaVersion(db: Queryable, dialect: Dialect, version: number) {
  if (dialect === 'sqlite') await db.exec(`PRAGMA user_version = ${Number(version)}`);
  else await db.run('INSERT INTO schema_version (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version', version);
}

/** Tables of the app's own (anything but SQLite internals and the version table). */
async function appTablesPresent(db: Queryable, dialect: Dialect): Promise<string[]> {
  const rows =
    dialect === 'sqlite'
      ? await db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      : await db.all<{ name: string }>(
          `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name <> 'schema_version'`,
        );
  return rows.map((r) => r.name);
}

export interface MigrateOptions {
  /** On-disk path of the SQLite database; enables the pre-migration backup. */
  dbPath?: string;
  log?: (message: string) => void;
}

/**
 * Brings the database to LATEST_VERSION. Throws a MigrationError (database
 * left at the last successfully applied version) when a migration fails or the
 * database was written by a newer release.
 */
export async function migrate(db: Database, options: MigrateOptions = {}, list: readonly Migration[] = migrations): Promise<number> {
  const latest = list.at(-1)?.version ?? 0;
  const dialect = db.dialect;
  const current = await getSchemaVersion(db, dialect);
  if (current > latest) {
    throw new MigrationError(
      `Database schema version ${current} is newer than this release supports (${latest}). ` +
        'It was written by a newer version of bambu-controller: upgrade again' +
        (dialect === 'sqlite' ? ', or restore the bambu-controller.db.bak-v* backup taken before that upgrade.' : '.'),
    );
  }
  const pending = list.filter((m) => m.version > current);
  if (pending.length === 0) return current;

  // A version-0 SQLite database with tables comes from a release that predates
  // versioning; the baseline migration upgrades it in place (see above). A
  // PostgreSQL database must start empty: its baseline creates every table.
  const existing = await appTablesPresent(db, dialect);
  if (dialect === 'postgres' && current === 0) {
    const clash = existing.filter((name) => (APP_TABLES as readonly string[]).includes(name));
    if (clash.length) {
      throw new MigrationError(
        `The PostgreSQL database already has tables named like the app's (${clash.slice(0, 5).join(', ')}) but no schema_version: ` +
          'point DATABASE_URL at an empty database.',
      );
    }
  }
  if (dialect === 'sqlite' && existing.length && options.dbPath && db instanceof SqliteDatabase) {
    try {
      backup(db.raw, options.dbPath, current, options.log);
    } catch (err) {
      // Migrating without the safety net the operator may count on is worse
      // than not starting (typically a full disk).
      throw new MigrationError(`Could not back up the database before migrating: ${(err as Error).message}`, {
        cause: err,
      });
    }
  }

  for (const migration of pending) {
    const step = migration[dialect];
    let applied = false;
    try {
      applied = await db.transaction(async (tx) => {
        if (dialect === 'postgres') {
          // Another instance may be migrating the same database: wait for it,
          // then skip what it already did.
          await tx.get('SELECT pg_advisory_xact_lock(?)', MIGRATION_LOCK);
          await ensureVersionTable(tx);
          if ((await getSchemaVersion(tx, dialect)) >= migration.version) return false;
        }
        await step?.(tx);
        await setSchemaVersion(tx, dialect, migration.version);
        return true;
      });
    } catch (err) {
      throw new MigrationError(
        `Database migration ${migration.version} (${migration.description}) failed and was rolled back; ` +
          `the database is still at version ${await getSchemaVersion(db, dialect).catch(() => '?')}: ${(err as Error).message}`,
        { cause: err },
      );
    }
    if (applied && step) {
      options.log?.(
        `Database migrated to version ${migration.version} (${migration.description})` +
          (existing.length && current === 0 && migration.version === 1 ? ', upgraded from a pre-versioning database' : ''),
      );
    }
  }
  return getSchemaVersion(db, dialect);
}

/**
 * Consistent copy of the database before touching an existing install, so a
 * bad migration can be undone by hand. Only the newest `.bak-v*` backup is kept.
 */
function backup(db: DatabaseSync, dbPath: string, version: number, log?: (message: string) => void) {
  const target = snapshotDatabase(db, dbPath, `bak-v${version}`, 'bak-v');
  log?.(`Backed up the database to ${target} before migrating`);
}

/**
 * Write `<dbPath>.<suffix>` and delete the other backups whose suffix starts
 * with `family`: older ones would just accumulate copies of the printer access
 * codes. VACUUM INTO writes a compact snapshot (WAL included) without closing
 * the connection. Returns the backup's path.
 */
export function snapshotDatabase(db: DatabaseSync, dbPath: string, suffix: string, family = suffix): string {
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  const target = `${dbPath}.${suffix}`;
  fs.rmSync(target, { force: true }); // VACUUM INTO refuses an existing file
  db.prepare('VACUUM INTO ?').run(target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {}
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(`${base}.${family}`) && path.join(dir, name) !== target) fs.rmSync(path.join(dir, name), { force: true });
  }
  return target;
}
