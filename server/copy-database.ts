/**
 * Move an install between SQLite and PostgreSQL:
 *
 *   node server/copy-database.ts            SQLite (DATA_DIR) -> PostgreSQL (DATABASE_URL)
 *   node server/copy-database.ts --to sqlite PostgreSQL (DATABASE_URL) -> SQLite (DATA_DIR)
 *
 * Run it with the app stopped and the same environment as the app (DATA_DIR,
 * DATABASE_URL, DATABASE_PASSWORD...). Both databases are brought to the
 * current schema first; the target must be empty. Everything is copied in one
 * transaction: the target ends up with all of it or nothing. The source is
 * left as it was. Secrets stay encrypted under APP_SECRET, so the app keeps
 * the same APP_SECRET (or data/secret.key) afterwards.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { copyDatabase } from './database/copy.ts';
import { PostgresDatabase } from './database/postgres.ts';
import { SqliteDatabase } from './database/sqlite.ts';
import type { Database } from './database/types.ts';
import { migrate } from './migrations.ts';

const args = process.argv.slice(2);
const to = args[0] === '--to' ? args[1] : args.length ? 'help' : 'postgres';
if (to !== 'postgres' && to !== 'sqlite') {
  console.log('Usage: node server/copy-database.ts [--to postgres | --to sqlite]');
  process.exit(to === 'help' ? 1 : 0);
}

const cfg = config.database;
if (!cfg) {
  console.error('DATABASE_URL is not set: it names the PostgreSQL database to copy to or from.');
  process.exit(1);
}

const sqlitePath = path.join(config.dataDir, 'bambu-controller.db');
if (to === 'postgres' && !fs.existsSync(sqlitePath)) {
  console.error(`No SQLite database at ${sqlitePath} (check DATA_DIR).`);
  process.exit(1);
}

const postgres = new PostgresDatabase(
  { ...cfg, ssl: cfg.ssl && { ...cfg.ssl, ca: cfg.ssl.caFile ? fs.readFileSync(cfg.ssl.caFile, 'utf8') : null } },
  (err) => console.error(`PostgreSQL: ${err.message}`),
);
fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
const sqlite = new SqliteDatabase(sqlitePath);

const [source, target]: Database[] = to === 'postgres' ? [sqlite, postgres] : [postgres, sqlite];
const name = (db: Database) => (db.dialect === 'sqlite' ? `SQLite ${db.description}` : `PostgreSQL ${db.description}`);

try {
  const log = (message: string) => console.log(`  ${message}`);
  await migrate(source, { dbPath: source.dialect === 'sqlite' ? sqlitePath : undefined, log });
  await migrate(target, { log });
  console.log(`Copying ${name(source)} -> ${name(target)}`);
  const { rows } = await copyDatabase(source, target, (table, count) => log(`${table}: ${count}`));
  const total = Object.values(rows).reduce((a, b) => a + b, 0);
  console.log(`Done: ${total} rows.${to === 'postgres' ? ' Start the app with DATABASE_URL set.' : ' Start the app without DATABASE_URL.'}`);
} catch (err) {
  console.error(`Copy failed, no rows were copied: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await postgres.close();
  await sqlite.close();
}
