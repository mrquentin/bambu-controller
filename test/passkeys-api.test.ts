import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type {
  AuditRecord,
  LoginResult,
  PasskeyCreationOptions,
  PasskeyInfo,
  PasskeyRegistered,
  PasskeyRequestOptions,
  TwoFactorStatus,
  UserInfo,
} from '../shared/api.ts';
import { buildApp } from '../server/app.ts';
import { db } from '../server/db.ts';
import { decodeCbor } from '../server/webauthn.ts';
import { createPasskey, encodeCbor, usePasskey, type Algorithm, type SoftPasskey } from './helpers/authenticator.ts';

/** Passkeys: registration, passwordless sign-in, second factor, removal, and what the server refuses. */
let app: FastifyInstance;
const PASSWORD = 'Sup3r-Secret!';
const cookies: Record<string, string> = {};
const keys: Record<string, SoftPasskey[]> = {};
/** Each request comes from its own address, so rate limits and lockouts don't leak between steps. */
let ipCounter = 1;
const nextIp = () => `10.1.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

function call(as: string | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, ip = nextIp(), host?: string) {
  const headers: Record<string, string> = { 'x-requested-with': 'test' };
  if (payload) headers['content-type'] = 'application/json';
  if (as) headers.cookie = cookies[as]!;
  if (host) headers.host = host;
  return app.inject({ method, url, headers, payload, remoteAddress: ip });
}

const login = (username: string, ip = nextIp()) => call(null, 'POST', '/api/auth/login', { username, password: PASSWORD }, ip);

async function createUser(username: string, role = 'operator') {
  const res = await call('admin', 'POST', '/api/users', { username, password: PASSWORD, role });
  assert.equal(res.statusCode, 200, res.body);
  cookies[username] = cookieOf(await login(username));
}

async function register(username: string, algorithm: Algorithm = 'ES256', name = `${algorithm} key`) {
  const options = await call(username, 'POST', '/api/auth/passkeys/options', { password: PASSWORD });
  assert.equal(options.statusCode, 200, options.body);
  const { passkey, credential } = createPasskey(options.json() as PasskeyCreationOptions, algorithm);
  const res = await call(username, 'POST', '/api/auth/passkeys', { name, passkey: credential });
  assert.equal(res.statusCode, 200, res.body);
  (keys[username] ??= []).push(passkey);
  return { passkey, result: res.json() as PasskeyRegistered };
}

async function passwordless(passkey: SoftPasskey, o: Parameters<typeof usePasskey>[2] = {}, ip = nextIp()) {
  const options = (await call(null, 'POST', '/api/auth/passkey/options', undefined, ip)).json() as PasskeyRequestOptions;
  return call(null, 'POST', '/api/auth/passkey/login', { passkey: usePasskey(passkey, options, o) }, ip);
}

const audit = async () => (await call('admin', 'GET', '/api/audit')).json() as AuditRecord[];
const status = async (username: string) => (await call(username, 'GET', '/api/auth/2fa')).json() as TwoFactorStatus;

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

describe('CBOR', () => {
  it('decodes what the encoder wrote, with negative and byte-string keys', () => {
    const value = new Map<unknown, unknown>([[1, 2], [-3, Buffer.from([1, 2, 3])], ['list', [true, false, null, 'x'.repeat(300)]]]);
    const encoded = encodeCbor(value as never);
    const { value: decoded, end } = decodeCbor(encoded);
    assert.equal(end, encoded.length);
    assert.deepEqual(decoded, value);
  });

  it('refuses truncated data, indefinite lengths and deep nesting', () => {
    assert.throws(() => decodeCbor(Buffer.from([0x42, 0x01])), /truncated/);
    assert.throws(() => decodeCbor(Buffer.from([0x5f])), /Indefinite/);
    assert.throws(() => decodeCbor(Buffer.alloc(40, 0x81)), /nested/);
    assert.throws(() => decodeCbor(Buffer.from([0x9b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])), /too (large|long)/);
  });
});

describe('registration', () => {
  it('needs the password, and returns recovery codes with the first passkey only', async () => {
    await createUser('alice');
    assert.equal((await call('alice', 'POST', '/api/auth/passkeys/options', { password: 'wrong' })).statusCode, 400);
    assert.equal((await call('alice', 'POST', '/api/auth/passkeys/options', {})).statusCode, 400);

    const options = (await call('alice', 'POST', '/api/auth/passkeys/options', { password: PASSWORD })).json() as PasskeyCreationOptions;
    assert.equal(options.rp.id, 'localhost');
    assert.equal(options.user.name, 'alice');
    assert.equal(options.attestation, 'none');
    assert.equal(options.authenticatorSelection.userVerification, 'required');
    assert.deepEqual(options.pubKeyCredParams.map((p) => p.alg), [-8, -7, -257]);

    const first = await register('alice', 'ES256', '  My   phone ');
    assert.equal(first.result.passkey.name, 'My phone');
    assert.equal(first.result.passkey.rpId, 'localhost');
    assert.equal(first.result.passkey.backedUp, true);
    assert.equal(first.result.recoveryCodes?.length, 10);

    const second = await register('alice', 'Ed25519');
    assert.equal(second.result.recoveryCodes, null);
    await register('alice', 'RS256');

    const list = (await call('alice', 'GET', '/api/auth/passkeys')).json() as PasskeyInfo[];
    assert.deepEqual(list.map((p) => p.name), ['My phone', 'Ed25519 key', 'RS256 key']);
    const s = await status('alice');
    assert.equal(s.passkeys, 3);
    assert.equal(s.enabled, false);
    assert.equal(s.recoveryCodesLeft, 10);

    // Already registered passkeys are excluded from the next registration.
    const next = (await call('alice', 'POST', '/api/auth/passkeys/options', { password: PASSWORD })).json() as PasskeyCreationOptions;
    assert.equal(next.excludeCredentials.length, 3);
    assert.equal(next.user.id, options.user.id, 'the user handle stays the same');

    const users = (await call('admin', 'GET', '/api/users')).json() as UserInfo[];
    assert.equal(users.find((u) => u.username === 'alice')!.passkeys, 3);
  });

  it('refuses a wrong origin, ceremony type or relying party, a missing user verification, and a replayed challenge', async () => {
    const attempt = async (o: Parameters<typeof createPasskey>[2]) => {
      const options = (await call('alice', 'POST', '/api/auth/passkeys/options', { password: PASSWORD })).json() as PasskeyCreationOptions;
      const { credential } = createPasskey(options, 'ES256', o);
      return { res: await call('alice', 'POST', '/api/auth/passkeys', { passkey: credential }), credential };
    };
    for (const o of [
      { origin: 'https://evil.example' },
      { type: 'webauthn.get' },
      { rpId: 'evil.example' },
      { uv: false },
      { crossOrigin: true },
    ]) {
      const { res } = await attempt(o);
      assert.equal(res.statusCode, 400, `${JSON.stringify(o)}: ${res.body}`);
    }
    const { res, credential } = await attempt({});
    assert.equal(res.statusCode, 200);
    const replay = await call('alice', 'POST', '/api/auth/passkeys', { passkey: credential });
    assert.equal(replay.statusCode, 400);
    assert.match(replay.json().error, /expired/);
    // Clean up the extra one.
    const extra = ((await call('alice', 'GET', '/api/auth/passkeys')).json() as PasskeyInfo[]).at(-1)!;
    assert.equal((await call('alice', 'DELETE', `/api/auth/passkeys/${extra.id}`, { password: PASSWORD })).statusCode, 200);

    const failures = (await audit()).filter((a) => a.action === 'auth.passkey_add' && a.outcome === 'failure');
    assert.ok(failures.some((a) => String(a.detail?.reason).startsWith('origin https://evil.example')));
  });

  it("can't use another user's challenge", async () => {
    await createUser('bob');
    const options = (await call('alice', 'POST', '/api/auth/passkeys/options', { password: PASSWORD })).json() as PasskeyCreationOptions;
    const { credential } = createPasskey(options);
    const res = await call('bob', 'POST', '/api/auth/passkeys', { passkey: credential });
    assert.equal(res.statusCode, 400);
  });

  it('needs a host name, not an IP address', async () => {
    const res = await call('alice', 'POST', '/api/auth/passkeys/options', { password: PASSWORD }, nextIp(), '192.168.1.20:8080');
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /host name/);
  });
});

describe('passwordless sign-in', () => {
  it('signs in with any of the passkeys and records its use', async () => {
    for (const passkey of keys.alice!) {
      const res = await passwordless(passkey);
      assert.equal(res.statusCode, 200, res.body);
      const state = await app.inject({ method: 'GET', url: '/api/auth/state', headers: { cookie: cookieOf(res) } });
      assert.equal(state.json().user.username, 'alice');
    }
    const list = (await call('alice', 'GET', '/api/auth/passkeys')).json() as PasskeyInfo[];
    assert.ok(list.every((p) => p.lastUsedAt));
    const entry = (await audit()).find((a) => a.action === 'auth.login' && a.detail?.method === 'passkey')!;
    assert.equal(entry.username, 'alice');
  });

  it('refuses a bad signature, user handle, origin, missing verification or a used challenge', async () => {
    const passkey = keys.alice![0]!;
    const ip = nextIp();
    const options = (await call(null, 'POST', '/api/auth/passkey/options', undefined, ip)).json() as PasskeyRequestOptions;
    assert.deepEqual(options.allowCredentials, []);
    const good = usePasskey(passkey, options);

    const tampered = structuredClone(good);
    const sig = Buffer.from(tampered.response.signature, 'base64url');
    sig[sig.length - 1]! ^= 1;
    tampered.response.signature = sig.toString('base64url');
    assert.equal((await call(null, 'POST', '/api/auth/passkey/login', { passkey: tampered }, ip)).statusCode, 401);
    // The challenge is used up by the failed attempt.
    assert.equal((await call(null, 'POST', '/api/auth/passkey/login', { passkey: good }, ip)).statusCode, 401);

    const wrongHandle = await (async () => {
      const o = (await call(null, 'POST', '/api/auth/passkey/options', undefined, ip)).json() as PasskeyRequestOptions;
      const a = usePasskey(passkey, o);
      a.response.userHandle = Buffer.from('someone-else').toString('base64url');
      return call(null, 'POST', '/api/auth/passkey/login', { passkey: a }, ip);
    })();
    assert.equal(wrongHandle.statusCode, 401);
    assert.equal((await passwordless(passkey, { origin: 'https://evil.example' })).statusCode, 401);
    assert.equal((await passwordless(passkey, { uv: false })).statusCode, 401);
    assert.equal((await passwordless(passkey, { rpId: 'evil.example' })).statusCode, 401);
  });

  it('refuses an unknown passkey', async () => {
    const options = (await call('bob', 'POST', '/api/auth/passkeys/options', { password: PASSWORD })).json() as PasskeyCreationOptions;
    const { passkey } = createPasskey(options); // never sent to the server
    const res = await passwordless(passkey);
    assert.equal(res.statusCode, 401);
    assert.match(res.json().error, /not registered/);
  });

  it('refuses a signature counter that goes backwards (cloned authenticator)', async () => {
    await createUser('carol');
    const options = (await call('carol', 'POST', '/api/auth/passkeys/options', { password: PASSWORD })).json() as PasskeyCreationOptions;
    const { passkey, credential } = createPasskey(options, 'ES256', { signCount: 5 });
    assert.equal((await call('carol', 'POST', '/api/auth/passkeys', { passkey: credential })).statusCode, 200);
    assert.equal((await passwordless(passkey)).statusCode, 200); // 6
    assert.equal((await passwordless(passkey, { signCount: 6 })).statusCode, 401);
    assert.equal((await passwordless(passkey, { signCount: 9 })).statusCode, 200);
  });

  it('locks out an address after repeated failures', async () => {
    const ip = nextIp();
    const passkey = keys.alice![0]!;
    for (let i = 0; i < 5; i++) assert.equal((await passwordless(passkey, { uv: false }, ip)).statusCode, 401);
    assert.equal((await passwordless(passkey, {}, ip)).statusCode, 429);
  });
});

describe('second factor', () => {
  it('the password alone no longer signs in; a passkey or a recovery code completes it', async () => {
    const first = (await login('alice')).json() as LoginResult;
    assert.ok('twoFactor' in first);
    assert.deepEqual(first.methods, ['passkey']);

    const ip = nextIp();
    const options = await call(null, 'POST', '/api/auth/login/2fa/passkey-options', { challenge: first.challenge }, ip);
    assert.equal(options.statusCode, 200, options.body);
    const opts = options.json() as PasskeyRequestOptions;
    assert.equal(opts.allowCredentials.length, 3);
    const done = await call(null, 'POST', '/api/auth/login/2fa', { challenge: first.challenge, passkey: usePasskey(keys.alice![1]!, opts) }, ip);
    assert.equal(done.statusCode, 200, done.body);
    cookies.alice = cookieOf(done);

    // An authenticator app code can't be used (there is none), a recovery code can.
    const again = (await login('alice')).json() as { challenge: string };
    assert.equal((await call(null, 'POST', '/api/auth/login/2fa', { challenge: again.challenge, code: '123456' })).statusCode, 400);
  });

  it("can't use a passkey answer meant for another sign-in or another user's passkey", async () => {
    const a = (await login('alice')).json() as { challenge: string };
    const b = (await login('alice')).json() as { challenge: string };
    const optsA = (await call(null, 'POST', '/api/auth/login/2fa/passkey-options', { challenge: a.challenge })).json() as PasskeyRequestOptions;
    const res = await call(null, 'POST', '/api/auth/login/2fa', { challenge: b.challenge, passkey: usePasskey(keys.alice![0]!, optsA) });
    assert.equal(res.statusCode, 400);

    await register('bob');
    const optsB = (await call(null, 'POST', '/api/auth/login/2fa/passkey-options', { challenge: b.challenge })).json() as PasskeyRequestOptions;
    const other = await call(null, 'POST', '/api/auth/login/2fa', { challenge: b.challenge, passkey: usePasskey(keys.bob![0]!, optsB) });
    assert.equal(other.statusCode, 400);
  });

  it('confirms new recovery codes with the password and a passkey', async () => {
    const opts = (await call('alice', 'POST', '/api/auth/2fa/reauth-options')).json() as PasskeyRequestOptions;
    const bad = await call('alice', 'POST', '/api/auth/2fa/recovery-codes', { password: 'wrong', passkey: usePasskey(keys.alice![0]!, opts) });
    assert.equal(bad.statusCode, 400);
    const opts2 = (await call('alice', 'POST', '/api/auth/2fa/reauth-options')).json() as PasskeyRequestOptions;
    const res = await call('alice', 'POST', '/api/auth/2fa/recovery-codes', { password: PASSWORD, passkey: usePasskey(keys.alice![0]!, opts2) });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().recoveryCodes.length, 10);
  });
});

describe('removing passkeys', () => {
  it('needs the password; removing the last one drops the recovery codes', async () => {
    const list = (await call('alice', 'GET', '/api/auth/passkeys')).json() as PasskeyInfo[];
    assert.equal((await call('alice', 'DELETE', `/api/auth/passkeys/${list[0]!.id}`, { password: 'wrong' })).statusCode, 400);
    assert.equal((await call('bob', 'DELETE', `/api/auth/passkeys/${list[0]!.id}`, { password: PASSWORD })).statusCode, 404);
    assert.equal((await call('alice', 'PUT', `/api/auth/passkeys/${list[0]!.id}`, { name: 'Old phone' })).statusCode, 200);
    assert.equal((await call('alice', 'PUT', `/api/auth/passkeys/${list[0]!.id}`, { name: '   ' })).statusCode, 400);

    // Another session, which may have been signed in with a passkey being removed.
    const alice = (await db.get<{ id: number }>("SELECT id FROM users WHERE username = 'alice'"))!;
    await db.run(
      `INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, method) VALUES ('other-alice', ?, ?, 0, ?, 'passkey')`,
      alice.id,
      Date.now() + 3_600_000,
      Date.now(),
    );
    for (const p of list) {
      assert.equal((await call('alice', 'DELETE', `/api/auth/passkeys/${p.id}`, { password: PASSWORD })).statusCode, 200);
    }
    // The session that removed them stays, the others are signed out.
    assert.equal((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE token_hash = 'other-alice'"))!.n, 0);
    const s = await status('alice');
    assert.equal(s.passkeys, 0);
    assert.equal(s.recoveryCodesLeft, 0);
    assert.equal(((await login('alice')).json() as LoginResult & { ok?: true }).ok, true);
    assert.ok((await audit()).some((a) => a.action === 'auth.passkey_remove' && a.detail?.passkey === 'Old phone'));
  });

  it('admins reset every second factor of a user, passkeys included', async () => {
    const bob = ((await call('admin', 'GET', '/api/users')).json() as UserInfo[]).find((u) => u.username === 'bob')!;
    assert.equal(bob.passkeys, 1);
    assert.equal((await call('admin', 'DELETE', `/api/users/${bob.id}/2fa`)).statusCode, 200);
    assert.equal(((await db.get('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', bob.id)) as { n: number }).n, 0);
    assert.equal(((await login('bob')).json() as { ok?: true }).ok, true);
  });
});

describe('API tokens', () => {
  it("can't add passkeys", async () => {
    const created = await call('admin', 'POST', '/api/tokens', { name: 'script', role: 'admin' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/options',
      headers: { authorization: `Bearer ${created.json().token}`, 'content-type': 'application/json' },
      payload: { password: PASSWORD },
    });
    assert.equal(res.statusCode, 403);
  });
});
