import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { AuditRecord, LoginPolicyInfo, OidcIdentityInfo, TwoFactorSetup, UserInfo } from '../shared/api.ts';

/**
 * OIDC sign-in against a fake provider: discovery, keys, the code exchange
 * (client secret + PKCE), ID token checks, account creation and roles from
 * groups, linking, and the app's own second factor afterwards.
 */

// ---------------------------------------------------------------- the provider

const CLIENT_ID = 'printers';
const CLIENT_SECRET = 'pr!nter secret';
const signing = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'key-1';

interface Account {
  sub: string;
  preferred_username?: string;
  email?: string;
  email_verified?: boolean;
  groups?: string[];
}
/** What the next issued code signs in as, and how to tamper with its ID token. */
const pending = new Map<string, { account: Account; nonce: string; challenge: string; tamper?: (claims: Record<string, unknown>) => void; key?: crypto.KeyObject }>();
const accessTokens = new Map<string, Account>();
let tokenRequests: { authorization?: string; body: URLSearchParams }[] = [];

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
function jwt(claims: Record<string, unknown>, key: crypto.KeyObject = signing.privateKey) {
  const head = b64({ alg: 'RS256', kid: KID, typ: 'JWT' });
  const body = b64(claims);
  return `${head}.${body}.${crypto.sign('sha256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}

let issuer = '';
const provider = http.createServer(async (req, res) => {
  const url = new URL(req.url!, issuer);
  const json = (status: number, body: object) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === '/.well-known/openid-configuration') {
    return json(200, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      userinfo_endpoint: `${issuer}/userinfo`,
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
    });
  }
  if (url.pathname === '/jwks') {
    return json(200, { keys: [{ ...signing.publicKey.export({ format: 'jwk' }), kid: KID, use: 'sig', alg: 'RS256' }] });
  }
  if (url.pathname === '/token' && req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = new URLSearchParams(raw);
    tokenRequests.push({ authorization: req.headers.authorization, body });
    const expected = `Basic ${Buffer.from(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET).replace(/%20/g, '+')}`).toString('base64')}`;
    if (req.headers.authorization !== expected) return json(401, { error: 'invalid_client' });
    const grant = pending.get(body.get('code') ?? '');
    pending.delete(body.get('code') ?? '');
    if (!grant) return json(400, { error: 'invalid_grant' });
    const challenge = crypto.createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url');
    if (challenge !== grant.challenge || body.get('redirect_uri') !== 'http://localhost/api/auth/oidc/callback') {
      return json(400, { error: 'invalid_grant' });
    }
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = { iss: issuer, aud: CLIENT_ID, sub: grant.account.sub, iat: now, exp: now + 300, nonce: grant.nonce };
    if (grant.account.preferred_username) claims.preferred_username = grant.account.preferred_username;
    if (grant.account.email) claims.email = grant.account.email;
    if (grant.account.email_verified !== undefined) claims.email_verified = grant.account.email_verified;
    grant.tamper?.(claims);
    const access = crypto.randomBytes(16).toString('hex');
    accessTokens.set(access, grant.account);
    return json(200, { access_token: access, token_type: 'Bearer', id_token: jwt(claims, grant.key) });
  }
  if (url.pathname === '/userinfo') {
    const account = accessTokens.get(String(req.headers.authorization).replace(/^Bearer /, ''));
    if (!account) return json(401, { error: 'invalid_token' });
    // Groups only come from the user info endpoint here.
    return json(200, { sub: account.sub, groups: account.groups ?? [] });
  }
  json(404, { error: 'not found' });
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
issuer = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;

process.env.OIDC_ISSUER = issuer;
process.env.OIDC_CLIENT_ID = CLIENT_ID;
process.env.OIDC_CLIENT_SECRET = CLIENT_SECRET;
process.env.PUBLIC_URL = 'http://localhost';
process.env.OIDC_AUTO_CREATE = 'true';
process.env.OIDC_LABEL = 'Authentik';
process.env.OIDC_GROUPS_CLAIM = 'groups';
process.env.OIDC_ADMIN_GROUPS = 'admins';
process.env.OIDC_OPERATOR_GROUPS = 'makers';
process.env.OIDC_VIEWER_GROUPS = 'family, friends';

// config.ts reads the environment when first imported: after the variables above.
const { buildApp } = await import('../server/app.ts');
const { config } = await import('../server/config.ts');
const { db } = await import('../server/db.ts');
const { resetOidcCache } = await import('../server/oidc.ts');
const { base32Decode, hotp, timeStep } = await import('../server/totp.ts');

// ---------------------------------------------------------------- the app

let app: FastifyInstance;
const PASSWORD = 'Sup3r-Secret!';
const cookies: Record<string, string> = {};
let ipCounter = 1;
const nextIp = () => `10.3.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;
const base = config.oidc!;

const cookieNamed = (res: { headers: Record<string, unknown> }, name: string) => {
  const all = ([] as string[]).concat((res.headers['set-cookie'] as string | string[] | undefined) ?? []);
  return all.find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))?.split(';')[0];
};

function call(as: string | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const headers: Record<string, string> = { 'x-requested-with': 'test' };
  if (payload) headers['content-type'] = 'application/json';
  if (as) headers.cookie = cookies[as]!;
  return app.inject({ method, url, headers, payload, remoteAddress: nextIp() });
}

interface Outcome {
  params: URLSearchParams;
  session: string | undefined;
}

/**
 * Go through a sign-in as `account`: start it (login, or link as `linkAs`),
 * "sign in" at the provider, and come back to the callback.
 */
async function signIn(
  account: Account,
  options: { linkAs?: string; tamper?: (claims: Record<string, unknown>) => void; key?: crypto.KeyObject; withoutCookie?: boolean; error?: string } = {},
): Promise<Outcome> {
  const start = options.linkAs
    ? await call(options.linkAs, 'POST', '/api/auth/oidc/link', { password: PASSWORD })
    : await call(null, 'POST', '/api/auth/oidc/start');
  assert.equal(start.statusCode, 200, start.body);
  const stateCookie = cookieNamed(start, 'bc_oidc')!;
  assert.ok(stateCookie);
  const authorize = new URL(start.json().url);
  assert.equal(authorize.origin + authorize.pathname, `${issuer}/authorize`);
  assert.equal(authorize.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('scope'), 'openid profile email');

  const code = crypto.randomBytes(12).toString('hex');
  pending.set(code, {
    account,
    nonce: authorize.searchParams.get('nonce')!,
    challenge: authorize.searchParams.get('code_challenge')!,
    tamper: options.tamper,
    key: options.key,
  });
  const query = new URLSearchParams({ state: authorize.searchParams.get('state')! });
  if (options.error) query.set('error', options.error);
  else query.set('code', code);
  const callback = await app.inject({
    method: 'GET',
    url: `/api/auth/oidc/callback?${query}`,
    headers: options.withoutCookie ? {} : { cookie: stateCookie },
    remoteAddress: nextIp(),
  });
  assert.equal(callback.statusCode, 303, callback.body);
  const location = String(callback.headers.location);
  assert.ok(location.startsWith('/#/oidc?'), location);
  return { params: new URLSearchParams(location.slice('/#/oidc?'.length)), session: cookieNamed(callback, 'bc_session') };
}

const whoAmI = async (session: string | undefined) =>
  session ? (await app.inject({ method: 'GET', url: '/api/auth/state', headers: { cookie: session } })).json().user : null;
const audit = async () => (await call('admin', 'GET', '/api/audit')).json() as AuditRecord[];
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
  cookies.admin = cookieNamed(res, 'bc_session')!;
});

beforeEach(() => {
  config.oidc = { ...base };
  resetOidcCache();
  tokenRequests = [];
});

after(async () => {
  await app.close();
  provider.close();
});

describe('configuration', () => {
  it('shows the button label to everyone and the setup to admins', async () => {
    const state = (await app.inject({ method: 'GET', url: '/api/auth/state' })).json();
    assert.equal(state.oidc, 'Authentik');
    const policy = (await call('admin', 'GET', '/api/auth/policy')).json() as LoginPolicyInfo;
    assert.deepEqual(policy.oidc, {
      issuer,
      label: 'Authentik',
      autoCreate: true,
      defaultRole: 'viewer',
      groups: true,
      twoFactor: 'local',
      redirectUri: 'http://localhost/api/auth/oidc/callback',
    });
  });
});

describe('signing in', () => {
  it('creates an account with the role from the groups, then signs it in again', async () => {
    const first = await signIn({ sub: 'u-1', preferred_username: 'oscar', email: 'oscar@example.com', groups: ['makers'] });
    assert.equal(first.params.get('ok'), '1');
    const user = await whoAmI(first.session);
    assert.equal(user.username, 'oscar');
    assert.equal(user.role, 'operator');
    assert.equal(user.email, 'oscar@example.com');
    // Client secret (basic auth) and PKCE verifier went to the token endpoint.
    assert.ok(tokenRequests[0]!.body.get('code_verifier'));
    assert.equal(tokenRequests[0]!.body.get('client_secret'), null);

    const oscar = (await users()).find((u) => u.username === 'oscar')!;
    assert.equal(oscar.sso, true);
    const created = (await audit()).find((a) => a.action === 'auth.oidc_create')!;
    assert.deepEqual(created.detail, { role: 'operator', email: 'oscar@example.com' });

    // The groups decide the role at every sign-in.
    const again = await signIn({ sub: 'u-1', preferred_username: 'renamed', groups: ['admins', 'family'] });
    const same = await whoAmI(again.session);
    assert.equal(same.username, 'oscar');
    assert.equal(same.role, 'admin');
  });

  it('refuses someone in none of the groups', async () => {
    const res = await signIn({ sub: 'u-2', preferred_username: 'mallory', groups: ['strangers'] });
    assert.equal(res.params.get('error'), 'not-allowed');
    assert.equal(res.session, undefined);
    assert.ok(!(await users()).some((u) => u.username === 'mallory'));
  });

  it("won't take over an existing account by its name", async () => {
    const res = await signIn({ sub: 'u-3', preferred_username: 'admin', groups: ['admins'] });
    assert.equal(res.params.get('error'), 'username-taken');
    assert.equal(res.session, undefined);
  });

  it('needs linking first when accounts are not created automatically', async () => {
    config.oidc = { ...base, autoCreate: false };
    const res = await signIn({ sub: 'u-4', preferred_username: 'nora', groups: ['family'] });
    assert.equal(res.params.get('error'), 'no-account');
  });

  it('reports a sign-in cancelled at the provider', async () => {
    const res = await signIn({ sub: 'u-1' }, { error: 'access_denied' });
    assert.equal(res.params.get('error'), 'denied');
    assert.equal(res.session, undefined);
  });
});

describe('what the callback refuses', () => {
  it('a state that comes back to another browser, or twice', async () => {
    const res = await signIn({ sub: 'u-1', groups: ['makers'] }, { withoutCookie: true });
    assert.equal(res.params.get('error'), 'expired');
    assert.equal(res.session, undefined);

    const start = await call(null, 'POST', '/api/auth/oidc/start');
    const stateCookie = cookieNamed(start, 'bc_oidc')!;
    const state = new URL(start.json().url).searchParams.get('state')!;
    const once = await app.inject({ method: 'GET', url: `/api/auth/oidc/callback?state=${state}&error=access_denied`, headers: { cookie: stateCookie } });
    assert.equal(new URLSearchParams(String(once.headers.location).split('?')[1]).get('error'), 'denied');
    const twice = await app.inject({ method: 'GET', url: `/api/auth/oidc/callback?state=${state}&code=x`, headers: { cookie: stateCookie } });
    assert.equal(new URLSearchParams(String(twice.headers.location).split('?')[1]).get('error'), 'expired');
  });

  for (const [name, options] of [
    ['a wrong nonce', { tamper: (c: Record<string, unknown>) => (c.nonce = 'other') }],
    ['another audience', { tamper: (c: Record<string, unknown>) => (c.aud = 'someone-else') }],
    ['another issuer', { tamper: (c: Record<string, unknown>) => (c.iss = 'https://evil.example') }],
    ['an expired token', { tamper: (c: Record<string, unknown>) => (c.exp = Math.floor(Date.now() / 1000) - 3600) }],
    ['a token signed by another key', { key: otherKey.privateKey }],
  ] as const) {
    it(`an ID token with ${name}`, async () => {
      const res = await signIn({ sub: 'u-1', groups: ['makers'] }, options);
      assert.ok(['failed', 'expired'].includes(res.params.get('error')!), res.params.toString());
      assert.equal(res.session, undefined);
    });
  }

  it('an unsigned ID token ("alg": "none")', async () => {
    const { verifyIdToken } = await import('../server/oidc.ts');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: 'none' })}.${b64({ iss: issuer, aud: CLIENT_ID, sub: 'u-1', exp: now + 60, nonce: 'n' })}.`;
    await assert.rejects(verifyIdToken(unsigned, 'n'), /unsupported ID token algorithm/);
  });
});

describe('linking', () => {
  it('links a provider account to a signed-in user, who then signs in with it', async () => {
    assert.equal((await call('admin', 'POST', '/api/users', { username: 'linda', password: PASSWORD, role: 'viewer' })).statusCode, 200);
    cookies.linda = cookieNamed(await call(null, 'POST', '/api/auth/login', { username: 'linda', password: PASSWORD }), 'bc_session')!;
    assert.equal((await call('linda', 'POST', '/api/auth/oidc/link', { password: 'wrong' })).statusCode, 400);

    const linked = await signIn({ sub: 'l-1', preferred_username: 'linda.p', email: 'linda@example.com', groups: ['family'] }, { linkAs: 'linda' });
    assert.equal(linked.params.get('linked'), '1');
    const identities = (await call('linda', 'GET', '/api/auth/oidc/identities')).json() as OidcIdentityInfo[];
    assert.equal(identities.length, 1);
    assert.equal(identities[0]!.email, 'linda@example.com');

    const res = await signIn({ sub: 'l-1', groups: ['family'] });
    assert.equal((await whoAmI(res.session)).username, 'linda');

    // Already linked to linda: refused for someone else.
    const elsewhere = await signIn({ sub: 'l-1', groups: ['family'] }, { linkAs: 'admin' });
    assert.equal(elsewhere.params.get('error'), 'linked-elsewhere');
  });

  it('refused by the groups, a linked account loses its sessions and tokens, and its password stops working until the groups let it in', async () => {
    assert.equal((await call('admin', 'POST', '/api/users', { username: 'lars', password: PASSWORD, role: 'viewer' })).statusCode, 200);
    cookies.lars = cookieNamed(await call(null, 'POST', '/api/auth/login', { username: 'lars', password: PASSWORD }), 'bc_session')!;
    assert.equal((await signIn({ sub: 'r-1', groups: ['makers'] }, { linkAs: 'lars' })).params.get('linked'), '1');
    const signedIn = await signIn({ sub: 'r-1', groups: ['makers'] });
    assert.equal((await whoAmI(signedIn.session)).role, 'operator');
    const created = await call('lars', 'POST', '/api/tokens', { name: 'script', role: 'operator' });
    assert.equal(created.statusCode, 200, created.body);
    const bearer = { authorization: `Bearer ${created.json().token}` };
    assert.equal((await app.inject({ method: 'GET', url: '/api/printers', headers: bearer })).statusCode, 200);

    // Removed from every group at the provider.
    assert.equal((await signIn({ sub: 'r-1', groups: ['strangers'] })).params.get('error'), 'not-allowed');
    assert.equal(await whoAmI(signedIn.session), null);
    assert.equal(await whoAmI(cookies.lars), null);
    assert.equal((await app.inject({ method: 'GET', url: '/api/printers', headers: bearer })).statusCode, 401);
    const password = await call(null, 'POST', '/api/auth/login', { username: 'lars', password: PASSWORD });
    assert.equal(password.statusCode, 403);
    assert.match(password.json().error, /withdrawn/);
    assert.ok((await audit()).some((a) => a.action === 'user.access_revoked' && a.username === 'lars'));

    // Back in a group: in again, by the provider and by password.
    assert.equal((await whoAmI((await signIn({ sub: 'r-1', groups: ['family'] })).session)).role, 'viewer');
    assert.equal((await call(null, 'POST', '/api/auth/login', { username: 'lars', password: PASSWORD })).statusCode, 200);
  });

  it('asks for the app’s own second factor afterwards (OIDC_2FA=local), not with OIDC_2FA=provider', async () => {
    const setup = (await call('linda', 'POST', '/api/auth/2fa/setup', { password: PASSWORD })).json() as TwoFactorSetup;
    const code = () => hotp(base32Decode(setup.secret), timeStep(Date.now()));
    assert.equal((await call('linda', 'POST', '/api/auth/2fa/enable', { code: code() })).statusCode, 200);

    const res = await signIn({ sub: 'l-1', groups: ['family'] });
    assert.equal(res.session, undefined);
    assert.equal(res.params.get('methods'), 'totp');
    const challenge = res.params.get('challenge')!;
    await db.run('UPDATE users SET totp_last_step = NULL WHERE username = ?', 'linda');
    const done = await call(null, 'POST', '/api/auth/login/2fa', { challenge, code: code() });
    assert.equal(done.statusCode, 200, done.body);

    config.oidc = { ...base, twoFactor: 'provider' };
    const trusted = await signIn({ sub: 'l-1', groups: ['family'] });
    assert.equal((await whoAmI(trusted.session)).username, 'linda');
  });

  it('trusts the provider for the two-factor policy only with OIDC_2FA=provider', async () => {
    // oscar (created by OIDC, no password, no second factor) is an admin now.
    assert.equal((await call('admin', 'POST', '/api/auth/2fa/setup', { password: PASSWORD })).statusCode, 200);
    await db.run(`UPDATE users SET totp_secret = 'x', totp_enabled_at = 1 WHERE username = 'admin'`);
    assert.equal((await call('admin', 'PUT', '/api/auth/policy', { requireTwoFactor: 'admin' })).statusCode, 200);

    const local = await signIn({ sub: 'u-1', groups: ['admins'] });
    assert.equal((await whoAmI(local.session)).twoFactorSetupRequired, true);

    config.oidc = { ...base, twoFactor: 'provider' };
    const trusted = await signIn({ sub: 'u-1', groups: ['admins'] });
    assert.equal((await whoAmI(trusted.session)).twoFactorSetupRequired, undefined);

    // An account without a password confirms with a fresh sign-in instead.
    const status = await app.inject({ method: 'GET', url: '/api/auth/2fa', headers: { cookie: local.session! } });
    assert.equal(status.json().password, false);
    const totp = await app.inject({
      method: 'POST',
      url: '/api/auth/2fa/setup',
      headers: { cookie: local.session!, 'x-requested-with': 'test', 'content-type': 'application/json' },
      payload: {},
    });
    assert.equal(totp.statusCode, 200, totp.body);
    assert.equal((await call('admin', 'PUT', '/api/auth/policy', { requireTwoFactor: 'none' })).statusCode, 200);
  });

  it("won't unlink the only way to sign in", async () => {
    const session = (await signIn({ sub: 'u-1', groups: ['admins'] })).session!;
    const ids = (await app.inject({ method: 'GET', url: '/api/auth/oidc/identities', headers: { cookie: session } })).json() as OidcIdentityInfo[];
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/auth/oidc/identities/${ids[0]!.id}`,
      headers: { cookie: session, 'x-requested-with': 'test' },
    });
    assert.equal(res.statusCode, 409);

    // linda has a password: she can.
    const mine = (await call('linda', 'GET', '/api/auth/oidc/identities')).json() as OidcIdentityInfo[];
    assert.equal((await call('linda', 'DELETE', `/api/auth/oidc/identities/${mine[0]!.id}`)).statusCode, 200);
    assert.equal(((await call('linda', 'GET', '/api/auth/oidc/identities')).json() as unknown[]).length, 0);
  });
});
