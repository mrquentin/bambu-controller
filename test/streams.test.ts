import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createApiToken, deleteApiToken } from '../server/api-tokens.ts';
import { buildApp } from '../server/app.ts';
import { deleteUserSessions, findUser, setRole } from '../server/auth.ts';
import { openStreamCount, recheckStreams, trackStream } from '../server/streams.ts';

/** Long-lived responses end when the credential that opened them no longer allows them. */
let app: FastifyInstance;
const PASSWORD = 'Sup3r-Secret!';
const json = { 'content-type': 'application/json', 'x-requested-with': 'test' };
let adminCookie = '';

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

before(async () => {
  app = await buildApp();
  await app.ready();
  adminCookie = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/setup', headers: json, payload: { username: 'admin', password: PASSWORD } }));
  const created = await app.inject({
    method: 'POST',
    url: '/api/users',
    headers: { ...json, cookie: adminCookie },
    payload: { username: 'olga', password: PASSWORD, role: 'operator' },
  });
  assert.equal(created.statusCode, 200, created.body);
});

after(async () => {
  await app.close();
});

/** What trackStream reads of a request: its credential and its route's access rules. */
function streamRequest(credential: { cookie?: string; bearer?: string; tokenId?: number }, access?: 'viewer' | 'operator' | 'admin') {
  return {
    method: 'GET',
    url: '/api/printers/1/events',
    ip: '127.0.0.1',
    headers: credential.bearer ? { authorization: `Bearer ${credential.bearer}` } : {},
    cookies: credential.cookie ? { bc_session: credential.cookie.split('=')[1] } : {},
    apiToken: credential.tokenId ? { id: credential.tokenId, name: 't' } : null,
    proxyAuth: false,
    user: null,
    routeOptions: { config: { access } },
    log: { warn: () => {}, info: () => {} },
  } as unknown as FastifyRequest;
}

function open(request: FastifyRequest) {
  const state = { closed: false };
  trackStream(request, () => {
    state.closed = true;
  });
  return state;
}

describe('open streams', () => {
  it('end when their API token is revoked', async () => {
    const olga = (await findUser('olga'))!;
    const kept = await createApiToken(olga.id, 'kept', 'operator', null);
    const revoked = await createApiToken(olga.id, 'revoked', 'operator', null);
    const a = open(streamRequest({ bearer: kept.token, tokenId: kept.info.id }));
    const b = open(streamRequest({ bearer: revoked.token, tokenId: revoked.info.id }));
    await recheckStreams();
    assert.deepEqual([a.closed, b.closed], [false, false]);
    await deleteApiToken(revoked.info.id);
    await recheckStreams();
    assert.deepEqual([a.closed, b.closed], [false, true]);
  });

  it('end when their session is signed out', async () => {
    const signedIn = await app.inject({ method: 'POST', url: '/api/auth/login', headers: json, payload: { username: 'olga', password: PASSWORD } });
    const stream = open(streamRequest({ cookie: cookieOf(signedIn) }));
    await recheckStreams();
    assert.equal(stream.closed, false);
    await deleteUserSessions((await findUser('olga'))!.id);
    await recheckStreams();
    assert.equal(stream.closed, true);
  });

  it('end when their role no longer allows the route', async () => {
    const signedIn = await app.inject({ method: 'POST', url: '/api/auth/login', headers: json, payload: { username: 'olga', password: PASSWORD } });
    const stream = open(streamRequest({ cookie: cookieOf(signedIn) }, 'operator'));
    await recheckStreams();
    assert.equal(stream.closed, false);
    await setRole((await findUser('olga'))!.id, 'viewer');
    await recheckStreams();
    assert.equal(stream.closed, true);
  });

  it('end when their account is deleted, and closed streams are forgotten', async () => {
    const signedIn = await app.inject({ method: 'POST', url: '/api/auth/login', headers: json, payload: { username: 'olga', password: PASSWORD } });
    const stream = open(streamRequest({ cookie: cookieOf(signedIn) }));
    const olga = (await findUser('olga'))!;
    const res = await app.inject({ method: 'DELETE', url: `/api/users/${olga.id}`, headers: { 'x-requested-with': 'test', cookie: adminCookie } });
    assert.equal(res.statusCode, 200, res.body);
    await recheckStreams();
    assert.equal(stream.closed, true);
    // The stream of the token kept in the first test went with the account too.
    assert.equal(openStreamCount(), 0);
  });
});
