import fs from 'node:fs';
import path from 'node:path';
import type { PrinterInfo, Role } from '../shared/api.ts';
import { config, type DatabaseConfig } from './config.ts';
import { PostgresDatabase } from './database/postgres.ts';
import { SqliteDatabase } from './database/sqlite.ts';
import type { Database } from './database/types.ts';
import { log } from './log.ts';
import { MigrationError, migrate } from './migrations.ts';

// Owner-only permissions for the data directory and files (no-op on Windows).
fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
assertWritable(config.dataDir);
/** The SQLite file (unused with PostgreSQL). */
export const dbPath = path.join(config.dataDir, 'bambu-controller.db');

/**
 * Fail fast with an actionable message when the data directory isn't writable
 * (typically a host folder created by Docker as root while the container runs
 * as an unprivileged user), instead of SQLite's "unable to open database file".
 */
function assertWritable(dir: string) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    const uid = process.getuid?.() ?? '?';
    const gid = process.getgid?.() ?? '?';
    log.fatal(
      [
        `Data directory "${dir}" is not writable by this process (uid ${uid}, gid ${gid}).`,
        'Give that user ownership of the host folder mapped to it, for example:',
        `  chown -R ${uid}:${gid} /path/to/host/folder`,
        'On Unraid (container runs as nobody:users): chown -R 99:100 /mnt/user/appdata/bambu-controller',
      ].join('\n'),
    );
    process.exit(1);
  }
}

/** How long to keep trying a PostgreSQL server that isn't up yet (containers starting together). */
const CONNECT_RETRY_MS = 60_000;

async function openPostgres(cfg: DatabaseConfig): Promise<Database> {
  let ca: string | null = null;
  try {
    if (cfg.ssl?.caFile) ca = fs.readFileSync(cfg.ssl.caFile, 'utf8');
  } catch (err) {
    log.fatal(`DATABASE_CA_FILE: cannot read ${cfg.ssl!.caFile} (${(err as NodeJS.ErrnoException).code ?? 'read error'})`);
    process.exit(1);
  }
  const pg = new PostgresDatabase(
    { ...cfg, ssl: cfg.ssl && { ...cfg.ssl, ca } },
    (err) => log.warn({ err: err.message }, 'PostgreSQL connection lost; reconnecting on the next query'),
  );
  const deadline = Date.now() + CONNECT_RETRY_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      await pg.get('SELECT 1');
      return pg;
    } catch (err) {
      const message = (err as Error).message;
      // Wrong password, unknown user or database: waiting won't fix those.
      const permanent = ['28P01', '28000', '3D000'].includes((err as { code?: string }).code ?? '');
      if (permanent || Date.now() > deadline) {
        log.fatal(`Cannot connect to PostgreSQL at ${pg.description}: ${message}`);
        process.exit(1);
      }
      log.warn(`PostgreSQL at ${pg.description} not reachable yet (${message}); retrying (attempt ${attempt})`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * attempt, 5000)));
    }
  }
}

async function open(): Promise<Database> {
  if (config.database) return openPostgres(config.database);
  const sqlite = new SqliteDatabase(dbPath);
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch {}
  return sqlite;
}

/** The app's database: SQLite in DATA_DIR, or PostgreSQL when DATABASE_URL is set (see database/types.ts). */
export const db: Database = await open();

try {
  await migrate(db, { dbPath: db.dialect === 'sqlite' ? dbPath : undefined, log: (message) => log.info(message) });
} catch (err) {
  if (!(err instanceof MigrationError)) throw err;
  log.fatal(err.message);
  process.exit(1);
}

/** Printer as used in memory: `access_code` is always the decrypted value. */
export interface PrinterRow extends PrinterInfo {
  access_code: string;
}

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: Role;
  email: string | null;
  created_at: number;
  /** When identity-provider groups refused the account (migration 9); null when it has access. */
  access_revoked_at: number | null;
  /** 1 when the reverse proxy created the account and its groups decide the role. */
  proxy_managed: number;
}
export { isUniqueViolation } from './database/types.ts';
