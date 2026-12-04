/**
 * The storage interface the app is written against: SQLite (the default, one
 * file in DATA_DIR) or PostgreSQL (DATABASE_URL) behind it.
 *
 * Queries are written once, in the SQL both understand, with `?` placeholders
 * (the PostgreSQL adapter numbers them). Keep to that common ground:
 *   - INSERT ... RETURNING id for new ids, ON CONFLICT for upserts;
 *   - lower(column) = lower(?) for case-insensitive matches (usernames, emails);
 *   - CASE WHEN for a scalar max/min (no MAX(a, b) / GREATEST);
 *   - double-quote camelCase aliases (AS "createdAt"): PostgreSQL folds
 *     unquoted names to lower case;
 *   - IS DISTINCT FROM rather than SQLite's IS NOT for comparisons with NULL.
 * Integers (BIGINT), sums and counts come back as numbers, and booleans
 * (EXISTS, comparisons) as 1 / 0 on both.
 */
export type Param = string | number | null;
export type Row = Record<string, unknown>;

export interface Queryable {
  /** First row, or undefined. */
  get<T = Row>(sql: string, ...params: Param[]): Promise<T | undefined>;
  all<T = Row>(sql: string, ...params: Param[]): Promise<T[]>;
  /** Runs a statement; resolves to the number of rows it changed. */
  run(sql: string, ...params: Param[]): Promise<number>;
  /** Runs one or more statements without parameters (schema changes). */
  exec(sql: string): Promise<void>;
}

export type Dialect = 'sqlite' | 'postgres';

export interface Database extends Queryable {
  readonly dialect: Dialect;
  /** For logs: the file path, or the server and database name (never the password). */
  readonly description: string;
  /**
   * Runs `fn` in a transaction: committed when it resolves, rolled back when it
   * throws. Everything inside must go through `tx`, not the database: on
   * PostgreSQL other queries use other connections, and on SQLite they wait
   * for the transaction to end (so using `db` inside would never finish).
   */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** True for a UNIQUE (or PRIMARY KEY) constraint violation on either database. */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown } | null;
  if (!e) return false;
  if (e.code === '23505') return true; // PostgreSQL unique_violation
  // node:sqlite: SQLITE_CONSTRAINT_UNIQUE (2067) or _PRIMARYKEY (1555).
  return e.errcode === 2067 || e.errcode === 1555 || (typeof e.message === 'string' && /UNIQUE constraint failed/.test(e.message));
}
