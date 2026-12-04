import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { AuditRecord, LoginPolicyInfo, TwoFactorSetup, TwoFactorStatus, UserInfo } from '../shared/api.ts';
import { buildApp } from '../server/app.ts';
import { db } from '../server/db.ts';
import { base32Decode, hotp, timeStep } from '../server/totp.ts';

/** The admin's two-factor policy: who must use 2FA, and what a session without it can still do. */
let app: FastifyInstance;
const PASSWORD = 'Sup3r-Secret!';
const cookies: Record<string, string> = {};
const secrets: Record<string, string> = {};
let ipCounter = 1;
const nextIp = () => `10.2.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

function call(as: string | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const headers: Record<string, string> = { 'x-requested-with': 'test' };
  if (payload) headers['content-type'] = 'application/json';
  if (as) headers.cookie = cookies[as]!;
  return app.inject({ method, url, headers, payload, remoteAddress: nextIp() });
}

const codeFor = (username: string) => hotp(base32Decode(secrets[username]!), timeStep(Date.now()));

async function createUser(username: string, role: string) {
  const res = await call('admin', 'POST', '/api/users', { username, password: PASSWORD, role });
  assert.equal(res.statusCode, 200, res.body);
  cookies[username] = cookieOf(await call(null, 'POST', '/api/auth/login', { username, password: PASSWORD }));
}

async function enroll(username: string) {
  const setup = await call(username, 'POST', '/api/auth/2fa/setup', { password: PASSWORD });
  assert.equal(setup.statusCode, 200, setup.body);
  secrets[username] = (setup.json() as TwoFactorSetup).secret;
  const enabled = await call(username, 'POST', '/api/auth/2fa/enable', { code: codeFor(username) });
  assert.equal(enabled.statusCode, 200, enabled.body);
}

const setPolicy = (as: string, requireTwoFactor: string) => call(as, 'PUT', '/api/auth/policy', { requireTwoFactor });
const me = async (as: string) => (await call(as, 'GET', '/api/auth/state')).json().user;
const users = async () => (await call('admin', 'GET', '/api/users')).json() as UserInfo[];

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
  await createUser('olivia', 'operator');
  await createUser('victor', 'viewer');
});

after(async () => {
  await app.close();
});

describe('setting the policy', () => {
  it('is off by default, and only admins read or change it', async () => {
    const policy = (await call('admin', 'GET', '/api/auth/policy')).json() as LoginPolicyInfo;
    assert.deepEqual(policy, { requireTwoFactor: 'none', oidc: null });
    assert.equal((await call('olivia', 'GET', '/api/auth/policy')).statusCode, 403);
    assert.equal((await setPolicy('olivia', 'none')).statusCode, 403);
    assert.equal((await setPolicy('admin', 'everyone')).statusCode, 400);
  });

  it('needs the admin to have a second factor before covering their own role', async () => {
    const refused = await setPolicy('admin', 'admin');
    assert.equal(refused.statusCode, 409);
    assert.match(refused.json().error, /your own account first/);
    await enroll('admin');
    const res = await setPolicy('admin', 'admin');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { requireTwoFactor: 'admin' });
    const entry = ((await call('admin', 'GET', '/api/audit')).json() as AuditRecord[]).find((a) => a.action === 'settings.2fa_policy')!;
    assert.deepEqual(entry.detail, { from: 'none', to: 'admin', usersWithout2fa: 0 });
  });

  it('is refused to API tokens', async () => {
    const token = (await call('admin', 'POST', '/api/tokens', { name: 'script', role: 'admin' })).json().token;
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/auth/policy',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { requireTwoFactor: 'none' },
    });
    assert.equal(res.statusCode, 403);
  });
});

describe('enforcement', () => {
  it('"admin" leaves operators and viewers alone', async () => {
    assert.equal((await call('olivia', 'GET', '/api/printers')).statusCode, 200);
    assert.equal((await me('olivia')).twoFactorSetupRequired, undefined);
    assert.equal((await users()).find((u) => u.username === 'olivia')!.twoFactorMissing, false);
  });

  it('"operator" restricts operators without a second factor to setting one up, at once', async () => {
    const operatorToken = (await call('olivia', 'POST', '/api/tokens', { name: 'ha', role: 'operator' })).json().token;
    assert.equal((await setPolicy('admin', 'operator')).statusCode, 200);

    assert.equal((await me('olivia')).twoFactorSetupRequired, true);
    assert.equal((await me('victor')).twoFactorSetupRequired, undefined);
    assert.equal((await users()).find((u) => u.username === 'olivia')!.twoFactorMissing, true);

    const blocked = await call('olivia', 'GET', '/api/printers');
    assert.equal(blocked.statusCode, 403);
    assert.equal(blocked.json().twoFactorSetupRequired, true);
    assert.equal((await call('olivia', 'POST', '/api/tokens', { name: 'x', role: 'viewer' })).statusCode, 403);
    assert.equal((await call('victor', 'GET', '/api/printers')).statusCode, 200);

    // Existing API tokens keep working: the policy is about signing in.
    const viaToken = await app.inject({ method: 'GET', url: '/api/v1/printers', headers: { authorization: `Bearer ${operatorToken}` } });
    assert.equal(viaToken.statusCode, 200);

    // A new sign-in gets the same restricted session.
    cookies.olivia = cookieOf(await call(null, 'POST', '/api/auth/login', { username: 'olivia', password: PASSWORD }));
    const status = (await call('olivia', 'GET', '/api/auth/2fa')).json() as TwoFactorStatus;
    assert.equal(status.required, true);
    assert.equal((await call('olivia', 'GET', '/api/auth/passkeys')).statusCode, 200);

    await enroll('olivia');
    assert.equal((await me('olivia')).twoFactorSetupRequired, undefined);
    assert.equal((await call('olivia', 'GET', '/api/printers')).statusCode, 200);
  });

  it("refuses to remove the last second factor while it's required", async () => {
    const res = await call('olivia', 'POST', '/api/auth/2fa/disable', { password: PASSWORD, code: codeFor('olivia') });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /required/);
  });

  it('applies to a role change, and lifts with the policy', async () => {
    const victor = (await users()).find((u) => u.username === 'victor')!;
    assert.equal((await call('admin', 'PUT', `/api/users/${victor.id}/role`, { role: 'operator' })).statusCode, 200);
    assert.equal((await me('victor')).twoFactorSetupRequired, true);
    assert.equal((await setPolicy('admin', 'none')).statusCode, 200);
    assert.equal((await me('victor')).twoFactorSetupRequired, undefined);
    assert.equal((await call('victor', 'GET', '/api/printers')).statusCode, 200);
    // Without the policy, the last factor can go.
    db.prepare('UPDATE users SET totp_last_step = NULL WHERE username = ?').run('olivia');
    assert.equal((await call('olivia', 'POST', '/api/auth/2fa/disable', { password: PASSWORD, code: codeFor('olivia') })).statusCode, 200);
  });
});
