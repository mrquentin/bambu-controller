/**
 * `npm run test:postgres`: the whole suite against PostgreSQL. Each test file
 * (its own process) gets a fresh in-memory PostgreSQL (PGlite, compiled to
 * WebAssembly) served over the wire protocol, so the app talks to it through
 * the real driver exactly as to a server. Loaded before setup.ts.
 */
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const pglite = await PGlite.create();
const server = new PGLiteSocketServer({ db: pglite, maxConnections: 4, host: '127.0.0.1', port: 0 });
await server.start();
// Neither may keep a finished test process alive.
(server as unknown as { server?: { unref(): void } }).server?.unref();

process.env.DATABASE_URL = `postgres://postgres@${server.getServerConn()}/postgres`;
// PGlite is a single session: one connection, so transactions can't interleave.
process.env.DATABASE_POOL_SIZE = '1';

await import('./setup.ts');
