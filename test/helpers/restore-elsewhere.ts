/**
 * Child process for test/backup-api.test.ts: a fresh server with its own
 * DATA_DIR and APP_SECRET (from the environment) restores a backup file, then
 * prints what it stored as one line of JSON.
 *
 * Usage: node test/helpers/restore-elsewhere.ts <backup file> <passphrase>
 */
import fs from 'node:fs';
import { buildApp } from '../../server/app.ts';
import { db } from '../../server/db.ts';
import { manager } from '../../server/manager.ts';
import { decrypt } from '../../server/secrets.ts';

const [file, passphrase] = process.argv.slice(2) as [string, string];
const app = await buildApp();
await app.ready();
const json = { 'content-type': 'application/json', 'x-requested-with': 'test' };

// A new install: create its first admin, then restore over it.
const setup = await app.inject({
  method: 'POST',
  url: '/api/auth/setup',
  headers: json,
  payload: { username: 'newadmin', password: 'Other-Secret-1!' },
});
const cookie = String(setup.headers['set-cookie']).split(';')[0]!;

const boundary = '----restore-elsewhere';
const payload = Buffer.concat([
  Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="passphrase"\r\n\r\n${passphrase}\r\n`),
  Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="b.json"\r\nContent-Type: application/json\r\n\r\n`),
  fs.readFileSync(file),
  Buffer.from(`\r\n--${boundary}--\r\n`),
]);
const res = await app.inject({
  method: 'POST',
  url: '/api/backup/import',
  headers: { 'x-requested-with': 'test', 'content-type': `multipart/form-data; boundary=${boundary}`, cookie },
  payload,
});
const stored = ((await db.get('SELECT access_code FROM printers')) as { access_code: string } | undefined)?.access_code ?? null;
const login = await app.inject({
  method: 'POST',
  url: '/api/auth/login',
  headers: json,
  payload: { username: 'admin', password: 'Sup3r-Secret!' },
});
console.log(
  JSON.stringify({
    status: res.statusCode,
    body: res.statusCode === 200 ? null : res.body,
    stored,
    accessCode: stored ? decrypt(stored) : null,
    adminLogin: login.statusCode,
  }),
);
await manager.shutdown();
await app.close();
process.exit(0);
