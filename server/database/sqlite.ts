import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Database, Param, Queryable } from './types.ts';

/** Prepared statements kept per SQL text (the app has a fixed, small set). */
const STATEMENT_CACHE_SIZE = 500;

/**
 * SQLite through node:sqlite. Calls run synchronously under the promise; the
 * one connection is shared, so while a transaction is open (it may await
 * between statements) queries from outside it wait for it to end instead of
 * landing inside it.
 */
export class SqliteDatabase implements Database {
  readonly dialect = 'sqlite';
  readonly description: string;
  /** The underlying connection, for SQLite-only work (VACUUM INTO snapshots, migration tests). */
  readonly raw: DatabaseSync;
  #statements = new Map<string, StatementSync>();
  #busy: Promise<void> | null = null;

  /** A file path, or an open connection to use (tests). */
  constructor(file: string | DatabaseSync) {
    this.raw = typeof file === 'string' ? new DatabaseSync(file) : file;
    this.description = typeof file === 'string' ? file : 'sqlite';
    this.raw.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
    `);
  }

  #statement(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      if (this.#statements.size >= STATEMENT_CACHE_SIZE) this.#statements.clear();
      statement = this.raw.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  /** Statements on the connection itself (no waiting): used by the transaction handle. */
  #direct: Queryable = {
    get: async <T>(sql: string, ...params: Param[]) => this.#statement(sql).get(...params) as T | undefined,
    all: async <T>(sql: string, ...params: Param[]) => this.#statement(sql).all(...params) as T[],
    run: async (sql: string, ...params: Param[]) => Number(this.#statement(sql).run(...params).changes),
    exec: async (sql: string) => this.raw.exec(sql),
  };

  // Each method waits in its own loop, then runs the statement in the same
  // tick: no transaction can start in between.

  async get<T>(sql: string, ...params: Param[]) {
    while (this.#busy) await this.#busy;
    return this.#statement(sql).get(...params) as T | undefined;
  }

  async all<T>(sql: string, ...params: Param[]) {
    while (this.#busy) await this.#busy;
    return this.#statement(sql).all(...params) as T[];
  }

  async run(sql: string, ...params: Param[]) {
    while (this.#busy) await this.#busy;
    return Number(this.#statement(sql).run(...params).changes);
  }

  async exec(sql: string) {
    while (this.#busy) await this.#busy;
    this.raw.exec(sql);
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    while (this.#busy) await this.#busy;
    let release!: () => void;
    this.#busy = new Promise((resolve) => (release = resolve));
    try {
      // IMMEDIATE takes the write lock up front: no other process can write
      // between our reads and writes.
      this.raw.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(this.#direct);
        this.raw.exec('COMMIT');
        return result;
      } catch (err) {
        if (this.raw.isTransaction) this.raw.exec('ROLLBACK');
        throw err;
      }
    } finally {
      this.#busy = null;
      release();
    }
  }

  async close() {
    while (this.#busy) await this.#busy;
    this.#statements.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}
