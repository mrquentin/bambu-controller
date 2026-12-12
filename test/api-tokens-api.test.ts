import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { ApiTokenInfo, CreatedApiToken } from '../shared/api.ts';
import { resetApiTokenFailures } from '../server/api-tokens.ts';
import { buildApp, rewriteVersionedUrl } from '../server/app.ts';
import { db } from '../server/db.ts';

/** Personal API tokens, bearer authentication and the /api/v1 prefix (in-memory requests, temp database). */
let app: FastifyInstance;
const json = { 'content-type': 'application/json', 'x-requested-with': 'test' };
const cookies: Record<string, string> = {};
const PASSWORD = 'Sup3r-Secret!';

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** As a signed-in browser session (cookie + CSRF header). */
function call(as: string, method: Method, url: string, payload?: object) {
  const headers: Record<string, string> = { 'x-requested-with': 'test', cookie: cookies[as]! };
  if (payload) headers['content-type'] = 'application/json';
  return app.inject({ method, url, headers, payload });
}

/** As a script: bearer token only, no cookie and no CSRF header. */
function bearer(token: string, method: Method, url: string, payload?: object, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...extra };
  if (payload) headers['content-type'] = 'application/json';
  return app.inject({ method, url, headers, payload });
}

async function login(username: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: json, payload: { username, password: PASSWORD } });
  assert.equal(res.statusCode, 200, res.body);
  cookies[username] = cookieOf(res);
}

async function createToken(as: string, body: object): Promise<CreatedApiToken> {
  const res = await call(as, 'POST', '/api/tokens', body);
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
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

describe('versioned API', () => {
  it('maps /api/v1/... onto /api/... and nothing else', () => {
    assert.equal(rewriteVersionedUrl('/api/v1/printers'), '/api/printers');
    assert.equal(rewriteVersionedUrl('/api/v1/printers/1/command?x=1'), '/api/printers/1/command?x=1');
    assert.equal(rewriteVersionedUrl('/api/v1?x'), '/api?x');
    assert.equal(rewriteVersionedUrl('/api/v1'), '/api');
    assert.equal(rewriteVersionedUrl('/api/v10/printers'), '/api/v10/printers');
    assert.equal(rewriteVersionedUrl('/api/printers'), '/api/printers');
    assert.equal(rewriteVersionedUrl('/assets/api/v1/x.js'), '/assets/api/v1/x.js');
  });

  it('serves the same endpoints under both prefixes', async () => {
    const health = await app.inject({ url: '/api/v1/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().ok, true);
    assert.equal(health.headers['cache-control'], 'no-store');
    const v1 = await call('admin', 'GET', '/api/v1/auth/state');
    assert.equal(v1.json().user.username, 'admin');
    assert.deepEqual((await call('admin', 'GET', '/api/v1/printers')).json(), (await call('admin', 'GET', '/api/printers')).json());
    assert.equal((await app.inject({ url: '/api/v1/printers' })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/v2/printers' })).statusCode, 404);
  });

  it('keeps CSRF protection for cookie sessions under /api/v1', async () => {
    const headers = { cookie: cookies.admin!, 'content-type': 'application/json' };
    for (const url of ['/api/v1/tokens', '/api/tokens']) {
      const res = await app.inject({ method: 'POST', url, headers, payload: { name: 'csrf' } });
      assert.equal(res.statusCode, 403, url);
      assert.match(res.json().error, /X-Requested-With/);
    }
  });
});

describe('API tokens', () => {
  it('are shown once, stored hashed, and listed without the secret', async () => {
    const created = await createToken('operator', { name: ' Home Assistant ', role: 'viewer', days: 30 });
    assert.match(created.token, /^bc_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.info.name, 'Home Assistant');
    assert.equal(created.info.role, 'viewer');
    assert.equal(created.info.username, 'operator');
    assert.equal(created.info.hint, created.token.slice(0, 7));
    assert.ok(Math.abs(created.info.expiresAt! - (Date.now() + 30 * 86_400_000)) < 60_000);
    assert.equal(created.info.lastUsedAt, null);

    const list = (await call('operator', 'GET', '/api/tokens')).json() as ApiTokenInfo[];
    assert.deepEqual(list.map((t) => t.id), [created.info.id]);
    assert.ok(!JSON.stringify(list).includes(created.token));
    const stored = (await db.get('SELECT * FROM api_tokens WHERE id = ?', created.info.id)) as Record<string, unknown>;
    assert.ok(!JSON.stringify(stored).includes(created.token.slice(3)));
    assert.match(String(stored.token_hash), /^[a-f0-9]{64}$/);

    // Other accounts don't see it.
    assert.deepEqual((await call('viewer', 'GET', '/api/tokens')).json(), []);
  });

  it('validates the request', async () => {
    for (const body of [{}, { name: '' }, { name: '   ' }, { name: 'x'.repeat(65) }, { name: 'x', days: 5 }, { name: 'x', role: 'root' }, { name: 'x', extra: 1 }]) {
      const res = await call('admin', 'POST', '/api/tokens', body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
    const never = await createToken('admin', { name: 'no expiry', days: null });
    assert.equal(never.info.expiresAt, null);
    assert.equal(never.info.role, 'viewer'); // least privilege by default
  });

  it("can't have a higher role than their owner", async () => {
    const res = await call('operator', 'POST', '/api/tokens', { name: 'too much', role: 'admin' });
    assert.equal(res.statusCode, 403);
    const viewer = await call('viewer', 'POST', '/api/tokens', { name: 'ok', role: 'viewer' });
    assert.equal(viewer.statusCode, 200);
    assert.equal((await call('viewer', 'POST', '/api/tokens', { name: 'no', role: 'operator' })).statusCode, 403);
  });

  it('authenticate as their owner, with their role, without a CSRF header, under either prefix', async () => {
    const { token, info } = await createToken('operator', { name: 'script', role: 'operator' });
    for (const prefix of ['/api', '/api/v1']) {
      const state = (await bearer(token, 'GET', `${prefix}/auth/state`)).json();
      assert.equal(state.user.username, 'operator');
      assert.equal(state.user.role, 'operator');
      assert.equal((await bearer(token, 'GET', `${prefix}/printers`)).statusCode, 200);
      // A command to an unknown printer: allowed (404), not refused (403) — and no X-Requested-With needed.
      const command = await bearer(token, 'POST', `${prefix}/printers/999/command`, { action: 'refresh' });
      assert.equal(command.statusCode, 404, command.body);
    }
    // Other content types are still refused.
    const form = await app.inject({
      method: 'POST',
      url: '/api/v1/printers/999/command',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'action=refresh',
    });
    assert.equal(form.statusCode, 415);

    const used = ((await call('operator', 'GET', '/api/tokens')).json() as ApiTokenInfo[]).find((t) => t.id === info.id)!;
    assert.ok(used.lastUsedAt && Date.now() - used.lastUsedAt < 60_000);
    assert.equal(used.lastUsedIp, '127.0.0.1');
  });

  it('are limited by their role', async () => {
    const { token } = await createToken('admin', { name: 'read only', role: 'viewer' });
    assert.equal((await bearer(token, 'GET', '/api/v1/printers')).statusCode, 200);
    assert.equal((await bearer(token, 'POST', '/api/v1/printers/999/command', { action: 'refresh' })).statusCode, 403);
    assert.equal((await bearer(token, 'GET', '/api/v1/audit')).statusCode, 403);
    assert.equal((await bearer(token, 'GET', '/api/v1/auth/state')).json().user.role, 'viewer');

    const adminToken = (await createToken('admin', { name: 'full', role: 'admin' })).token;
    assert.equal((await bearer(adminToken, 'GET', '/api/v1/audit')).statusCode, 200);
    assert.equal((await bearer(adminToken, 'GET', '/api/v1/users')).statusCode, 200);
  });

  it('are limited by their owner’s current role, and go with the account', async () => {
    await call('admin', 'POST', '/api/users', { username: 'temp', password: PASSWORD, role: 'operator' });
    await login('temp');
    const { token } = await createToken('temp', { name: 'temp', role: 'operator' });
    const id = await userId('temp');
    assert.equal((await bearer(token, 'POST', '/api/printers/999/command', { action: 'refresh' })).statusCode, 404);

    assert.equal((await call('admin', 'PUT', `/api/users/${id}/role`, { role: 'viewer' })).statusCode, 200);
    assert.equal((await bearer(token, 'POST', '/api/printers/999/command', { action: 'refresh' })).statusCode, 403);
    assert.equal((await bearer(token, 'GET', '/api/auth/state')).json().user.role, 'viewer');
    assert.equal((await bearer(token, 'GET', '/api/printers')).statusCode, 200);

    assert.equal((await call('admin', 'DELETE', `/api/users/${id}`)).statusCode, 200);
    assert.equal((await bearer(token, 'GET', '/api/printers')).statusCode, 401);
  });

  it("can't manage tokens or account security", async () => {
    const { token, info } = await createToken('admin', { name: 'powerful', role: 'admin' });
    const SESSION_ONLY: [Method, string, object | undefined][] = [
      ['GET', '/api/v1/tokens', undefined],
      ['GET', '/api/v1/tokens/all', undefined],
      ['POST', '/api/v1/tokens', { name: 'child', role: 'admin' }],
      ['DELETE', `/api/v1/tokens/${info.id}`, undefined],
      ['POST', '/api/v1/auth/password', { current: PASSWORD, next: 'An0ther-Secret!' }],
      ['PUT', '/api/v1/auth/email', { email: 'a@example.com', password: PASSWORD }],
      ['GET', '/api/v1/auth/sessions', undefined],
      ['POST', '/api/v1/auth/sessions/revoke-others', undefined],
      ['POST', '/api/v1/users', { username: 'sneaky', password: PASSWORD, role: 'admin' }],
      ['PUT', '/api/v1/users/1/role', { role: 'viewer' }],
      ['POST', '/api/v1/users/2/reset-link', undefined],
      ['POST', '/api/v1/account-links', { role: 'admin' }],
      // A backup holds every account; a restore replaces them.
      ['POST', '/api/v1/backup/export', { passphrase: 'a long enough passphrase' }],
    ];
    for (const [method, url, body] of SESSION_ONLY) {
      const res = await bearer(token, method, url, body);
      assert.equal(res.statusCode, 403, `${method} ${url}: ${res.body}`);
      assert.match(res.json().error, /API tokens can't do this/);
    }
    assert.equal(((await call('admin', 'GET', '/api/tokens')).json() as ApiTokenInfo[]).filter((t) => t.name === 'child').length, 0);
    const log = (await call('admin', 'GET', '/api/audit')).json();
    const refused = log.find((a: { action: string; detail: { reason?: string } }) => a.action === 'auth.forbidden' && a.detail?.reason === 'session only');
    assert.equal(refused.detail.token, `powerful (#${info.id})`);
  });

  it('expire', async () => {
    const { token, info } = await createToken('viewer', { name: 'short', days: 7 });
    assert.equal((await bearer(token, 'GET', '/api/printers')).statusCode, 200);
    await db.run('UPDATE api_tokens SET expires_at = ? WHERE id = ?', Date.now() - 1, info.id);
    const res = await bearer(token, 'GET', '/api/printers');
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error, 'Invalid or expired API token');
    // Still listed, so the owner sees it expired.
    assert.ok(((await call('viewer', 'GET', '/api/tokens')).json() as ApiTokenInfo[]).some((t) => t.id === info.id));
  });

  it('are revoked by their owner, or by an admin', async () => {
    const mine = await createToken('operator', { name: 'revoke me' });
    assert.equal((await call('operator', 'DELETE', `/api/tokens/${mine.info.id}`)).statusCode, 200);
    assert.equal((await bearer(mine.token, 'GET', '/api/printers')).statusCode, 401);
    assert.equal((await call('operator', 'DELETE', `/api/tokens/${mine.info.id}`)).statusCode, 404);

    const theirs = await createToken('operator', { name: 'admin revokes' });
    // Someone else's token is not found for a non-admin.
    assert.equal((await call('viewer', 'DELETE', `/api/tokens/${theirs.info.id}`)).statusCode, 404);
    assert.equal((await call('viewer', 'GET', '/api/tokens/all')).statusCode, 403);
    const all = (await call('admin', 'GET', '/api/tokens/all')).json() as ApiTokenInfo[];
    assert.ok(all.some((t) => t.id === theirs.info.id && t.username === 'operator'));
    assert.ok(all.some((t) => t.username === 'admin'));
    assert.equal((await call('admin', 'DELETE', `/api/tokens/${theirs.info.id}`)).statusCode, 200);
    assert.equal((await bearer(theirs.token, 'GET', '/api/printers')).statusCode, 401);

    const log = (await call('admin', 'GET', '/api/audit')).json() as { action: string; username: string; detail: Record<string, unknown> }[];
    const revoke = log.find((a) => a.action === 'token.revoke' && a.detail.id === theirs.info.id)!;
    assert.equal(revoke.username, 'admin');
    assert.equal(revoke.detail.target, 'operator');
    const create = log.find((a) => a.action === 'token.create' && a.detail.id === theirs.info.id)!;
    assert.equal(create.username, 'operator');
    assert.equal(create.detail.role, 'viewer');
  });

  it('audit what is done with them', async () => {
    const { token, info } = await createToken('operator', { name: 'auditor', role: 'operator' });
    await bearer(token, 'POST', '/api/printers/999/command', { action: 'refresh' });
    await bearer(token, 'GET', '/api/users'); // refused: admin only
    const log = (await call('admin', 'GET', '/api/audit')).json() as { action: string; username: string; detail: Record<string, unknown> }[];
    const forbidden = log.find((a) => a.action === 'auth.forbidden' && a.detail.token === `auditor (#${info.id})`)!;
    assert.equal(forbidden.username, 'operator');
  });

  it('refuse unknown or malformed tokens, even next to a valid session cookie', async () => {
    for (const authorization of ['Bearer bc_nope', 'Bearer nope', 'Bearer', 'Bearer a b', `Bearer bc_${'x'.repeat(200)}`]) {
      const res = await app.inject({ url: '/api/printers', headers: { authorization, cookie: cookies.admin! } });
      assert.equal(res.statusCode, 401, authorization);
      assert.match(String(res.headers['www-authenticate']), /^Bearer/);
    }
    // Other schemes are not ours: the cookie decides.
    const basic = await app.inject({ url: '/api/printers', headers: { authorization: 'Basic YTpi', cookie: cookies.admin! } });
    assert.equal(basic.statusCode, 200);
    resetApiTokenFailures();
  });

  it('lock out an address after repeated bad tokens', async () => {
    const { token } = await createToken('viewer', { name: 'innocent' });
    const from = (remoteAddress: string, t: string) =>
      app.inject({ url: '/api/v1/printers', remoteAddress, headers: { authorization: `Bearer ${t}` } });
    for (let i = 0; i < 9; i++) assert.equal((await from('192.0.2.7', `bc_guess${i}`)).statusCode, 401);
    assert.equal((await from('192.0.2.7', token)).statusCode, 200);
    assert.equal((await from('192.0.2.7', 'bc_guess9')).statusCode, 401); // 10th failure: locked
    const blocked = await from('192.0.2.7', token);
    assert.equal(blocked.statusCode, 429);
    assert.ok(Number(blocked.headers['retry-after']) > 0);
    // Other addresses and cookie sessions are unaffected.
    assert.equal((await from('192.0.2.8', token)).statusCode, 200);
    const log = (await call('admin', 'GET', '/api/audit')).json() as { action: string; outcome: string; ip: string }[];
    assert.ok(log.some((a) => a.action === 'auth.token' && a.outcome === 'blocked' && a.ip === '192.0.2.7'));
    resetApiTokenFailures();
    assert.equal((await from('192.0.2.7', token)).statusCode, 200);
  });

  it('are capped per account', async () => {
    await call('admin', 'POST', '/api/users', { username: 'many', password: PASSWORD, role: 'viewer' });
    await login('many');
    for (let i = 0; i < 25; i++) await createToken('many', { name: `t${i}` });
    const res = await call('many', 'POST', '/api/tokens', { name: 'one too many' });
    assert.equal(res.statusCode, 409);
  });
});
