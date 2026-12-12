import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.ts';
import { BACKUP_FORMAT_VERSION } from '../server/backup.ts';
import { config } from '../server/config.ts';
import { db, dbPath } from '../server/db.ts';
import { manager } from '../server/manager.ts';
import { LATEST_VERSION } from '../server/migrations.ts';
import { getVapidKeys } from '../server/push.ts';
import { decrypt, encrypt, keyedHash } from '../server/secrets.ts';

/** Settings backup export / import (in-memory requests, temp database). */
let app: FastifyInstance;
const PASSWORD = 'Sup3r-Secret!';
const PASSPHRASE = 'correct horse battery staple';
const ACCESS_CODE = '87654321';
const cookies: Record<string, string> = {};

// Backup routes allow 5 calls a minute per IP: give every request its own address.
let ipCounter = 0;
const nextIp = () => `10.0.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

function call(as: string | null, method: 'GET' | 'POST', url: string, payload?: object) {
  const headers: Record<string, string> = { 'x-requested-with': 'test' };
  if (payload) headers['content-type'] = 'application/json';
  if (as) headers.cookie = cookies[as]!;
  return app.inject({ method, url, headers, payload, remoteAddress: nextIp() });
}

async function login(username: string, password = PASSWORD) {
  const res = await call(null, 'POST', '/api/auth/login', { username, password });
  assert.equal(res.statusCode, 200, res.body);
  cookies[username] = cookieOf(res);
}

function multipart(fields: Record<string, string>, file?: Buffer) {
  const boundary = '----backup-test-boundary';
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  if (file) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="backup.json"\r\nContent-Type: application/json\r\n\r\n`),
      file,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

function importBackup(as: string, file: Buffer | undefined, passphrase = PASSPHRASE) {
  const { payload, contentType } = multipart({ passphrase }, file);
  return app.inject({
    method: 'POST',
    url: '/api/backup/import',
    headers: { 'x-requested-with': 'test', 'content-type': contentType, cookie: cookies[as]! },
    payload,
    remoteAddress: nextIp(),
  });
}

async function exportBackup(body: object = { passphrase: PASSPHRASE }) {
  const res = await call('admin', 'POST', '/api/backup/export', body);
  assert.equal(res.statusCode, 200, res.body);
  return res.rawPayload;
}

/** Everything a backup carries, access codes decrypted. */
async function snapshot() {
  return {
    users: (
      (await db.all('SELECT id, username, password_hash, role, email, created_at, totp_secret, totp_last_step, totp_enabled_at, webauthn_id FROM users ORDER BY id')) as {
        totp_secret: string | null;
      }[]
    ).map((u) => ({ ...u, totp_secret: u.totp_secret && decrypt(u.totp_secret) })),
    printers: ((await db.all('SELECT * FROM printers ORDER BY id')) as { access_code: string }[]).map((p) => ({
      ...p,
      access_code: decrypt(p.access_code),
    })),
    jobs: (await db.all('SELECT * FROM print_jobs ORDER BY id')),
    push: (await db.all('SELECT * FROM push_subscriptions ORDER BY id')),
    tokens: (await db.all('SELECT * FROM api_tokens ORDER BY id')),
    recoveryCodes: (await db.all('SELECT * FROM recovery_codes ORDER BY 1, 2')),
    passkeys: (await db.all('SELECT * FROM passkeys ORDER BY id')),
    oidcIdentities: (await db.all('SELECT * FROM oidc_identities ORDER BY id')),
    settings: (await db.all('SELECT * FROM app_settings ORDER BY key')),
    channels: ((await db.all('SELECT * FROM notification_channels ORDER BY id')) as { settings: string }[]).map((c) => ({
      ...c,
      settings: decrypt(c.settings),
    })),
  };
}

/**
 * Decrypt a backup file, change its data and header, and encrypt it again with
 * the same passphrase: stands in for a backup made by another release.
 */
function reseal(raw: Buffer, change: (data: Record<string, unknown>, header: Record<string, unknown>) => void): Buffer {
  const file = JSON.parse(raw.toString());
  const derived = crypto.scryptSync(PASSPHRASE, Buffer.from(file.kdf.salt, 'base64'), 64, {
    N: file.kdf.N, r: file.kdf.r, p: file.kdf.p, maxmem: 256 * 1024 * 1024,
  });
  const key = derived.subarray(0, 32);
  const aad = (h: typeof file) =>
    Buffer.from(JSON.stringify([h.format, h.formatVersion, h.schemaVersion, h.appVersion, h.createdAt, h.compression,
      [h.kdf.name, h.kdf.N, h.kdf.r, h.kdf.p, h.kdf.salt], [h.cipher.name, h.cipher.iv]]));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.cipher.iv, 'base64'));
  decipher.setAAD(aad(file));
  decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(file.payload, 'base64')), decipher.final()]);
  const data = JSON.parse((file.compression === 'gzip' ? zlib.gunzipSync(plain) : plain).toString());
  change(data, file);
  const json = Buffer.from(JSON.stringify(data));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, Buffer.from(file.cipher.iv, 'base64'));
  cipher.setAAD(aad(file));
  const payload = Buffer.concat([cipher.update(file.compression === 'gzip' ? zlib.gzipSync(json) : json), cipher.final()]);
  return Buffer.from(JSON.stringify({ ...file, payload: payload.toString('base64'), tag: cipher.getAuthTag().toString('base64') }));
}

const withoutDatabase = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('DATABASE_')));

const userCount = async () => ((await db.get('SELECT COUNT(*) AS n FROM users')) as { n: number }).n;

before(async () => {
  app = await buildApp();
  await app.ready();
  const res = await call(null, 'POST', '/api/auth/setup', { username: 'admin', password: PASSWORD });
  assert.equal(res.statusCode, 200, res.body);
  cookies.admin = cookieOf(res);
  const created = await call('admin', 'POST', '/api/users', { username: 'operator', password: PASSWORD, role: 'operator', email: 'op@example.com' });
  assert.equal(created.statusCode, 200, created.body);
  await login('operator');

  // Printer rows only: 127.0.0.1 so the reconnect after a restore fails fast.
  await db.run("INSERT INTO printers (id, name, model, serial, ip, access_code, camera, tls_verify, created_at) VALUES (4, 'Workshop', 'P1S', 'SERIAL4', '127.0.0.1', ?, 'auto', 1, 1000)", encrypt(ACCESS_CODE));
  await db.run("INSERT INTO print_jobs (printer_id, printer_name, task, status, started_at, ended_at, updated_at, paused_ms) VALUES (4, 'Workshop', 'benchy', 'finished', 10, 20, 20, 5)");
  await db.run("INSERT INTO print_jobs (printer_id, printer_name, task, status, started_at, ended_at, updated_at) VALUES (NULL, 'Gone', 'cube', 'failed', 30, 40, 40)");
  await db.run("INSERT INTO api_tokens (user_id, name, token_hash, hint, role, created_at, expires_at) VALUES (2, 'Home Assistant', ?, 'bc_abcd', 'viewer', 60, NULL)", crypto.createHash('sha256').update('bc_test-token').digest('hex'));
  // The operator has two-factor authentication on, with two recovery codes left.
  await db.run('UPDATE users SET totp_secret = ?, totp_last_step = 123, totp_enabled_at = 70 WHERE id = 2', encrypt('JBSWY3DPEHPK3PXP'));
  (await db.run('INSERT INTO recovery_codes (user_id, code_hash) VALUES (2, ?), (2, ?)', keyedHash('recovery-code', 'aaaa-bbbb-cccc'),
    keyedHash('recovery-code', 'dddd-eeee-ffff')));
  // ...a passkey, an account at an OIDC provider, and an in-app setting.
  await db.run("UPDATE users SET webauthn_id = 'handle-2' WHERE id = 2");
  await db.run("INSERT INTO passkeys (user_id, credential_id, public_key, algorithm, rp_id, sign_count, transports, backed_up, name, created_at) VALUES (2, 'cred-1', 'MFkw', -7, 'printers.example.com', 3, '[\"internal\"]', 1, 'Phone', 80)");
  await db.run("INSERT INTO oidc_identities (user_id, issuer, subject, email, created_at) VALUES (2, 'https://idp.example.com', 'sub-2', 'op@example.com', 90)");
  await db.run(`INSERT INTO app_settings (key, value) VALUES ('require_2fa', '"none"')`);
  getVapidKeys();
  await db.run("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, on_started, created_at) VALUES (2, 'https://push.example.com/abc', 'pkey', 'akey', 'Firefox', 1, 50)");
  await db.run("INSERT INTO notification_channels (name, type, enabled, settings, on_hms, created_at, last_error) VALUES ('Team', 'discord', 1, ?, 0, 100, 'HTTP 404')", encrypt(JSON.stringify({ webhookUrl: 'https://discord.com/api/webhooks/1/channel-secret' })));
});

after(async () => {
  await manager.shutdown();
  await app.close();
});

/** What a backup from before schema 9 lacks: the users' group access columns. */
function withoutSchema9(data: Record<string, unknown>) {
  for (const user of data.users as Record<string, unknown>[]) {
    delete user.access_revoked_at;
    delete user.proxy_managed;
  }
}

/** What a backup from before schema 8 lacks: spools, job filaments and the new printer / job columns (and schema 9's). */
function withoutSchema8(data: Record<string, unknown>) {
  withoutSchema9(data);
  delete data.spools;
  delete data.jobFilaments;
  for (const printer of data.printers as Record<string, unknown>[]) delete printer.power_w;
  for (const job of data.printJobs as Record<string, unknown>[]) {
    for (const column of ['file_path', 'plate', 'estimated_s', 'used_g', 'filament_cost', 'energy_kwh', 'energy_cost', 'timelapse']) delete job[column];
  }
}

describe('backup export', () => {
  it('is for admins only', async () => {
    const res = await call('operator', 'POST', '/api/backup/export', { passphrase: PASSPHRASE });
    assert.equal(res.statusCode, 403);
    const imported = await importBackup('operator', Buffer.from('{}'));
    assert.equal(imported.statusCode, 403);
    assert.equal((await call(null, 'POST', '/api/backup/export', { passphrase: PASSPHRASE })).statusCode, 401);
  });

  it('needs a long enough passphrase', async () => {
    const res = await call('admin', 'POST', '/api/backup/export', { passphrase: 'short' });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /at least 12 characters/);
  });

  it('is a versioned JSON download with everything encrypted', async () => {
    const res = await call('admin', 'POST', '/api/backup/export', { passphrase: PASSPHRASE });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-disposition']), /attachment; filename="bambu-controller-backup-\d{4}-\d{2}-\d{2}\.json"/);
    const file = res.json();
    assert.equal(file.format, 'bambu-controller-backup');
    assert.equal(file.formatVersion, BACKUP_FORMAT_VERSION);
    assert.equal(file.schemaVersion, LATEST_VERSION);
    assert.equal(file.kdf.name, 'scrypt');
    assert.equal(file.cipher.name, 'aes-256-gcm');
    // No secret, hash, name or address in clear, and nothing under the app secret.
    for (const needle of [ACCESS_CODE, 'scrypt$', 'op@example.com', 'Workshop', 'enc:v1:', 'push.example.com', 'channel-secret']) {
      assert.ok(!res.body.includes(needle), needle);
    }
    const audit = (await call('admin', 'GET', '/api/audit')).json();
    const entry = audit.find((a: { action: string }) => a.action === 'backup.export');
    assert.deepEqual(entry.detail, { users: 2, printers: 1, printJobs: 2, pushSubscriptions: 1 });
  });
});

describe('backup import', () => {
  it('restores what was exported, replacing everything, and signs everyone out', async () => {
    const before = (await snapshot());
    const vapid = getVapidKeys().publicKey;
    const file = await exportBackup();

    // Change things after the backup.
    await db.run("UPDATE printers SET name = 'Renamed', access_code = ? WHERE id = 4", encrypt('00000000'));
    await db.run('DELETE FROM print_jobs');
    await db.run('DELETE FROM push_subscriptions');
    await db.run('DELETE FROM api_tokens');
    await db.run('DELETE FROM recovery_codes');
    await db.run('DELETE FROM passkeys');
    await db.run('DELETE FROM oidc_identities');
    await db.run('DELETE FROM app_settings');
    await db.run('UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, webauthn_id = NULL');
    assert.equal((await call('admin', 'POST', '/api/users', { username: 'later', password: PASSWORD })).statusCode, 200);

    const res = await importBackup('admin', file);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().counts, { users: 2, printers: 1, printJobs: 2, pushSubscriptions: 1 });
    assert.match(String(res.headers['set-cookie']), /bc_session=;/);

    assert.deepEqual((await snapshot()), before);
    assert.equal(getVapidKeys().publicKey, vapid);
    // Stored under the app secret again.
    assert.match(((await db.get('SELECT access_code FROM printers')) as { access_code: string }).access_code, /^enc:v1:/);
    // Every session ended; the backup's accounts sign in.
    assert.equal((await call('admin', 'GET', '/api/printers')).statusCode, 401);
    assert.equal((await call('operator', 'GET', '/api/printers')).statusCode, 401);
    await login('admin');
    // Two-factor authentication stays on: the password alone isn't enough.
    const operator = await call(null, 'POST', '/api/auth/login', { username: 'operator', password: PASSWORD });
    assert.equal(operator.statusCode, 200, operator.body);
    assert.equal(operator.json().twoFactor, true);
    assert.match(((await db.get('SELECT totp_secret FROM users WHERE id = 2')) as { totp_secret: string }).totp_secret, /^enc:v1:/);
    // API tokens keep working (only their hash is stored, not tied to APP_SECRET).
    const bearer = await app.inject({ method: 'GET', url: '/api/v1/printers', headers: { authorization: 'Bearer bc_test-token' } });
    assert.equal(bearer.statusCode, 200, bearer.body);
    assert.equal((await call(null, 'POST', '/api/auth/login', { username: 'later', password: PASSWORD })).statusCode, 401);
    // The printer reconnects with the restored settings.
    assert.equal(manager.get(4)?.connection.row.access_code, ACCESS_CODE);
    // On SQLite a safety copy of the database was taken first (PostgreSQL: the operator's pg_dump).
    const safety = db.dialect === 'sqlite' ? 'bambu-controller.db.bak-restore' : null;
    if (safety) assert.ok(fs.existsSync(`${dbPath}.bak-restore`));
    const audit = (await call('admin', 'GET', '/api/audit')).json();
    const entry = audit.find((a: { action: string; outcome: string }) => a.action === 'backup.import' && a.outcome === 'success');
    assert.equal(entry.username, 'admin');
    assert.equal(entry.detail.safetyBackup, safety);
  });

  it('accepts an uncompressed backup and a gzipped file', async () => {
    const plain = await exportBackup({ passphrase: PASSPHRASE, compress: false });
    assert.equal(JSON.parse(plain.toString()).compression, 'none');
    let res = await importBackup('admin', plain);
    assert.equal(res.statusCode, 200, res.body);
    await login('admin');
    res = await importBackup('admin', zlib.gzipSync(await exportBackup()));
    assert.equal(res.statusCode, 200, res.body);
    await login('admin');
  });

  it('refuses a wrong passphrase and changes nothing', async () => {
    const file = await exportBackup();
    assert.equal((await call('admin', 'POST', '/api/users', { username: 'kept', password: PASSWORD })).statusCode, 200);
    const users = (await userCount());
    const res = await importBackup('admin', file, 'not the right passphrase');
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'Wrong passphrase for this backup');
    assert.equal((await userCount()), users);
    assert.equal((await call('admin', 'GET', '/api/printers')).statusCode, 200);
    const audit = (await call('admin', 'GET', '/api/audit')).json();
    const entry = audit.find((a: { action: string; outcome: string }) => a.action === 'backup.import' && a.outcome === 'failure');
    assert.deepEqual(entry.detail, { reason: 'passphrase' });
  });

  it('refuses a tampered file', async () => {
    const file = JSON.parse((await exportBackup()).toString());
    const users = (await userCount());

    // A flipped bit in the ciphertext.
    const payload = Buffer.from(file.payload, 'base64');
    payload[10]! ^= 1;
    let res = await importBackup('admin', Buffer.from(JSON.stringify({ ...file, payload: payload.toString('base64') })));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'The backup file is damaged or was modified');

    // An edited header (authenticated as the cipher's additional data).
    res = await importBackup('admin', Buffer.from(JSON.stringify({ ...file, appVersion: '9.9.9', createdAt: 1 })));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'The backup file is damaged or was modified');

    // Shapes are checked before anything is decrypted.
    res = await importBackup('admin', Buffer.from(JSON.stringify({ ...file, extra: true })));
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /not a valid backup file \(unexpected field "extra"/);
    res = await importBackup('admin', Buffer.from(JSON.stringify({ ...file, kdf: { ...file.kdf, N: 1 << 30 } })));
    assert.match(res.json().error, /unsupported key derivation/);
    res = await importBackup('admin', Buffer.from('not json at all'));
    assert.match(res.json().error, /not a valid backup file \(not JSON\)/);
    res = await importBackup('admin', undefined);
    assert.equal(res.json().error, 'No backup file provided');

    assert.equal((await userCount()), users);
    assert.equal((await call('admin', 'GET', '/api/printers')).statusCode, 200);
  });

  it('refuses a backup from a newer schema or format', async () => {
    const file = JSON.parse((await exportBackup()).toString());
    let res = await importBackup('admin', Buffer.from(JSON.stringify({ ...file, schemaVersion: LATEST_VERSION + 1 })));
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /newer database \(schema \d+, this server supports up to \d+\): upgrade this server first/);
    res = await importBackup('admin', Buffer.from(JSON.stringify({ ...file, formatVersion: BACKUP_FORMAT_VERSION + 1 })));
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /made by a newer version/);
  });

  it('restores a backup from before API tokens (schema 3) with no tokens', async () => {
    const file = reseal(await exportBackup(), (data, header) => {
      delete data.apiTokens;
      delete data.recoveryCodes;
      delete data.recoveryKeyId;
      delete data.passkeys;
      delete data.oidcIdentities;
      delete data.appSettings;
      delete data.notificationChannels;
      withoutSchema8(data);
      for (const user of data.users as Record<string, unknown>[]) {
        delete user.totp_secret;
        delete user.totp_last_step;
        delete user.totp_enabled_at;
        delete user.webauthn_id;
      }
      header.schemaVersion = 3;
    });
    const res = await importBackup('admin', file);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await snapshot()).tokens.length, 0);
    assert.equal((await snapshot()).recoveryCodes.length, 0);
    await login('admin');
    // ...but a schema 4+ backup must carry the table.
    const missing = reseal(await exportBackup(), (data) => {
      delete data.apiTokens;
    });
    const refused = await importBackup('admin', missing);
    assert.equal(refused.statusCode, 400);
    assert.match(refused.json().error, /missing field "apiTokens"/);
  });

  it('restores a backup from before passkeys and OIDC (schema 5) with none, and refuses unknown settings', async () => {
    const file = reseal(await exportBackup(), (data, header) => {
      delete data.passkeys;
      delete data.oidcIdentities;
      delete data.appSettings;
      delete data.notificationChannels;
      withoutSchema8(data);
      for (const user of data.users as Record<string, unknown>[]) delete user.webauthn_id;
      header.schemaVersion = 5;
    });
    const res = await importBackup('admin', file);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await snapshot()).passkeys.length, 0);
    assert.equal((await snapshot()).oidcIdentities.length, 0);
    assert.equal((await snapshot()).settings.length, 0);
    assert.equal((await snapshot()).channels.length, 0);
    await login('admin');

    const bad = reseal(await exportBackup(), (data) => {
      data.appSettings = [{ key: 'require_2fa', value: '"everyone"' }];
    });
    const refused = await importBackup('admin', bad);
    assert.equal(refused.statusCode, 400);
    assert.match(refused.json().error, /unknown setting require_2fa/);
  });

  it('leaves out recovery codes hashed under another APP_SECRET, keeping 2FA on', async () => {
    await db.run('UPDATE users SET totp_secret = ?, totp_enabled_at = 70 WHERE id = 2', encrypt('JBSWY3DPEHPK3PXP'));
    await db.run('INSERT INTO recovery_codes (user_id, code_hash) VALUES (2, ?)', keyedHash('recovery-code', 'aaaa-bbbb-cccc'));
    const file = reseal(await exportBackup(), (data) => {
      data.recoveryKeyId = 'from-another-server';
    });
    const res = await importBackup('admin', file);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await snapshot()).recoveryCodes.length, 0);
    assert.ok(((await db.get('SELECT totp_enabled_at FROM users WHERE id = 2')) as { totp_enabled_at: number | null }).totp_enabled_at);
    await login('admin');
  });

  it('restores under a different APP_SECRET', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bambu-controller-restore-'));
    try {
      const backupFile = path.join(tmp, 'backup.json');
      fs.writeFileSync(backupFile, await exportBackup());
      const dataDir = path.join(tmp, 'data');
      const child = path.join(import.meta.dirname, 'helpers', 'restore-elsewhere.ts');
      const { stdout } = await promisify(execFile)(process.execPath, [child, backupFile, PASSPHRASE], {
        // Its own SQLite database in its own DATA_DIR (with test:postgres, a PostgreSQL backup restored into SQLite).
        env: { ...withoutDatabase(process.env), DATA_DIR: dataDir, APP_SECRET: 'a-completely-different-app-secret', LOG_LEVEL: 'silent' },
      });
      const result = JSON.parse(stdout.trim().split('\n').at(-1)!);
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.equal(result.accessCode, ACCESS_CODE);
      assert.equal(result.adminLogin, 200);
      // Re-encrypted under the other secret: this server's key can't read it.
      assert.match(result.stored, /^enc:v1:/);
      assert.throws(() => decrypt(result.stored), /Could not decrypt/);
      assert.notEqual(config.appSecret, 'a-completely-different-app-secret');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
