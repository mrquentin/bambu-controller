import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

/** config.ts reads the environment at import time, so run code in a child process. */
function runModule(env: Record<string, string>, module: string, code: string): string {
  const url = new URL(module, import.meta.url).href;
  return execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `const m = await import(${JSON.stringify(url)}); ${code}`],
    { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function loadConfig(env: Record<string, string>) {
  return JSON.parse(runModule(env, '../server/config.ts', 'console.log(JSON.stringify(m.config));'));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bambu-controller-secret-file-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let fileCount = 0;
function secretFile(contents: string): string {
  const file = path.join(tmp, `secret-${++fileCount}`);
  fs.writeFileSync(file, contents);
  return file;
}

describe('configuration from environment variables', () => {
  it('uses defaults when variables are unset', () => {
    const c = loadConfig({});
    assert.equal(c.port, 8080);
    assert.equal(c.sessionIdleMs, 72 * 3600_000);
    assert.equal(c.cookieSecure, false);
  });

  it('treats empty values as unset (Unraid passes blank template fields)', () => {
    const c = loadConfig({ PORT: '', SESSION_IDLE_HOURS: '', SESSION_TTL_DAYS: ' ', DATA_DIR: '', RATE_LIMIT_PER_MINUTE: '' });
    assert.equal(c.port, 8080);
    assert.equal(c.sessionIdleMs, 72 * 3600_000);
    assert.equal(c.sessionTtlMs, 30 * 24 * 3600_000);
    assert.equal(c.rateLimitPerMinute, 600);
    assert.equal(c.dataDir, path.resolve('./data'));
  });

  it('reads explicit values', () => {
    const c = loadConfig({ PORT: '9090', SESSION_IDLE_HOURS: '12', COOKIE_SECURE: 'TRUE' });
    assert.equal(c.port, 9090);
    assert.equal(c.sessionIdleMs, 12 * 3600_000);
    assert.equal(c.cookieSecure, true);
  });

  it('trusts only the named proxies in X-Forwarded-For (TRUST_PROXY)', () => {
    assert.equal(loadConfig({}).trustProxy, false);
    assert.equal(loadConfig({ TRUST_PROXY: 'false' }).trustProxy, false);
    // true: the one proxy in front of the app, never every hop (any client could pick its IP).
    assert.equal(loadConfig({ TRUST_PROXY: 'true' }).trustProxy, 1);
    assert.equal(loadConfig({ TRUST_PROXY: '2' }).trustProxy, 2);
    assert.deepEqual(loadConfig({ TRUST_PROXY: '172.18.0.0/16, 10.0.0.5' }).trustProxy, ['172.18.0.0/16', '10.0.0.5/32']);
    assert.throws(() => loadConfig({ TRUST_PROXY: '0' }), /Invalid TRUST_PROXY/);
    assert.throws(() => loadConfig({ TRUST_PROXY: 'yes' }), /Invalid TRUST_PROXY entry/);
    assert.throws(() => loadConfig({ TRUST_PROXY: '0.0.0.0/0' }), /TRUST_PROXY must not trust every address/);
  });

  it('rejects invalid numbers instead of silently using 0', () => {
    assert.throws(() => loadConfig({ PORT: 'abc' }), /Invalid PORT/);
    assert.throws(() => loadConfig({ SESSION_IDLE_HOURS: '0' }), /Invalid SESSION_IDLE_HOURS/);
  });

  it('requires a long enough APP_SECRET and keeps it exactly as given', () => {
    assert.throws(() => loadConfig({ APP_SECRET: 'too-short' }), /APP_SECRET must be at least 16 characters/);
    assert.equal(loadConfig({ APP_SECRET: ' a secret, spaces kept ' }).appSecret, ' a secret, spaces kept ');
    assert.equal(loadConfig({ APP_SECRET: '  ' }).appSecret, null);
  });

  describe('email (SMTP_* and PUBLIC_URL)', () => {
    const SMTP = { SMTP_HOST: 'mail.example.com', SMTP_FROM: 'Printers <p@example.com>', PUBLIC_URL: 'https://printers.example.com' };

    it('is off without SMTP_HOST, including blank Unraid fields', () => {
      const c = loadConfig({ SMTP_HOST: '', SMTP_PORT: '', SMTP_FROM: '', PUBLIC_URL: '' });
      assert.equal(c.smtp, null);
      assert.equal(c.publicUrl, null);
    });

    it('reads the settings with defaults (port 587, auto TLS)', () => {
      const c = loadConfig({ ...SMTP, PUBLIC_URL: 'https://printers.example.com/', SMTP_USER: 'bot', SMTP_PASSWORD: 'p@ss:word' });
      assert.deepEqual(c.smtp, {
        host: 'mail.example.com',
        port: 587,
        tls: 'auto',
        user: 'bot',
        password: 'p@ss:word',
        from: 'Printers <p@example.com>',
      });
      assert.equal(c.publicUrl, 'https://printers.example.com');
    });

    it('reads the password from SMTP_PASSWORD_FILE', () => {
      const c = loadConfig({ ...SMTP, SMTP_USER: 'bot', SMTP_PASSWORD_FILE: secretFile('from-file\n') });
      assert.equal(c.smtp.password, 'from-file');
    });

    it('fails fast on incomplete or invalid settings', () => {
      assert.throws(() => loadConfig({ ...SMTP, SMTP_FROM: '' }), /SMTP_FROM is required/);
      assert.throws(() => loadConfig({ ...SMTP, PUBLIC_URL: '' }), /PUBLIC_URL is required/);
      assert.throws(() => loadConfig({ ...SMTP, SMTP_USER: 'bot' }), /SMTP_USER and SMTP_PASSWORD go together/);
      assert.throws(() => loadConfig({ ...SMTP, SMTP_TLS: 'maybe' }), /Invalid SMTP_TLS/);
      assert.throws(() => loadConfig({ SMTP_FROM: 'x@example.com' }), /need SMTP_HOST/);
      for (const url of ['printers.local', 'ftp://x', 'https://x/app', 'https://u:p@x', 'https://x/?a=1']) {
        assert.throws(() => loadConfig({ ...SMTP, PUBLIC_URL: url }), /Invalid PUBLIC_URL/, url);
      }
    });
  });

  describe('reverse-proxy sign-in (AUTH_PROXY_*)', () => {
    const PROXY = { AUTH_PROXY_HEADER: 'Remote-User', AUTH_PROXY_TRUSTED: '172.18.0.0/16' };

    it('is off without AUTH_PROXY_HEADER, including blank Unraid fields', () => {
      const c = loadConfig({ AUTH_PROXY_HEADER: '', AUTH_PROXY_TRUSTED: '', AUTH_PROXY_AUTO_CREATE: '', AUTH_PROXY_DEFAULT_ROLE: '' });
      assert.equal(c.proxyAuth, null);
    });

    it('reads the settings with defaults (no auto-creation, viewer)', () => {
      const c = loadConfig({ ...PROXY, AUTH_PROXY_TRUSTED: ' 172.18.0.0/16,10.0.0.5  FD00::/8 ' });
      assert.deepEqual(c.proxyAuth, {
        header: 'remote-user',
        trusted: ['172.18.0.0/16', '10.0.0.5/32', 'fd00::/8'],
        autoCreate: false,
        defaultRole: 'viewer',
        emailHeader: null,
        groupsHeader: null,
        roleGroups: { admin: [], operator: [], viewer: [] },
      });
    });

    it('reads auto-creation, email and group mapping', () => {
      const c = loadConfig({
        ...PROXY,
        AUTH_PROXY_AUTO_CREATE: 'true',
        AUTH_PROXY_DEFAULT_ROLE: 'operator',
        AUTH_PROXY_EMAIL_HEADER: 'Remote-Email',
        AUTH_PROXY_GROUPS_HEADER: 'Remote-Groups',
        AUTH_PROXY_ADMIN_GROUPS: 'admins, printer-admins',
        AUTH_PROXY_VIEWER_GROUPS: 'family',
      });
      assert.equal(c.proxyAuth.autoCreate, true);
      assert.equal(c.proxyAuth.defaultRole, 'operator');
      assert.equal(c.proxyAuth.emailHeader, 'remote-email');
      assert.equal(c.proxyAuth.groupsHeader, 'remote-groups');
      assert.deepEqual(c.proxyAuth.roleGroups, { admin: ['admins', 'printer-admins'], operator: [], viewer: ['family'] });
    });

    it('fails fast on incomplete or invalid settings', () => {
      assert.throws(() => loadConfig({ AUTH_PROXY_HEADER: 'Remote-User' }), /AUTH_PROXY_TRUSTED is required/);
      assert.throws(() => loadConfig({ AUTH_PROXY_TRUSTED: '10.0.0.1' }), /AUTH_PROXY_TRUSTED needs AUTH_PROXY_HEADER/);
      assert.throws(() => loadConfig({ AUTH_PROXY_AUTO_CREATE: 'true', AUTH_PROXY_EMAIL_HEADER: 'X' }), /need AUTH_PROXY_HEADER/);
      for (const trusted of ['10.0.0.300', '10.0.0.0/33', 'proxy.local', '10.0.0.0/8/1', 'fd00::/129', '10.0.0.0/x']) {
        assert.throws(() => loadConfig({ ...PROXY, AUTH_PROXY_TRUSTED: trusted }), /Invalid AUTH_PROXY_TRUSTED entry/, trusted);
      }
      assert.throws(() => loadConfig({ ...PROXY, AUTH_PROXY_TRUSTED: '0.0.0.0/0' }), /must not trust every address/);
      assert.throws(() => loadConfig({ ...PROXY, AUTH_PROXY_TRUSTED: '::/0' }), /must not trust every address/);
      assert.throws(() => loadConfig({ ...PROXY, AUTH_PROXY_HEADER: 'Remote User' }), /Invalid AUTH_PROXY_HEADER/);
      assert.throws(() => loadConfig({ ...PROXY, AUTH_PROXY_HEADER: 'Cookie' }), /Invalid AUTH_PROXY_HEADER/);
      assert.throws(() => loadConfig({ ...PROXY, AUTH_PROXY_DEFAULT_ROLE: 'root' }), /Invalid AUTH_PROXY_DEFAULT_ROLE/);
      assert.throws(() => loadConfig({ ...PROXY, AUTH_PROXY_ADMIN_GROUPS: 'admins' }), /need AUTH_PROXY_GROUPS_HEADER/);
      assert.throws(() => loadConfig({ ...PROXY, AUTH_PROXY_GROUPS_HEADER: 'Remote-Groups' }), /needs at least one of/);
      assert.throws(() => loadConfig({ ...PROXY, AUTH_PROXY_EMAIL_HEADER: 'remote-user' }), /must differ from AUTH_PROXY_HEADER/);
    });

    it('accepts its settings left at their defaults while off (as container templates fill them in)', () => {
      const c = loadConfig({
        AUTH_PROXY_HEADER: '', AUTH_PROXY_AUTO_CREATE: 'false', AUTH_PROXY_DEFAULT_ROLE: 'viewer',
        OIDC_ISSUER: '', OIDC_LABEL: 'SSO', OIDC_SCOPES: 'openid profile email', OIDC_USERNAME_CLAIM: 'preferred_username',
        OIDC_AUTO_CREATE: 'false', OIDC_DEFAULT_ROLE: 'viewer', OIDC_2FA: 'local',
      });
      assert.equal(c.proxyAuth, null);
      assert.equal(c.oidc, null);
      assert.throws(() => loadConfig({ AUTH_PROXY_DEFAULT_ROLE: 'admin' }), /AUTH_PROXY_DEFAULT_ROLE needs AUTH_PROXY_HEADER/);
      assert.throws(() => loadConfig({ OIDC_2FA: 'provider' }), /OIDC_2FA needs OIDC_ISSUER/);
    });
  });

  describe('APP_SECRET_FILE', () => {
    const value = 'Zm9v YmFy+/base64-ish=='; // internal space on purpose

    it('reads the secret from the file', () => {
      assert.equal(loadConfig({ APP_SECRET_FILE: secretFile(value) }).appSecret, value);
    });

    it('strips a single trailing \\n or \\r\\n, and nothing else', () => {
      assert.equal(loadConfig({ APP_SECRET_FILE: secretFile(`${value}\n`) }).appSecret, value);
      assert.equal(loadConfig({ APP_SECRET_FILE: secretFile(`${value}\r\n`) }).appSecret, value);
      assert.equal(loadConfig({ APP_SECRET_FILE: secretFile(`  ${value} \n`) }).appSecret, `  ${value} `);
      assert.equal(loadConfig({ APP_SECRET_FILE: secretFile(`${value}\n\n`) }).appSecret, `${value}\n`);
      assert.equal(loadConfig({ APP_SECRET_FILE: secretFile(`\t${value}\t`) }).appSecret, `\t${value}\t`);
    });

    it('rejects APP_SECRET and APP_SECRET_FILE together', () => {
      assert.throws(
        () => loadConfig({ APP_SECRET: value, APP_SECRET_FILE: secretFile(value) }),
        /APP_SECRET and APP_SECRET_FILE are mutually exclusive/,
      );
    });

    it('treats a blank APP_SECRET or APP_SECRET_FILE as unset (Unraid blank fields)', () => {
      assert.equal(loadConfig({ APP_SECRET: '', APP_SECRET_FILE: secretFile(value) }).appSecret, value);
      assert.equal(loadConfig({ APP_SECRET: value, APP_SECRET_FILE: ' ' }).appSecret, value);
    });

    it('fails on a missing or unreadable file instead of falling back to data/secret.key', () => {
      assert.throws(
        () => loadConfig({ APP_SECRET_FILE: path.join(tmp, 'does-not-exist') }),
        /APP_SECRET_FILE: cannot read .*does-not-exist \(ENOENT\)/,
      );
      assert.throws(() => loadConfig({ APP_SECRET_FILE: tmp }), /APP_SECRET_FILE: .* is not a regular file/);
    });

    it('fails on an empty file (a blank variable means unset, a blank file is a broken secret)', () => {
      for (const contents of ['', '\n', '  \r\n']) {
        assert.throws(() => loadConfig({ APP_SECRET_FILE: secretFile(contents) }), /APP_SECRET_FILE: .* is empty/);
      }
    });

    it('applies the minimum length to the file contents, without printing them', () => {
      assert.throws(
        () => loadConfig({ APP_SECRET_FILE: secretFile('too-short\n') }),
        (err: Error) => {
          assert.match(err.message, /APP_SECRET must be at least 16 characters \(read from APP_SECRET_FILE\)/);
          assert.doesNotMatch(err.message, /too-short/);
          return true;
        },
      );
    });

    it('refuses files over 64 KB', () => {
      assert.throws(
        () => loadConfig({ APP_SECRET_FILE: secretFile('x'.repeat(64 * 1024 + 1)) }),
        /APP_SECRET_FILE: .* is larger than 65536 bytes/,
      );
      assert.equal(loadConfig({ APP_SECRET_FILE: secretFile('x'.repeat(64 * 1024)) }).appSecret.length, 64 * 1024);
    });

    it('derives the same encryption key as the plain variable', () => {
      const key = (env: Record<string, string>) =>
        crypto.createHash('sha256').update(loadConfig(env).appSecret).digest('hex');
      const fromEnv = key({ APP_SECRET: value });
      assert.equal(key({ APP_SECRET_FILE: secretFile(`${value}\n`) }), fromEnv);
      assert.equal(key({ APP_SECRET_FILE: secretFile(`${value}\r\n`) }), fromEnv);

      // End to end: an access code encrypted with APP_SECRET decrypts with APP_SECRET_FILE.
      const encrypted = runModule({ APP_SECRET: value }, '../server/secrets.ts', 'console.log(m.encrypt("12345678"));');
      const decrypted = runModule(
        { APP_SECRET_FILE: secretFile(`${value}\n`) },
        '../server/secrets.ts',
        `console.log(m.decrypt(${JSON.stringify(encrypted)}));`,
      );
      assert.equal(decrypted, '12345678');
    });
  });
});

describe('MQTT bridge settings', () => {
  it('is off without MQTT_URL, and blank or default fields are fine (Unraid)', () => {
    assert.equal(loadConfig({}).mqtt, null);
    assert.equal(loadConfig({ MQTT_URL: '', MQTT_TOPIC_PREFIX: 'bambu-controller', MQTT_HA_DISCOVERY: 'true', MQTT_USERNAME: '' }).mqtt, null);
    assert.throws(() => loadConfig({ MQTT_USERNAME: 'ha' }), /MQTT_USERNAME needs MQTT_URL/);
    assert.throws(() => loadConfig({ MQTT_PASSWORD: 'x' }), /MQTT_PASSWORD needs MQTT_URL/);
  });

  it('reads the broker and topic settings with their defaults', () => {
    const file = secretFile('broker-password\n');
    const c = loadConfig({ MQTT_URL: 'mqtts://broker.lan:8883', MQTT_USERNAME: 'ha', MQTT_PASSWORD_FILE: file }).mqtt;
    assert.deepEqual(c, {
      url: 'mqtts://broker.lan:8883',
      username: 'ha',
      password: 'broker-password',
      clientId: 'bambu-controller',
      topicPrefix: 'bambu-controller',
      discoveryPrefix: 'homeassistant',
      caFile: null,
    });
    const off = loadConfig({ MQTT_URL: 'mqtt://broker.lan', MQTT_HA_DISCOVERY: 'false', MQTT_TOPIC_PREFIX: 'home/printers' }).mqtt;
    assert.equal(off.discoveryPrefix, null);
    assert.equal(off.topicPrefix, 'home/printers');
  });

  it('refuses unusable values', () => {
    assert.throws(() => loadConfig({ MQTT_URL: 'http://broker.lan' }), /expected mqtt:\/\//);
    assert.throws(() => loadConfig({ MQTT_URL: 'mqtt://user:pw@broker.lan' }), /must not contain credentials/);
    assert.throws(() => loadConfig({ MQTT_URL: 'mqtt://broker.lan', MQTT_PASSWORD: 'x' }), /MQTT_PASSWORD needs MQTT_USERNAME/);
    assert.throws(() => loadConfig({ MQTT_URL: 'mqtt://broker.lan', MQTT_TOPIC_PREFIX: 'printers/#' }), /Invalid MQTT_TOPIC_PREFIX/);
    assert.throws(() => loadConfig({ MQTT_URL: 'mqtt://broker.lan', MQTT_TOPIC_PREFIX: '/printers' }), /Invalid MQTT_TOPIC_PREFIX/);
    assert.throws(() => loadConfig({ MQTT_URL: 'mqtt://broker.lan', MQTT_HA_DISCOVERY: 'yes' }), /Invalid MQTT_HA_DISCOVERY/);
  });
});

describe('database settings', () => {
  it('uses SQLite without DATABASE_URL, and refuses its companions alone', () => {
    assert.equal(loadConfig({}).database, null);
    assert.equal(loadConfig({ DATABASE_URL: '', DATABASE_POOL_SIZE: '10', DATABASE_CA_FILE: '' }).database, null);
    assert.throws(() => loadConfig({ DATABASE_PASSWORD: 'x' }), /DATABASE_PASSWORD needs DATABASE_URL/);
    assert.throws(() => loadConfig({ DATABASE_POOL_SIZE: '4' }), /DATABASE_POOL_SIZE needs DATABASE_URL/);
  });

  it('reads the PostgreSQL server, with the password from a file', () => {
    const file = secretFile('pg-secret\n');
    const c = loadConfig({ DATABASE_URL: 'postgresql://bambu@db.lan/printers', DATABASE_PASSWORD_FILE: file }).database;
    assert.deepEqual(c, { host: 'db.lan', port: 5432, database: 'printers', user: 'bambu', password: 'pg-secret', ssl: null, poolSize: 10 });
  });

  it('maps sslmode like libpq, and a CA file implies verify-full', () => {
    const ssl = (env: Record<string, string>) => loadConfig({ DATABASE_URL: 'postgres://u@h:6543/d', ...env }).database.ssl;
    assert.equal(ssl({}), null);
    assert.deepEqual(ssl({ DATABASE_URL: 'postgres://u@h/d?sslmode=require' }), { verify: false, checkHostname: false, caFile: null });
    assert.deepEqual(ssl({ DATABASE_URL: 'postgres://u@h/d?sslmode=verify-ca' }), { verify: true, checkHostname: false, caFile: null });
    assert.deepEqual(ssl({ DATABASE_CA_FILE: '/ca.pem' }), { verify: true, checkHostname: true, caFile: '/ca.pem' });
    assert.equal(loadConfig({ DATABASE_URL: 'postgres://u@[::1]:6543/d' }).database.host, '::1');
  });

  it('rejects bad values with a clear message', () => {
    assert.throws(() => loadConfig({ DATABASE_URL: 'mysql://u@h/d' }), /only PostgreSQL is supported/);
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgres://u:pw@h/d' }), /must not contain the password/);
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgres://h/d' }), /a user, host and database are needed/);
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgres://u@h/' }), /a user, host and database are needed/);
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgres://u@h/d?application_name=x' }), /unsupported parameter "application_name"/);
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgres://u@h/d?sslmode=prefer' }), /sslmode="prefer"/);
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgres://u@h/d?sslmode=require', DATABASE_CA_FILE: '/ca.pem' }), /DATABASE_CA_FILE needs sslmode=verify-full/);
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgres://u@h/d', DATABASE_POOL_SIZE: '0' }), /Invalid DATABASE_POOL_SIZE/);
  });
});
