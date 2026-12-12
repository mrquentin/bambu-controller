import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { AuditRecord, UserInfo } from '../shared/api.ts';

/** Reverse-proxy forward-auth: the header counts only from a trusted proxy address. */
process.env.AUTH_PROXY_HEADER = 'Remote-User';
process.env.AUTH_PROXY_TRUSTED = '10.0.0.2, fd00:1::/64';
process.env.AUTH_PROXY_AUTO_CREATE = 'true';
process.env.AUTH_PROXY_DEFAULT_ROLE = 'operator';
process.env.AUTH_PROXY_EMAIL_HEADER = 'Remote-Email';
process.env.TRUST_PROXY = 'true';

// config.ts reads the environment when first imported: after the variables above.
const { buildApp } = await import('../server/app.ts');
const { config } = await import('../server/config.ts');
const { resetProxyAuditThrottle, roleFromGroups } = await import('../server/proxy-auth.ts');
const { createUser, findUser } = await import('../server/auth.ts');
const { createApiToken } = await import('../server/api-tokens.ts');
const { db } = await import('../server/db.ts');

let app: FastifyInstance;
const PASSWORD = 'Sup3r-Secret!';
const PROXY = '10.0.0.2';
const base = config.proxyAuth!;
let adminCookie = '';

function request(ip: string, headers: Record<string, string> = {}, url = '/api/auth/state') {
  return app.inject({ method: 'GET', url, headers, remoteAddress: ip });
}

const stateAs = async (ip: string, headers: Record<string, string>) => (await request(ip, headers)).json();
const audit = async () => (await request('127.0.0.1', { cookie: adminCookie }, '/api/audit')).json() as AuditRecord[];
const users = async () => (await request('127.0.0.1', { cookie: adminCookie }, '/api/users')).json() as UserInfo[];

before(async () => {
  app = await buildApp();
  await app.ready();
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'test' },
    payload: { username: 'admin', password: PASSWORD },
  });
  adminCookie = String(res.headers['set-cookie']).split(';')[0]!;
});

beforeEach(() => {
  config.proxyAuth = base;
  resetProxyAuditThrottle();
});

after(async () => {
  config.proxyAuth = base;
  await app.close();
});

describe('reverse-proxy sign-in', () => {
  it('reads its configuration', () => {
    assert.deepEqual(base.trusted, ['10.0.0.2/32', 'fd00:1::/64']);
    assert.equal(base.header, 'remote-user');
    assert.equal(base.defaultRole, 'operator');
  });

  it('signs in an existing account from a trusted proxy, without a session', async () => {
    const state = await stateAs(PROXY, { 'remote-user': 'admin' });
    assert.equal(state.user.username, 'admin');
    assert.equal(state.user.role, 'admin');
    assert.equal(state.proxy, true);
    // Signed-in routes work too.
    assert.equal((await request(PROXY, { 'remote-user': 'admin' }, '/api/users')).statusCode, 200);
    const entry = (await audit()).find((a) => a.action === 'auth.proxy_login')!;
    assert.equal(entry.outcome, 'success');
    assert.equal(entry.username, 'admin');
  });

  it('ignores the header from any other address, whatever X-Forwarded-For says', async () => {
    for (const ip of ['10.0.0.3', '192.168.1.10', '127.0.0.1', 'fd00:2::1']) {
      const state = await stateAs(ip, { 'remote-user': 'admin', 'x-forwarded-for': PROXY });
      assert.equal(state.user, null, ip);
      assert.equal(state.proxy, false);
    }
    assert.equal((await request('10.0.0.3', { 'remote-user': 'admin' }, '/api/users')).statusCode, 401);
    const blocked = (await audit()).filter((a) => a.action === 'auth.proxy_login' && a.outcome === 'blocked');
    assert.ok(blocked.some((a) => (a.detail as { peer: string }).peer === '10.0.0.3'));
  });

  it('an untrusted header does not override a session cookie', async () => {
    const state = await stateAs('10.0.0.3', { 'remote-user': 'someone-else', cookie: adminCookie });
    assert.equal(state.user.username, 'admin');
    assert.equal(state.proxy, false);
  });

  it('accepts IPv4-mapped IPv6 peers and IPv6 ranges', async () => {
    assert.equal((await stateAs(`::ffff:${PROXY}`, { 'remote-user': 'admin' })).user?.username, 'admin');
    assert.equal((await stateAs('fd00:1::42', { 'remote-user': 'admin' })).user?.username, 'admin');
  });

  it('creates unknown accounts with the default role and the email header', async () => {
    const state = await stateAs(PROXY, { 'remote-user': 'dana', 'remote-email': 'dana@example.com' });
    assert.equal(state.user.username, 'dana');
    assert.equal(state.user.role, 'operator');
    assert.equal(state.user.email, 'dana@example.com');
    const created = (await audit()).find((a) => a.action === 'auth.proxy_create')!;
    assert.equal(created.username, 'dana');
    // No usable password: the password form can't sign in to it.
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'test' },
      payload: { username: 'dana', password: '!proxy' },
      remoteAddress: '198.51.100.1',
    });
    assert.equal(login.statusCode, 401);
  });

  it('refuses names that are not valid usernames, or another account’s email', async () => {
    assert.equal((await request(PROXY, { 'remote-user': 'bad name!' })).statusCode, 403);
    assert.equal((await request(PROXY, { 'remote-user': 'dana@example.com' })).statusCode, 403);
    assert.ok(!(await users()).some((u) => u.username === 'bad name!' || u.username === 'dana@example.com'));
  });

  it('without auto-creation, only existing accounts sign in', async () => {
    config.proxyAuth = { ...base, autoCreate: false };
    assert.equal((await request(PROXY, { 'remote-user': 'erin' })).statusCode, 403);
    // A session cookie sent along doesn't sign the refused user in as someone else.
    assert.equal((await request(PROXY, { 'remote-user': 'erin', cookie: adminCookie })).statusCode, 403);
    assert.equal((await stateAs(PROXY, { 'remote-user': 'dana' })).user.username, 'dana');
    const entry = (await audit()).find((a) => a.action === 'auth.proxy_login' && a.username === 'erin')!;
    assert.equal(entry.outcome, 'failure');
  });

  it('with groups, the role follows them and users in no group are refused', async () => {
    config.proxyAuth = {
      ...base,
      groupsHeader: 'remote-groups',
      roleGroups: { admin: ['printer-admins'], operator: ['makers'], viewer: ['family'] },
    };
    const frank = await stateAs(PROXY, { 'remote-user': 'frank', 'remote-groups': 'family,makers' });
    assert.equal(frank.user.role, 'operator');
    // Authentik separates groups with |.
    assert.equal((await stateAs(PROXY, { 'remote-user': 'frank', 'remote-groups': 'printer-admins|family' })).user.role, 'admin');
    assert.equal((await stateAs(PROXY, { 'remote-user': 'frank', 'remote-groups': 'family' })).user.role, 'viewer');
    assert.equal((await users()).find((u) => u.username === 'frank')!.role, 'viewer');
    assert.equal((await request(PROXY, { 'remote-user': 'frank', 'remote-groups': 'other' })).statusCode, 403);
    assert.equal((await request(PROXY, { 'remote-user': 'frank' })).statusCode, 403);
    // No fallback to a session cookie sent along.
    assert.equal((await request(PROXY, { 'remote-user': 'frank', cookie: adminCookie })).statusCode, 403);
    assert.ok((await audit()).some((a) => a.action === 'user.role_change' && (a.detail as { source?: string }).source === 'proxy groups'));
  });

  it('removed from every group, a proxy-made account loses its tokens and sessions and can sign in no other way until the groups let it in', async () => {
    config.proxyAuth = { ...base, groupsHeader: 'remote-groups', roleGroups: { admin: ['printer-admins'], operator: ['makers'], viewer: ['family'] } };
    const inGroups = { 'remote-user': 'gina', 'remote-groups': 'makers' };
    assert.equal((await stateAs(PROXY, inGroups)).user.role, 'operator');
    const gina = (await findUser('gina'))!;
    const { token } = await createApiToken(gina.id, 'script', 'operator', null);
    await db.run(
      `INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, method) VALUES ('h-gina', ?, ?, 0, ?, 'password')`,
      gina.id,
      Date.now() + 3_600_000,
      Date.now(),
    );
    const bearer = { authorization: `Bearer ${token}` };
    assert.equal((await request('198.51.100.7', bearer)).statusCode, 200);

    // Through the proxy, a token is refused as soon as the groups refuse its user...
    assert.equal((await request(PROXY, { ...bearer, 'remote-user': 'gina', 'remote-groups': 'other' })).statusCode, 403);
    // ...and the refusal took the account's tokens and sessions: they no longer work from anywhere.
    assert.equal((await request('198.51.100.7', bearer)).statusCode, 401);
    assert.equal((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', gina.id))!.n, 0);
    assert.ok((await findUser('gina'))!.access_revoked_at !== null);
    assert.ok((await audit()).some((a) => a.action === 'user.access_revoked' && a.username === 'gina'));

    // Back in a group, the proxy lets it in again.
    assert.equal((await stateAs(PROXY, inGroups)).user.username, 'gina');
    assert.equal((await findUser('gina'))!.access_revoked_at, null);
  });

  it('groups never change the role of an account the proxy did not make, such as an invited one with the same name', async () => {
    await createUser('hugo', PASSWORD, 'viewer');
    config.proxyAuth = { ...base, groupsHeader: 'remote-groups', roleGroups: { admin: ['printer-admins'], operator: ['makers'], viewer: ['family'] } };
    const state = await stateAs(PROXY, { 'remote-user': 'hugo', 'remote-groups': 'printer-admins' });
    assert.equal(state.user.username, 'hugo');
    assert.equal(state.user.role, 'viewer');
    assert.equal((await findUser('hugo'))!.role, 'viewer');
    // Refused by the groups: this request is refused, but the account isn't the proxy's to lock.
    assert.equal((await request(PROXY, { 'remote-user': 'hugo', 'remote-groups': 'other' })).statusCode, 403);
    assert.equal((await findUser('hugo'))!.access_revoked_at, null);
  });

  it('picks the highest role among the groups', () => {
    const groups = { admin: ['a'], operator: ['o'], viewer: ['v'] };
    assert.equal(roleFromGroups(['v', 'o'], groups), 'operator');
    assert.equal(roleFromGroups(['a', 'v'], groups), 'admin');
    assert.equal(roleFromGroups(['x'], groups), null);
    assert.equal(roleFromGroups([], groups), null);
  });
});
