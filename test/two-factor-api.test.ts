import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { AuditRecord, RecoveryCodes, TwoFactorSetup, UserInfo } from '../shared/api.ts';
import { buildApp } from '../server/app.ts';
import { db } from '../server/db.ts';
import { base32Decode, hotp, timeStep } from '../server/totp.ts';

/** Two-factor authentication: enrollment, two-step sign-in, recovery codes, replay, disabling, admin reset. */
let app: FastifyInstance;
const PASSWORD = 'Sup3r-Secret!';
const cookies: Record<string, string> = {};
const secrets: Record<string, string> = {};
/** Each test signs in from its own address, so lockouts and rate limits don't leak between tests. */
let ipCounter = 10;
const nextIp = () => `192.0.2.${ipCounter++}`;

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

function call(as: string | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, ip = '127.0.0.1') {
  const headers: Record<string, string> = { 'x-requested-with': 'test' };
  if (payload) headers['content-type'] = 'application/json';
  if (as) headers.cookie = cookies[as]!;
  return app.inject({ method, url, headers, payload, remoteAddress: ip });
}

/** The code the authenticator app shows `offset` steps from now. */
const codeFor = (username: string, offset = 0) => hotp(base32Decode(secrets[username]!), timeStep(Date.now()) + offset);

const login = (username: string, ip: string, password = PASSWORD) =>
  call(null, 'POST', '/api/auth/login', { username, password }, ip);

async function createUser(username: string) {
  const res = await call('admin', 'POST', '/api/users', { username, password: PASSWORD, role: 'operator' });
  assert.equal(res.statusCode, 200, res.body);
  const signedIn = await login(username, nextIp());
  cookies[username] = cookieOf(signedIn);
}

async function enroll(username: string): Promise<string[]> {
  const setup = await call(username, 'POST', '/api/auth/2fa/setup', { password: PASSWORD });
  assert.equal(setup.statusCode, 200, setup.body);
  secrets[username] = (setup.json() as TwoFactorSetup).secret;
  const enabled = await call(username, 'POST', '/api/auth/2fa/enable', { code: codeFor(username) });
  assert.equal(enabled.statusCode, 200, enabled.body);
  return (enabled.json() as RecoveryCodes).recoveryCodes;
}

/** Let the next accepted code be a fresh step: forget which step was used last. */
const forgetLastStep = async (username: string) => (await db.run('UPDATE users SET totp_last_step = NULL WHERE username = ?', username));

const auditActions = async () => ((await call('admin', 'GET', '/api/audit')).json() as AuditRecord[]);

before(async () => {
  app = await buildApp();
  await app.ready();
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'test' },
    payload: { username: 'admin', password: PASSWORD },
  });
  cookies.admin = cookieOf(res);
});

after(async () => {
  await app.close();
});

describe('enrollment', () => {
  it('needs the password, then a code from the new key', async () => {
    await createUser('alice');
    const status = (await call('alice', 'GET', '/api/auth/2fa')).json();
    assert.deepEqual(status, { enabled: false, enabledAt: null, recoveryCodesLeft: 0, passkeys: 0, required: false, password: true });

    const wrongPassword = await call('alice', 'POST', '/api/auth/2fa/setup', { password: 'nope' });
    assert.equal(wrongPassword.statusCode, 400);

    const setup = await call('alice', 'POST', '/api/auth/2fa/setup', { password: PASSWORD });
    assert.equal(setup.statusCode, 200);
    const body = setup.json() as TwoFactorSetup;
    assert.match(body.secret, /^[A-Z2-7]{32}$/);
    assert.ok(body.uri.startsWith('otpauth://totp/Bambu%20Controller:alice?'));
    assert.ok(body.uri.includes(`secret=${body.secret}`));
    assert.match(body.qrSvg, /^<svg/);
    secrets.alice = body.secret;

    // The key is stored encrypted, never in clear.
    const stored = (await db.get('SELECT totp_pending_secret, totp_secret FROM users WHERE username = ?', 'alice')) as Record<string, string | null>;
    assert.ok(stored.totp_pending_secret!.startsWith('enc:v1:'));
    assert.ok(!stored.totp_pending_secret!.includes(body.secret));
    assert.equal(stored.totp_secret, null);

    const wrong = await call('alice', 'POST', '/api/auth/2fa/enable', { code: '000000' === codeFor('alice') ? '111111' : '000000' });
    assert.equal(wrong.statusCode, 400);
    assert.equal((await call('alice', 'GET', '/api/auth/2fa')).json().enabled, false);

    const enabled = await call('alice', 'POST', '/api/auth/2fa/enable', { code: codeFor('alice') });
    assert.equal(enabled.statusCode, 200);
    const { recoveryCodes } = enabled.json() as RecoveryCodes;
    assert.equal(recoveryCodes.length, 10);
    const status2 = (await call('alice', 'GET', '/api/auth/2fa')).json();
    assert.equal(status2.enabled, true);
    assert.equal(status2.recoveryCodesLeft, 10);

    // Recovery codes are stored as keyed hashes only.
    const hashes = (await db.all('SELECT code_hash FROM recovery_codes r JOIN users u ON u.id = r.user_id WHERE u.username = ?', 'alice')) as { code_hash: string }[];
    assert.equal(hashes.length, 10);
    for (const { code_hash } of hashes) assert.ok(!recoveryCodes.some((c) => code_hash.includes(c.replace(/-/g, ''))));

    // Setting up again while it's on is refused.
    assert.equal((await call('alice', 'POST', '/api/auth/2fa/setup', { password: PASSWORD })).statusCode, 409);

    const actions = (await auditActions()).filter((a) => a.username === 'alice').map((a) => `${a.action}:${a.outcome}`);
    assert.ok(actions.includes('auth.2fa_enable:success'));
    assert.ok(actions.includes('auth.2fa_enable:failure'));
  });

  it('shows the 2FA state in the user list', async () => {
    const users = (await call('admin', 'GET', '/api/users')).json() as UserInfo[];
    assert.equal(users.find((u) => u.username === 'alice')!.twoFactor, true);
    assert.equal(users.find((u) => u.username === 'admin')!.twoFactor, false);
  });
});

describe('signing in', () => {
  it('takes two steps: the password gives a challenge, the code a session', async () => {
    const ip = nextIp();
    const first = await login('alice', ip);
    assert.equal(first.statusCode, 200);
    const body = first.json();
    assert.equal(body.twoFactor, true);
    assert.equal(typeof body.challenge, 'string');
    assert.ok(body.expiresAt > Date.now());
    assert.equal(first.headers['set-cookie'], undefined, 'no session before the code');

    await forgetLastStep('alice');
    const second = await call(null, 'POST', '/api/auth/login/2fa', { challenge: body.challenge, code: codeFor('alice') }, ip);
    assert.equal(second.statusCode, 200, second.body);
    cookies.alice = cookieOf(second);
    assert.equal((await call('alice', 'GET', '/api/auth/state')).json().user.username, 'alice');

    // The challenge works once.
    const again = await call(null, 'POST', '/api/auth/login/2fa', { challenge: body.challenge, code: codeFor('alice', 1) }, ip);
    assert.equal(again.statusCode, 401);
  });

  it('refuses a code already used (same time step), then accepts the next step', async () => {
    const ip = nextIp();
    await forgetLastStep('alice');
    const code = codeFor('alice');
    const a = (await login('alice', ip)).json();
    assert.equal((await call(null, 'POST', '/api/auth/login/2fa', { challenge: a.challenge, code }, ip)).statusCode, 200);

    const b = (await login('alice', ip)).json();
    const replay = await call(null, 'POST', '/api/auth/login/2fa', { challenge: b.challenge, code }, ip);
    assert.equal(replay.statusCode, 400);
    assert.equal(replay.json().error, 'Invalid code');
    // An older step is refused too once a newer one was used.
    assert.equal((await call(null, 'POST', '/api/auth/login/2fa', { challenge: b.challenge, code: codeFor('alice', -1) }, ip)).statusCode, 400);
    const next = await call(null, 'POST', '/api/auth/login/2fa', { challenge: b.challenge, code: codeFor('alice', 1) }, ip);
    assert.equal(next.statusCode, 200, next.body);

    const failures = (await auditActions()).filter((r) => r.action === 'auth.login_2fa' && r.outcome === 'failure' && r.username === 'alice');
    assert.ok(failures.length >= 2);
  });

  it('accepts each recovery code once, in any case and with or without dashes', async () => {
    await createUser('bob');
    const codes = await enroll('bob');
    const ip = nextIp();
    const a = (await login('bob', ip)).json();
    const typed = codes[0]!.toLowerCase().replace(/-/g, ' ');
    const ok = await call(null, 'POST', '/api/auth/login/2fa', { challenge: a.challenge, code: typed }, ip);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal((await call('admin', 'GET', '/api/audit')).json()[0].detail.recoveryCodesLeft, 9);

    const b = (await login('bob', ip)).json();
    assert.equal((await call(null, 'POST', '/api/auth/login/2fa', { challenge: b.challenge, code: codes[0] }, ip)).statusCode, 400);
    assert.equal((await call(null, 'POST', '/api/auth/login/2fa', { challenge: b.challenge, code: codes[1] }, ip)).statusCode, 200);
  });

  it('drops the challenge after 5 wrong codes', async () => {
    await createUser('carol');
    await enroll('carol');
    const ip = nextIp();
    const { challenge } = (await login('carol', ip)).json();
    for (let i = 0; i < 4; i++) {
      assert.equal((await call(null, 'POST', '/api/auth/login/2fa', { challenge, code: '12345x' }, ip)).statusCode, 400);
    }
    const last = await call(null, 'POST', '/api/auth/login/2fa', { challenge, code: '99999x' }, ip);
    assert.equal(last.statusCode, 401);
    assert.match(last.json().error, /password again/);
    await forgetLastStep('carol');
    const late = await call(null, 'POST', '/api/auth/login/2fa', { challenge, code: codeFor('carol') }, ip);
    assert.equal(late.statusCode, 401);
    // Wrong codes counted towards the account lockout as well.
    assert.equal((await login('carol', nextIp())).statusCode, 429);
  });

  it('a wrong password never reveals whether 2FA is on', async () => {
    const res = await login('alice', nextIp(), 'wrong-password');
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error, 'Invalid username or password');
  });

  it('refuses unknown or malformed challenges', async () => {
    const ip = nextIp();
    assert.equal((await call(null, 'POST', '/api/auth/login/2fa', { challenge: 'nope', code: '123456' }, ip)).statusCode, 401);
    assert.equal((await call(null, 'POST', '/api/auth/login/2fa', { challenge: 'x'.repeat(200), code: '123456' }, ip)).statusCode, 400);
  });
});

describe('managing 2FA', () => {
  it('replaces recovery codes with the password and a code', async () => {
    await forgetLastStep('alice');
    const bad = await call('alice', 'POST', '/api/auth/2fa/recovery-codes', { password: PASSWORD, code: '000000' === codeFor('alice') ? '111111' : '000000' });
    assert.equal(bad.statusCode, 400);
    const res = await call('alice', 'POST', '/api/auth/2fa/recovery-codes', { password: PASSWORD, code: codeFor('alice') });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((res.json() as RecoveryCodes).recoveryCodes.length, 10);
  });

  it('turning it off needs the password and a code', async () => {
    await forgetLastStep('alice');
    const noPassword = await call('alice', 'POST', '/api/auth/2fa/disable', { password: 'wrong', code: codeFor('alice') });
    assert.equal(noPassword.statusCode, 400);
    assert.equal(noPassword.json().error, 'Current password is incorrect');
    const noCode = await call('alice', 'POST', '/api/auth/2fa/disable', { password: PASSWORD, code: '12345' });
    assert.equal(noCode.statusCode, 400);
    assert.equal(noCode.json().error, 'Invalid code');
    assert.equal((await call('alice', 'POST', '/api/auth/2fa/disable', { password: PASSWORD })).statusCode, 400);

    const ok = await call('alice', 'POST', '/api/auth/2fa/disable', { password: PASSWORD, code: codeFor('alice') });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual((await call('alice', 'GET', '/api/auth/2fa')).json(), { enabled: false, enabledAt: null, recoveryCodesLeft: 0, passkeys: 0, required: false, password: true });
    assert.equal((await login('alice', nextIp())).json().ok, true);

    const actions = (await auditActions()).filter((a) => a.action === 'auth.2fa_disable').map((a) => a.outcome);
    assert.deepEqual(actions.sort(), ['failure', 'failure', 'success']);
  });

  it('admins reset another user’s 2FA (audited); not their own, and not for other roles', async () => {
    const users = (await call('admin', 'GET', '/api/users')).json() as UserInfo[];
    const bob = users.find((u) => u.username === 'bob')!;
    const admin = users.find((u) => u.username === 'admin')!;

    assert.equal((await call('alice', 'DELETE', `/api/users/${bob.id}/2fa`)).statusCode, 403);
    assert.equal((await call('admin', 'DELETE', `/api/users/${admin.id}/2fa`)).statusCode, 400);
    assert.equal((await call('admin', 'DELETE', '/api/users/9999/2fa')).statusCode, 404);

    assert.equal((await call('bob', 'GET', '/api/auth/2fa')).statusCode, 200);
    const res = await call('admin', 'DELETE', `/api/users/${bob.id}/2fa`);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await call('admin', 'DELETE', `/api/users/${bob.id}/2fa`)).statusCode, 409);
    // A lost device may still hold a session: the reset signs every session out.
    assert.equal((await call('bob', 'GET', '/api/auth/2fa')).statusCode, 401);
    const again = await login('bob', nextIp());
    assert.equal(again.json().ok, true);
    cookies.bob = cookieOf(again);
    const n = (await db.get('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?', bob.id)) as { n: number };
    assert.equal(n.n, 0);

    const entry = (await auditActions()).find((a) => a.action === 'user.2fa_reset')!;
    assert.equal(entry.username, 'admin');
    assert.deepEqual(entry.detail, { target: 'bob', totp: true, passkeys: 0 });
  });
});

describe('API tokens', () => {
  it('can read the 2FA state but not change it, nor reset another user’s', async () => {
    const created = await call('admin', 'POST', '/api/tokens', { name: 'script', role: 'admin' });
    assert.equal(created.statusCode, 200, created.body);
    const bearer = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${created.json().token}`, ...(payload ? { 'content-type': 'application/json' } : {}) },
        payload,
      });
    assert.equal((await bearer('GET', '/api/v1/auth/2fa')).statusCode, 200);
    for (const [url, payload] of [
      ['/api/v1/auth/2fa/setup', { password: PASSWORD }],
      ['/api/v1/auth/2fa/enable', { code: '123456' }],
      ['/api/v1/auth/2fa/disable', { password: PASSWORD, code: '123456' }],
      ['/api/v1/auth/2fa/recovery-codes', { password: PASSWORD, code: '123456' }],
    ] as const) {
      assert.equal((await bearer('POST', url, payload)).statusCode, 403, url);
    }
    const bob = (await db.get("SELECT id FROM users WHERE username != 'admin' LIMIT 1")) as { id: number };
    assert.equal((await bearer('DELETE', `/api/v1/users/${bob.id}/2fa`)).statusCode, 403);
  });
});
