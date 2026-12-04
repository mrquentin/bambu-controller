import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.ts';
import { setRole } from '../server/auth.ts';

/** Roles, user administration and one-time account links (in-memory requests, temp database). */
let app: FastifyInstance;
const json = { 'content-type': 'application/json', 'x-requested-with': 'test' };
const cookies: Record<string, string> = {};
const PASSWORD = 'Sup3r-Secret!';

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

function call(as: string | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const headers: Record<string, string> = { 'x-requested-with': 'test' };
  if (payload) headers['content-type'] = 'application/json';
  if (as) headers.cookie = cookies[as]!;
  return app.inject({ method, url, headers, payload });
}

async function login(username: string, password = PASSWORD) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: json, payload: { username, password } });
  assert.equal(res.statusCode, 200, res.body);
  cookies[username] = cookieOf(res);
}

const userId = async (username: string) =>
  ((await call('admin', 'GET', '/api/users')).json() as { id: number; username: string }[]).find((u) => u.username === username)!.id;

before(async () => {
  app = await buildApp();
  await app.ready();
  const res = await app.inject({ method: 'POST', url: '/api/auth/setup', headers: json, payload: { username: 'admin', password: PASSWORD } });
  cookies.admin = cookieOf(res);
  for (const role of ['operator', 'viewer'] as const) {
    const created = await call('admin', 'POST', '/api/users', { username: role, password: PASSWORD, role });
    assert.equal(created.statusCode, 200, created.body);
    await login(role);
  }
});

after(async () => {
  await app.close();
});

describe('roles', () => {
  it('the first account is an admin and the session reports each role', async () => {
    for (const role of ['admin', 'operator', 'viewer']) {
      const state = (await call(role, 'GET', '/api/auth/state')).json();
      assert.equal(state.user.role, role);
    }
  });

  it('users default to viewer when created without a role', async () => {
    const res = await call('admin', 'POST', '/api/users', { username: 'plain', password: PASSWORD });
    assert.equal(res.statusCode, 200);
    const users = (await call('admin', 'GET', '/api/users')).json();
    assert.equal(users.find((u: { username: string }) => u.username === 'plain').role, 'viewer');
    const bad = await call('admin', 'POST', '/api/users', { username: 'root', password: PASSWORD, role: 'root' });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /Role must be one of/);
  });

  // [method, url, body, least role]: what each role may call.
  const MATRIX: [string, string, object | undefined, 'viewer' | 'operator' | 'admin'][] = [
    ['GET', '/api/printers', undefined, 'viewer'],
    ['GET', '/api/history', undefined, 'viewer'],
    ['GET', '/api/auth/sessions', undefined, 'viewer'],
    ['GET', '/api/push/subscriptions', undefined, 'viewer'],
    ['POST', '/api/printers/999/command', { action: 'refresh' }, 'operator'],
    ['DELETE', '/api/printers/999/files?path=/a.3mf', undefined, 'operator'],
    ['DELETE', '/api/history/999', undefined, 'operator'],
    ['POST', '/api/printers', { name: 'x', model: 'P1S', serial: 'ABC123', ip: '192.168.1.5', accessCode: '12345678' }, 'admin'],
    ['PUT', '/api/printers/999', { name: 'x', model: 'P1S', serial: 'ABC123', ip: '192.168.1.5' }, 'admin'],
    ['DELETE', '/api/printers/999', undefined, 'admin'],
    ['GET', '/api/users', undefined, 'admin'],
    ['GET', '/api/account-links', undefined, 'admin'],
    ['GET', '/api/audit', undefined, 'admin'],
  ];
  const RANK = { viewer: 0, operator: 1, admin: 2 };

  for (const [method, url, body, least] of MATRIX) {
    it(`${method} ${url} needs ${least}`, async () => {
      for (const role of ['viewer', 'operator', 'admin'] as const) {
        const res = await call(role, method as 'GET', url, body);
        if (RANK[role] < RANK[least]) assert.equal(res.statusCode, 403, `${role}: ${res.body}`);
        else assert.notEqual(res.statusCode, 403, `${role}: ${res.body}`);
      }
    });
  }

  it('a refused request is logged, and checked before the body is validated', async () => {
    const res = await call('viewer', 'POST', '/api/printers/999/command', { nonsense: true });
    assert.equal(res.statusCode, 403);
    const log = (await call('admin', 'GET', '/api/audit')).json();
    const entry = log.find((a: { action: string }) => a.action === 'auth.forbidden');
    assert.equal(entry.outcome, 'blocked');
    assert.equal(entry.username, 'viewer');
    assert.equal(entry.detail.route, 'POST /api/printers/:id/command');
  });

  it('viewers manage their own account', async () => {
    const res = await call('viewer', 'POST', '/api/auth/sessions/revoke-others');
    assert.equal(res.statusCode, 200);
  });

  it('a role change applies to open sessions at once', async () => {
    const id = await userId('viewer');
    assert.equal((await call('admin', 'PUT', `/api/users/${id}/role`, { role: 'operator' })).statusCode, 200);
    assert.notEqual((await call('viewer', 'POST', '/api/printers/999/command', { action: 'refresh' })).statusCode, 403);
    assert.equal((await call('admin', 'PUT', `/api/users/${id}/role`, { role: 'viewer' })).statusCode, 200);
    assert.equal((await call('viewer', 'POST', '/api/printers/999/command', { action: 'refresh' })).statusCode, 403);
  });

  it("admins can't change their own role, so an admin always remains", async () => {
    const self = await call('admin', 'PUT', `/api/users/${await userId('admin')}/role`, { role: 'viewer' });
    assert.equal(self.statusCode, 400);

    // A second admin can demote the first (setRole also refuses to demote the last admin under races).
    const id = await userId('operator');
    await call('admin', 'PUT', `/api/users/${id}/role`, { role: 'admin' });
    assert.equal((await call('operator', 'PUT', `/api/users/${await userId('admin')}/role`, { role: 'operator' })).statusCode, 200);
    assert.equal((await call('admin', 'GET', '/api/users')).statusCode, 403);
    // Restore.
    assert.equal((await call('operator', 'PUT', `/api/users/${await userIdAs('operator', 'admin')}/role`, { role: 'admin' })).statusCode, 200);
    assert.equal((await call('admin', 'PUT', `/api/users/${id}/role`, { role: 'operator' })).statusCode, 200);
  });
});

describe('setRole', () => {
  it('refuses to demote the last admin', async () => {
    const id = await userId('admin');
    assert.equal(await setRole(id, 'viewer'), false);
    assert.equal(await setRole(id, 'admin'), true);
  });
});

async function userIdAs(as: string, username: string) {
  return ((await call(as, 'GET', '/api/users')).json() as { id: number; username: string }[]).find((u) => u.username === username)!.id;
}

describe('invitations', () => {
  let token = '';
  let linkId = '';

  it('an admin creates an invitation; the token is only returned once', async () => {
    const res = await call('admin', 'POST', '/api/account-links', { role: 'operator', hours: 24, note: 'for Sam' });
    assert.equal(res.statusCode, 200, res.body);
    ({ token } = res.json());
    linkId = res.json().link.id;
    assert.equal(res.json().link.kind, 'invite');
    assert.equal(res.json().link.createdBy, 'admin');
    const list = (await call('admin', 'GET', '/api/account-links')).json();
    assert.equal(list.length, 1);
    assert.equal(list[0].note, 'for Sam');
    assert.ok(!JSON.stringify(list).includes(token));
    assert.ok(Math.abs(list[0].expiresAt - Date.now() - 24 * 3_600_000) < 60_000);
  });

  it('rejects unknown expiries', async () => {
    const res = await call('admin', 'POST', '/api/account-links', { role: 'viewer', hours: 5 });
    assert.equal(res.statusCode, 400);
  });

  it('anyone holding the token can preview it; a wrong token is refused', async () => {
    const res = await call(null, 'POST', '/api/auth/link', { token });
    assert.equal(res.statusCode, 200);
    assert.deepEqual({ ...(res.json() as object), expiresAt: 0 }, { kind: 'invite', role: 'operator', username: null, email: null, expiresAt: 0 });
    assert.equal((await call(null, 'POST', '/api/auth/link', { token: 'nope' })).statusCode, 404);
  });

  it('accepting applies the username and password rules', async () => {
    const taken = await call(null, 'POST', '/api/auth/link/accept', { token, username: 'viewer', password: PASSWORD });
    assert.equal(taken.statusCode, 409);
    const weak = await call(null, 'POST', '/api/auth/link/accept', { token, username: 'sam', password: 'password1' });
    assert.equal(weak.statusCode, 400);
  });

  it('accepting creates the account with the role, signs in, and uses up the link', async () => {
    const res = await call(null, 'POST', '/api/auth/link/accept', { token, username: 'sam', password: PASSWORD });
    assert.equal(res.statusCode, 200, res.body);
    cookies.sam = cookieOf(res);
    const state = (await call('sam', 'GET', '/api/auth/state')).json();
    assert.deepEqual([state.user.username, state.user.role], ['sam', 'operator']);

    const again = await call(null, 'POST', '/api/auth/link/accept', { token, username: 'sam2', password: PASSWORD });
    assert.equal(again.statusCode, 404);
    assert.equal((await call('admin', 'GET', '/api/account-links')).json().length, 0);
    const log = (await call('admin', 'GET', '/api/audit')).json();
    const entry = log.find((a: { action: string }) => a.action === 'user.invite_accept');
    assert.equal(entry.username, 'sam');
    assert.equal(entry.detail.link, linkId);
  });

  it('a revoked invitation no longer works', async () => {
    const created = (await call('admin', 'POST', '/api/account-links', { role: 'viewer' })).json();
    assert.equal((await call('admin', 'DELETE', `/api/account-links/${created.link.id}`)).statusCode, 200);
    assert.equal((await call(null, 'POST', '/api/auth/link', { token: created.token })).statusCode, 404);
    assert.equal((await call('admin', 'DELETE', `/api/account-links/${created.link.id}`)).statusCode, 404);
  });
});

describe('password reset links', () => {
  it('an admin creates one for another user, not for themselves', async () => {
    assert.equal((await call('admin', 'POST', `/api/users/${await userId('admin')}/reset-link`)).statusCode, 400);
    assert.equal((await call('operator', 'POST', `/api/users/${await userId('sam')}/reset-link`)).statusCode, 403);
  });

  it('a new link replaces the previous one; using it sets the password and signs out everywhere', async () => {
    const sam = await userId('sam');
    const first = (await call('admin', 'POST', `/api/users/${sam}/reset-link`)).json();
    const second = (await call('admin', 'POST', `/api/users/${sam}/reset-link`)).json();
    assert.equal(second.link.username, 'sam');
    assert.equal((await call(null, 'POST', '/api/auth/link', { token: first.token })).statusCode, 404);
    const preview = (await call(null, 'POST', '/api/auth/link', { token: second.token })).json();
    assert.deepEqual([preview.kind, preview.username], ['reset', 'sam']);

    const weak = await call(null, 'POST', '/api/auth/link/accept', { token: second.token, password: 'sam-Password-1' });
    assert.equal(weak.statusCode, 400); // contains the username

    const res = await call(null, 'POST', '/api/auth/link/accept', { token: second.token, password: 'New-Secret-42!' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await call('sam', 'GET', '/api/printers')).statusCode, 401);
    cookies.sam = cookieOf(res);
    assert.equal((await call('sam', 'GET', '/api/printers')).statusCode, 200);
    await login('sam', 'New-Secret-42!');
    assert.equal((await call(null, 'POST', '/api/auth/link/accept', { token: second.token, password: 'Other-Secret-42!' })).statusCode, 404);
  });

  it('deleting the user drops their pending reset link', async () => {
    const sam = await userId('sam');
    const link = (await call('admin', 'POST', `/api/users/${sam}/reset-link`)).json();
    assert.equal((await call('admin', 'DELETE', `/api/users/${sam}`)).statusCode, 200);
    assert.equal((await call(null, 'POST', '/api/auth/link', { token: link.token })).statusCode, 404);
  });
});
