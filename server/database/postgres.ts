import pg from 'pg';
import type { Database, Param, Queryable } from './types.ts';

export interface PostgresOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string | null;
  /** null: plain connection; otherwise TLS (see DatabaseConfig.ssl). */
  ssl: { verify: boolean; checkHostname: boolean; ca: string | null } | null;
  poolSize: number;
}

/**
 * `?` placeholders numbered for PostgreSQL ($1, $2...), skipping quoted strings,
 * quoted identifiers and comments. Cached per SQL text.
 */
const numbered = new Map<string, string>();
export function numberPlaceholders(sql: string): string {
  const cached = numbered.get(sql);
  if (cached !== undefined) return cached;
  let out = '';
  let n = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"') {
      const end = sql.indexOf(c, i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop - 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop - 1;
    } else if (c === '?') {
      out += `$${++n}`;
    } else {
      out += c;
    }
  }
  if (numbered.size < 2000) numbered.set(sql, out);
  return out;
}

/**
 * The same values as SQLite returns: BIGINT, COUNT and SUM as numbers (all of
 * the app's integers are well within 2^53: ids, millisecond timestamps), and
 * booleans as 1 / 0.
 */
const toNumber = (value: string) => Number(value);
const types = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (oid === pg.types.builtins.INT8 || oid === pg.types.builtins.NUMERIC) return toNumber;
    if (oid === pg.types.builtins.BOOL) return (value: string) => (value === 't' ? 1 : 0);
    return pg.types.getTypeParser(oid, format as 'text');
  },
} as pg.CustomTypesConfig;

/** Statements on one client or the pool: both have query(). */
function queryable(target: pg.Pool | pg.PoolClient): Queryable {
  const query = async (sql: string, params: Param[]) => target.query({ text: numberPlaceholders(sql), values: params });
  return {
    get: async <T>(sql: string, ...params: Param[]) => (await query(sql, params)).rows[0] as T | undefined,
    all: async <T>(sql: string, ...params: Param[]) => (await query(sql, params)).rows as T[],
    run: async (sql: string, ...params: Param[]) => (await query(sql, params)).rowCount ?? 0,
    exec: async (sql: string) => {
      await target.query(sql);
    },
  };
}

export class PostgresDatabase implements Database {
  readonly dialect = 'postgres';
  readonly description: string;
  #pool: pg.Pool;
  #pooled: Queryable;
  get: Queryable['get'];
  all: Queryable['all'];
  run: Queryable['run'];
  exec: Queryable['exec'];

  constructor(options: PostgresOptions, onError: (err: Error) => void) {
    this.description = `postgres://${options.user}@${options.host}:${options.port}/${options.database}`;
    this.#pool = new pg.Pool({
      host: options.host,
      port: options.port,
      database: options.database,
      user: options.user,
      password: options.password ?? undefined,
      ssl: options.ssl
        ? {
            rejectUnauthorized: options.ssl.verify,
            ca: options.ssl.ca ?? undefined,
            // verify-ca: trust the chain, whatever host name the certificate names.
            ...(options.ssl.checkHostname ? {} : { checkServerIdentity: () => undefined }),
          }
        : false,
      max: options.poolSize,
      types,
      application_name: 'bambu-controller',
      connectionTimeoutMillis: 10_000,
      // The pool alone must not keep the process (or a test) running.
      allowExitOnIdle: true,
    });
    // An idle client losing its connection (database restart) emits on the pool;
    // without a listener that would crash the process. The pool reconnects.
    this.#pool.on('error', onError);
    this.#pooled = queryable(this.#pool);
    this.get = this.#pooled.get;
    this.all = this.#pooled.all;
    this.run = this.#pooled.run;
    this.exec = this.#pooled.exec;
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    // A connection whose ROLLBACK failed is in an unknown state: drop it.
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      try {
        const result = await fn(queryable(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch((rollbackError: Error) => (broken = rollbackError));
        throw err;
      }
    } finally {
      client.release(broken);
    }
  }

  async close() {
    await this.#pool.end();
  }
}
