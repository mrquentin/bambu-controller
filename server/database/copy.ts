import { APP_TABLES, getSchemaVersion } from '../migrations.ts';
import type { Database, Dialect, Param, Queryable, Row } from './types.ts';

/** Tables whose `id` is generated (identity column on PostgreSQL, rowid on SQLite). */
const IDENTITY_TABLES = ['users', 'printers', 'audit_log', 'print_jobs', 'push_subscriptions', 'api_tokens', 'passkeys', 'oidc_identities', 'notification_channels', 'spools', 'job_filaments'];

/**
 * After rows were inserted with their ids (restore, copy), make new ids
 * continue after the largest. SQLite does that by itself; PostgreSQL's
 * identity sequences don't see explicit ids.
 */
export async function resetIdentities(tx: Queryable, dialect: Dialect) {
  if (dialect !== 'postgres') return;
  for (const table of IDENTITY_TABLES) {
    await tx.get(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE((SELECT MAX(id) FROM ${table}), 0) + 1, false)`);
  }
}

/** Rows per INSERT batch while copying. */
const BATCH = 500;

export interface CopyResult {
  rows: Record<string, number>;
}

/**
 * Copy every table of the app from `source` to `target`, which must be at the
 * same schema version and empty (just migrated). One transaction on the
 * target: it ends up with everything or nothing.
 */
export async function copyDatabase(source: Database, target: Database, onTable?: (table: string, rows: number) => void): Promise<CopyResult> {
  const [from, to] = [await getSchemaVersion(source, source.dialect), await getSchemaVersion(target, target.dialect)];
  if (from !== to) throw new Error(`The databases are at different schema versions (${from} and ${to}): start the app once on each to migrate them`);
  for (const table of APP_TABLES) {
    if (await target.get(`SELECT 1 FROM ${table} LIMIT 1`)) throw new Error(`The target database is not empty (${table} has rows)`);
  }
  const result: CopyResult = { rows: {} };
  await target.transaction(async (tx) => {
    for (const table of APP_TABLES) {
      const rows = await source.all<Row>(`SELECT * FROM ${table}`);
      result.rows[table] = rows.length;
      if (rows.length) {
        const columns = Object.keys(rows[0]!);
        for (let i = 0; i < rows.length; i += BATCH) {
          const batch = rows.slice(i, i + BATCH);
          const placeholders = batch.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
          await tx.run(
            `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders}`,
            ...batch.flatMap((row) => columns.map((c) => row[c] as Param)),
          );
        }
      }
      onTable?.(table, rows.length);
    }
    await resetIdentities(tx, target.dialect);
  });
  return result;
}
