import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  TWO_FACTOR_POLICIES,
  policyCovers,
  type LoginPolicyInfo,
  type OidcIdentityInfo,
  type PasskeyAssertion,
  type PasskeyAttestation,
  type PasskeyCreationOptions,
  type PasskeyInfo,
  type PasskeyRegistered,
  type PasskeyRequestOptions,
  type Role,
  type TwoFactorPolicy,
} from '../../shared/api.ts';
import { ACCOUNT } from '../../shared/forms.ts';
import { audit } from '../audit.ts';
import {
  ACCESS_WITHDRAWN,
  clearLoginFailures,
  createSession,
  getUser,
  loginBlockedFor,
  loginTaken,
  recordLoginFailure,
  restoreGroupAccess,
  revokeGroupAccess,
  SESSION_COOKIE,
  sessionSignedInAt,
  setRole,
  setSessionCookie,
  verifyPassword,
} from '../auth.ts';
import { config } from '../config.ts';
import { db, isUniqueViolation } from '../db.ts';
import { HttpError } from '../http-error.ts';
import {
  OIDC_STATE_TTL_MS,
  OidcError,
  finishOidc,
  identityUser,
  linkIdentity,
  listIdentities,
  startOidc,
  takeOidcState,
  touchIdentity,
  unlinkIdentity,
  type OidcProfile,
} from '../oidc.ts';
import { NO_PASSWORD, roleFromGroups } from '../proxy-auth.ts';
import { loginPolicy, setSetting } from '../settings.ts';
import {
  createLoginChallenge,
  findLoginChallenge,
  hasSecondFactor,
  type SecondFactor,
  passkeyRemoved,
  recoveryCodesForFirstPasskey,
  secondFactorMethods,
  twoFactorEnabled,
  twoFactorRequiredFor,
  useSecondFactor,
} from '../two-factor.ts';
import { idParams, type IdParams } from '../validation.ts';
import {
  PasskeyError,
  assertionOptions,
  deletePasskey,
  listPasskeys,
  passkeyCount,
  registrationOptions,
  relyingParty,
  renamePasskey,
  verifyAssertion,
  verifyRegistration,
} from '../webauthn.ts';

/**
 * Passkeys, OIDC sign-in and the two-factor policy (see webauthn.ts,
 * oidc.ts, settings.ts).
 */

/** A session this recent counts as having just entered one's credentials (accounts without a password). */
export const REAUTH_WINDOW_MS = 10 * 60_000;
const OIDC_COOKIE = 'bc_oidc';
const OIDC_COOKIE_PATH = '/api/auth/oidc';

/**
 * Prove it's the account's owner before changing how it signs in: the
 * password, or for accounts without one (created by OIDC or the proxy), a
 * session signed in within REAUTH_WINDOW_MS. Returns an error or null.
 */
export async function confirmIdentity(request: FastifyRequest, password: string | undefined): Promise<string | null> {
  const user = (await getUser(request.user!.id))!;
  if (user.password_hash.startsWith('scrypt$')) {
    // A missing password is checked like a wrong one: no branch skips the check.
    return (await verifyPassword(password ?? '', user.password_hash)) ? null : 'Current password is incorrect';
  }
  const signedInAt = await sessionSignedInAt(request);
  if (signedInAt !== null && Date.now() - signedInAt < REAUTH_WINDOW_MS) return null;
  return 'Sign out and in again to confirm it’s you, then try again within 10 minutes';
}

export type SecondFactorCheck =
  | { ok: true; method: SecondFactor | 'passkey' }
  | { ok: false; reason: 'code' | 'passkey'; passkey?: string; message?: string };

/**
 * Check the second factor a request brings: a code from the app (or a
 * recovery code), or else a passkey (`purpose`: its challenge). Callers
 * refuse requests with neither first.
 */
export async function checkSecondFactor(
  userId: number,
  proof: { code?: string; passkey?: PasskeyAssertion },
  purpose: 'second-factor' | 'reauth',
  loginChallenge?: string,
): Promise<SecondFactorCheck> {
  if (!proof.passkey) {
    const method = proof.code === undefined ? null : await useSecondFactor(userId, proof.code);
    return method ? { ok: true, method } : { ok: false, reason: 'code' };
  }
  try {
    await verifyAssertion(proof.passkey, purpose, { userId, loginChallenge });
    return { ok: true, method: 'passkey' };
  } catch (err) {
    if (!(err instanceof PasskeyError)) throw err;
    return { ok: false, reason: 'passkey', passkey: err.reason, message: err.message };
  }
}

const b64uString = (maxLength: number) => ({ type: 'string', maxLength, pattern: '^[A-Za-z0-9_-]*$', errorMessage: 'Malformed passkey response' });

export const passkeyAssertionSchema = {
  type: 'object',
  required: ['id', 'type', 'response'],
  additionalProperties: true,
  properties: {
    id: b64uString(2048),
    type: { const: 'public-key' },
    response: {
      type: 'object',
      required: ['clientDataJSON', 'authenticatorData', 'signature'],
      properties: {
        clientDataJSON: b64uString(8192),
        authenticatorData: b64uString(8192),
        signature: b64uString(2048),
        userHandle: { anyOf: [b64uString(128), { type: 'null' }] },
      },
    },
  },
};

const passkeyAttestationSchema = {
  type: 'object',
  required: ['id', 'type', 'response'],
  additionalProperties: true,
  properties: {
    id: b64uString(2048),
    type: { const: 'public-key' },
    response: {
      type: 'object',
      required: ['clientDataJSON', 'attestationObject'],
      properties: {
        clientDataJSON: b64uString(8192),
        attestationObject: b64uString(65536),
        transports: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 20 } },
      },
    },
  },
};

const PASSWORD_RULE = 'Current password is incorrect';
const passwordProperty = { type: 'string', maxLength: ACCOUNT.password.maxLength, errorMessage: PASSWORD_RULE };
const passwordBody = { type: 'object', additionalProperties: false, properties: { password: passwordProperty } };
const NAME_RULE = `Name must be 1–${ACCOUNT.passkeyName.maxLength} characters`;
const nameProperty = { type: 'string', maxLength: ACCOUNT.passkeyName.maxLength, errorMessage: NAME_RULE };

const credentialLimit = { rateLimit: { max: 10, timeWindow: '1 minute' } };
const self = { access: 'viewer' as const };
const ownAccount = { ...self, sessionOnly: true };
const userAdmin = { access: 'admin' as const, sessionOnly: true };
/** While the two-factor policy makes the user set up a second factor first. */
const setupAllowed = { ...ownAccount, twoFactorSetup: true };

/** Passkeys used without a password don't name an account: throttled per address only. */
const PASSKEY_THROTTLE_NAME = null;

function cleanName(value: string | undefined, fallback: string): string {
  const name = (value ?? '').trim().replace(/\s+/g, ' ');
  return name || fallback;
}

async function startSession(request: FastifyRequest, reply: FastifyReply, userId: number, method: 'passkey' | 'oidc') {
  setSessionCookie(reply, await createSession(userId, request, method));
}

/** Binds the sign-in to this browser: the callback must come back with the same state. */
function setOidcCookie(reply: FastifyReply, state: string) {
  reply.setCookie(OIDC_COOKIE, state, {
    path: OIDC_COOKIE_PATH,
    httpOnly: true,
    // Lax, not Strict: the provider sends the browser back with a cross-site navigation.
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: Math.floor(OIDC_STATE_TTL_MS / 1000),
  });
}

/** Start an OIDC sign-in and set its cookie: returns the provider URL. */
async function beginOidc(reply: FastifyReply, mode: 'login' | 'link', userId: number | null): Promise<{ url: string }> {
  let started: { url: string; state: string };
  try {
    started = await startOidc(mode, userId);
  } catch (err) {
    if (!(err instanceof OidcError)) throw err;
    reply.log.warn({ err }, 'OIDC provider unavailable');
    throw new HttpError(502, 'The sign-in provider is unavailable, try again later');
  }
  setOidcCookie(reply, started.state);
  return { url: started.url };
}

// ---------------------------------------------------------------- anonymous

export async function signInRoutes(app: FastifyInstance) {
  /** Passwordless sign-in, step 1: a challenge for any passkey registered here. */
  app.post('/api/auth/passkey/options', { config: credentialLimit }, async (request): Promise<PasskeyRequestOptions> =>
    await assertionOptions(relyingParty(request), 'login'),
  );

  /** Passwordless sign-in, step 2: the passkey's answer. A passkey verifies the user itself, so no second factor is asked. */
  app.post<{ Body: { passkey: PasskeyAssertion } }>(
    '/api/auth/passkey/login',
    {
      config: credentialLimit,
      schema: { body: { type: 'object', required: ['passkey'], additionalProperties: false, properties: { passkey: passkeyAssertionSchema } } },
    },
    async (request, reply) => {
      const blocked = loginBlockedFor(request.ip, PASSKEY_THROTTLE_NAME);
      if (blocked > 0) {
        await audit(request, { action: 'auth.login', outcome: 'blocked', username: null, detail: { method: 'passkey' } });
        return reply.code(429).send({ error: `Too many failed attempts. Try again in ${Math.ceil(blocked / 60_000)} min.` });
      }
      let result: Awaited<ReturnType<typeof verifyAssertion>>;
      try {
        result = await verifyAssertion(request.body.passkey, 'login');
      } catch (err) {
        if (!(err instanceof PasskeyError)) throw err;
        const locked = recordLoginFailure(request.ip, PASSKEY_THROTTLE_NAME);
        await audit(request, {
          action: 'auth.login',
          outcome: 'failure',
          username: null,
          detail: { method: 'passkey', reason: err.reason, ...(locked ? { lockout: true } : {}) },
        });
        return reply.code(401).send({ error: err.message });
      }
      const user = (await getUser(result.userId))!;
      clearLoginFailures(request.ip, PASSKEY_THROTTLE_NAME);
      if (user.access_revoked_at !== null) {
        await audit(request, { action: 'auth.login', outcome: 'blocked', username: user.username, detail: { method: 'passkey', reason: 'access withdrawn' } });
        return reply.code(403).send({ error: ACCESS_WITHDRAWN });
      }
      await startSession(request, reply, user.id, 'passkey');
      await audit(request, { action: 'auth.login', username: user.username, detail: { method: 'passkey', passkey: result.passkey.name } });
      return { ok: true };
    },
  );

  /** Second step with a passkey: a challenge for the account's passkeys, tied to this sign-in. */
  app.post<{ Body: { challenge: string } }>(
    '/api/auth/login/2fa/passkey-options',
    {
      config: credentialLimit,
      schema: {
        body: {
          type: 'object',
          required: ['challenge'],
          additionalProperties: false,
          properties: { challenge: { type: 'string', maxLength: 100, errorMessage: 'Sign-in expired, enter your password again' } },
        },
      },
    },
    async (request, reply): Promise<PasskeyRequestOptions | void> => {
      const challenge = await findLoginChallenge(request.body.challenge);
      if (!challenge) return reply.code(401).send({ error: 'Sign-in expired, enter your password again' });
      if (await passkeyCount(challenge.userId) === 0) return reply.code(409).send({ error: 'This account has no passkey' });
      return await assertionOptions(relyingParty(request), 'second-factor', challenge.userId, challenge.tokenHash);
    },
  );

  // ------------------------------------------------------------ OIDC

  /** Where to send the browser to sign in at the provider. */
  app.post('/api/auth/oidc/start', { config: credentialLimit }, async (_request, reply) => {
    if (!config.oidc) return reply.code(404).send({ error: 'OIDC sign-in is not set up on this server' });
    return beginOidc(reply, 'login', null);
  });

  /** The provider sends the browser back here; the outcome goes to the app as #/oidc?... */
  app.get<{ Querystring: Record<string, string | undefined> }>(
    '/api/auth/oidc/callback',
    { config: credentialLimit },
    async (request, reply) => {
      const back = (params: Record<string, string>) => reply.redirect(`/#/oidc?${new URLSearchParams(params)}`, 303);
      const fail = async (code: string, detail: string, username: string | null = null) => {
        await audit(request, { action: 'auth.oidc', outcome: 'failure', username, detail: { reason: detail.slice(0, 300) } });
        return back({ error: code });
      };
      reply.clearCookie(OIDC_COOKIE, { path: OIDC_COOKIE_PATH });
      if (!config.oidc) return back({ error: 'disabled' });

      const query = request.query ?? {};
      const stateParam = typeof query.state === 'string' ? query.state : '';
      const cookie = request.cookies[OIDC_COOKIE] ?? '';
      // The state must come back to the browser that started the sign-in (login CSRF).
      const sameBrowser =
        !!stateParam && cookie.length === stateParam.length && crypto.timingSafeEqual(Buffer.from(cookie), Buffer.from(stateParam));
      const state = sameBrowser ? await takeOidcState(stateParam) : null;
      if (!state) return fail('expired', sameBrowser ? 'unknown or expired state' : 'state does not match this browser');
      if (typeof query.error === 'string') {
        return fail(query.error === 'access_denied' ? 'denied' : 'failed', `provider error: ${query.error} ${query.error_description ?? ''}`);
      }
      if (typeof query.code !== 'string' || !query.code || query.code.length > 2048) return fail('failed', 'no authorization code');

      let profile: OidcProfile;
      try {
        profile = await finishOidc(query.code, state);
      } catch (err) {
        if (!(err instanceof OidcError)) throw err;
        request.log.warn({ err }, 'OIDC sign-in failed');
        return fail(err.code, err.message);
      }

      if (state.mode === 'link') {
        const user = await getUser(state.userId!);
        if (!user) return fail('expired', 'account removed during the link');
        const owner = await identityUser(profile.subject);
        if (owner !== null) {
          return fail(owner === user.id ? 'already-linked' : 'linked-elsewhere', 'provider account already linked', user.username);
        }
        await linkIdentity(user.id, profile);
        await audit(request, { action: 'auth.oidc_link', username: user.username, detail: { issuer: config.oidc.issuer, email: profile.email } });
        return back({ linked: '1' });
      }

      const s = config.oidc;
      const groupRole = s.groupsClaim ? roleFromGroups(profile.groups, s.roleGroups) : null;
      if (s.groupsClaim && !groupRole) {
        // A linked account the groups refuse loses its sessions and API tokens,
        // and its password and passkeys stop working too, until they let it in again.
        const refused = await identityUser(profile.subject);
        const target = refused === null ? undefined : await getUser(refused);
        if (target && (await revokeGroupAccess(target.id))) {
          await audit(request, { action: 'user.access_revoked', username: target.username, detail: { target: target.username, source: 'OIDC groups' } });
        }
        return fail('not-allowed', `in none of the OIDC_*_GROUPS (${profile.groups.join(', ').slice(0, 200)})`, target?.username ?? profile.username);
      }

      let userId = await identityUser(profile.subject);
      if (userId === null) {
        if (!s.autoCreate) return fail('no-account', 'no linked account (OIDC_AUTO_CREATE is off)', profile.username);
        const created = await createOidcAccount(profile, groupRole ?? s.defaultRole);
        if ('error' in created) return fail(created.error, created.detail, profile.username);
        userId = created.id;
        await audit(request, { action: 'auth.oidc_create', username: created.username, detail: { role: created.role, email: created.email } });
      }
      await touchIdentity(profile.subject, profile.email);
      let user = (await getUser(userId))!;
      if (user.access_revoked_at !== null && (await restoreGroupAccess(user.id))) {
        await audit(request, { action: 'user.access_restored', username: user.username, detail: { target: user.username, source: 'OIDC groups' } });
      }

      // With groups, the provider decides the role (the last admin is never demoted).
      if (groupRole && groupRole !== user.role && await setRole(user.id, groupRole)) {
        await audit(request, {
          action: 'user.role_change',
          username: user.username,
          detail: { target: user.username, from: user.role, to: groupRole, source: 'OIDC groups' },
        });
        user = (await getUser(userId))!;
      }

      // OIDC_2FA=local: the app's own second factor is still asked.
      if (s.twoFactor === 'local' && await hasSecondFactor(user.id)) {
        const { token, expiresAt } = await createLoginChallenge(user.id);
        await audit(request, { action: 'auth.login_oidc', username: user.username, detail: { next: '2fa' } });
        return back({ challenge: token, expires: String(expiresAt), methods: (await secondFactorMethods(user.id)).join(',') });
      }
      await startSession(request, reply, user.id, 'oidc');
      await audit(request, { action: 'auth.login', username: user.username, detail: { method: 'oidc' } });
      return back({ ok: '1' });
    },
  );
}

/** An account for a first OIDC sign-in (OIDC_AUTO_CREATE), linked to the provider account. */
async function createOidcAccount(
  profile: OidcProfile,
  role: Role,
): Promise<{ id: number; username: string; role: Role; email: string | null } | { error: string; detail: string }> {
  const username = profile.username;
  const { minLength, maxLength } = ACCOUNT.username;
  if (!username || !/^[\w.@-]+$/.test(username) || username.length < minLength || username.length > maxLength) {
    return { error: 'invalid-username', detail: `unusable username "${String(username).slice(0, 64)}" (${config.oidc!.usernameClaim})` };
  }
  if (await loginTaken(username)) return { error: 'username-taken', detail: `username ${username} is taken by an unlinked account` };
  const email = profile.email && profile.email.length <= ACCOUNT.email.maxLength && !(await loginTaken(profile.email)) ? profile.email : null;
  const taken = () => Object.assign(new Error('taken'), { taken: true });
  try {
    const id = await db.transaction(async (tx) => {
      if (await loginTaken(username, null, tx)) throw taken();
      const created = await tx.get<{ id: number }>(
        'INSERT INTO users (username, password_hash, role, email, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
        username,
        NO_PASSWORD,
        role,
        email,
        Date.now(),
      );
      if (!(await linkIdentity(created!.id, profile, tx))) throw taken();
      return created!.id;
    });
    return { id, username, role, email };
  } catch (err) {
    if ((err as { taken?: boolean }).taken || isUniqueViolation(err)) {
      return { error: 'username-taken', detail: `username ${username} was just taken` };
    }
    throw err;
  }
}

// ---------------------------------------------------------------- signed in

export async function signInAccountRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------ passkeys

  app.get('/api/auth/passkeys', { config: setupAllowed }, async (request): Promise<PasskeyInfo[]> => await listPasskeys(request.user!.id));

  /** Adding a passkey, step 1 (needs the password, see confirmIdentity). */
  app.post<{ Body: { password?: string } }>(
    '/api/auth/passkeys/options',
    { config: { ...credentialLimit, ...setupAllowed }, schema: { body: passwordBody } },
    async (request, reply): Promise<PasskeyCreationOptions | void> => {
      const user = request.user!;
      if (await passkeyCount(user.id) >= ACCOUNT.maxPasskeys) {
        return reply.code(409).send({ error: `At most ${ACCOUNT.maxPasskeys} passkeys per account: remove one first` });
      }
      const problem = await confirmIdentity(request, request.body?.password);
      if (problem) {
        await audit(request, { action: 'auth.passkey_add', outcome: 'failure', detail: { reason: 'password' } });
        return reply.code(400).send({ error: problem });
      }
      return await registrationOptions(user, relyingParty(request));
    },
  );

  /** Adding a passkey, step 2: the authenticator's answer. */
  app.post<{ Body: { name?: string; passkey: PasskeyAttestation } }>(
    '/api/auth/passkeys',
    {
      config: { ...credentialLimit, ...setupAllowed },
      schema: {
        body: {
          type: 'object',
          required: ['passkey'],
          additionalProperties: false,
          properties: { name: nameProperty, passkey: passkeyAttestationSchema },
        },
      },
    },
    async (request, reply): Promise<PasskeyRegistered | void> => {
      const userId = request.user!.id;
      if (await passkeyCount(userId) >= ACCOUNT.maxPasskeys) {
        return reply.code(409).send({ error: `At most ${ACCOUNT.maxPasskeys} passkeys per account: remove one first` });
      }
      let passkey: PasskeyInfo;
      try {
        passkey = await verifyRegistration(userId, request.body.passkey, cleanName(request.body.name, 'Passkey'));
      } catch (err) {
        if (!(err instanceof PasskeyError)) throw err;
        await audit(request, { action: 'auth.passkey_add', outcome: 'failure', detail: { reason: err.reason } });
        return reply.code(err.reason === 'already registered' ? 409 : 400).send({ error: err.message });
      }
      const recoveryCodes = await recoveryCodesForFirstPasskey(userId);
      await audit(request, { action: 'auth.passkey_add', detail: { passkey: passkey.name, rpId: passkey.rpId, synced: passkey.backedUp } });
      return { passkey, recoveryCodes };
    },
  );

  app.put<{ Params: IdParams; Body: { name: string } }>(
    '/api/auth/passkeys/:id',
    {
      config: ownAccount,
      schema: {
        params: idParams,
        body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: nameProperty } },
      },
    },
    async (request, reply) => {
      const name = cleanName(request.body.name, '');
      if (!name) return reply.code(400).send({ error: NAME_RULE });
      if (!await renamePasskey(request.user!.id, Number(request.params.id), name)) return reply.code(404).send({ error: 'Passkey not found' });
      return { ok: true };
    },
  );

  /** Needs the password: a stolen session must not remove the owner's way back in. */
  app.delete<{ Params: IdParams; Body: { password?: string } | undefined }>(
    '/api/auth/passkeys/:id',
    {
      config: { ...credentialLimit, ...ownAccount },
      preValidation: async (request: { body: unknown }) => {
        request.body ??= {};
      },
      schema: { params: idParams, body: passwordBody },
    },
    async (request, reply) => {
      const { id: userId, role } = request.user!;
      const id = Number(request.params.id);
      if (!(await listPasskeys(userId)).some((p) => p.id === id)) return reply.code(404).send({ error: 'Passkey not found' });
      if (await twoFactorRequiredFor(role) && !await twoFactorEnabled(userId) && await passkeyCount(userId) === 1) {
        return reply.code(409).send({
          error: 'Two-factor authentication is required for your account: add another passkey or an authenticator app first',
        });
      }
      const user = (await getUser(userId))!;
      if (user.password_hash === NO_PASSWORD && await passkeyCount(userId) === 1 && (await listIdentities(userId)).length === 0) {
        return reply.code(409).send({ error: 'This is your only way to sign in: keep it, or ask an administrator for a password reset link first' });
      }
      const problem = await confirmIdentity(request, request.body?.password);
      if (problem) {
        await audit(request, { action: 'auth.passkey_remove', outcome: 'failure', detail: { reason: 'password' } });
        return reply.code(400).send({ error: problem });
      }
      const removed = await deletePasskey(userId, id);
      if (!removed) return reply.code(404).send({ error: 'Passkey not found' });
      await passkeyRemoved(userId, request.apiToken || request.proxyAuth ? undefined : request.cookies[SESSION_COOKIE]);
      await audit(request, { action: 'auth.passkey_remove', detail: { passkey: removed.name } });
      return { ok: true };
    },
  );

  /** A challenge for one of the user's passkeys, to confirm it's them (in place of a code). */
  app.post('/api/auth/2fa/reauth-options', { config: { ...credentialLimit, ...ownAccount } }, async (request, reply): Promise<PasskeyRequestOptions | void> => {
    if (await passkeyCount(request.user!.id) === 0) return reply.code(409).send({ error: 'This account has no passkey' });
    return await assertionOptions(relyingParty(request), 'reauth', request.user!.id);
  });

  // ------------------------------------------------------------ OIDC identities

  app.get('/api/auth/oidc/identities', { config: ownAccount }, async (request): Promise<OidcIdentityInfo[]> =>
    await listIdentities(request.user!.id),
  );

  /** Link an account at the provider: returns the URL to sign in there (needs the password, see confirmIdentity). */
  app.post<{ Body: { password?: string } }>(
    '/api/auth/oidc/link',
    { config: { ...credentialLimit, ...ownAccount }, schema: { body: passwordBody } },
    async (request, reply) => {
      if (!config.oidc) return reply.code(404).send({ error: 'OIDC sign-in is not set up on this server' });
      const problem = await confirmIdentity(request, request.body?.password);
      if (problem) {
        await audit(request, { action: 'auth.oidc_link', outcome: 'failure', detail: { reason: 'password' } });
        return reply.code(400).send({ error: problem });
      }
      return beginOidc(reply, 'link', request.user!.id);
    },
  );

  app.delete<{ Params: IdParams }>(
    '/api/auth/oidc/identities/:id',
    { config: ownAccount, schema: { params: idParams } },
    async (request, reply) => {
      const userId = request.user!.id;
      const user = (await getUser(userId))!;
      const others = (await listIdentities(userId)).filter((i) => i.id !== Number(request.params.id));
      if (user.password_hash === NO_PASSWORD && await passkeyCount(userId) === 0 && others.length === 0) {
        return reply.code(409).send({ error: 'This is your only way to sign in: add a passkey, or ask an administrator for a password reset link first' });
      }
      const removed = await unlinkIdentity(userId, Number(request.params.id));
      if (!removed) return reply.code(404).send({ error: 'Linked account not found' });
      await audit(request, { action: 'auth.oidc_unlink', detail: { issuer: removed.issuer, email: removed.email } });
      return { ok: true };
    },
  );

  // ------------------------------------------------------------ policy (admins)

  app.get('/api/auth/policy', { config: { access: 'admin' } }, async (): Promise<LoginPolicyInfo> => {
    const s = config.oidc;
    return {
      ...(await loginPolicy()),
      oidc: s
        ? {
            issuer: s.issuer,
            label: s.label,
            autoCreate: s.autoCreate,
            defaultRole: s.defaultRole,
            groups: !!s.groupsClaim,
            twoFactor: s.twoFactor,
            redirectUri: s.redirectUri,
          }
        : null,
    };
  });

  app.put<{ Body: { requireTwoFactor: TwoFactorPolicy } }>(
    '/api/auth/policy',
    {
      config: userAdmin,
      schema: {
        body: {
          type: 'object',
          required: ['requireTwoFactor'],
          additionalProperties: false,
          properties: {
            requireTwoFactor: {
              type: 'string',
              enum: TWO_FACTOR_POLICIES,
              errorMessage: `requireTwoFactor must be one of: ${TWO_FACTOR_POLICIES.join(', ')}`,
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { requireTwoFactor } = request.body;
      const before = (await loginPolicy()).requireTwoFactor;
      const me = request.user!;
      // The admin making the change would be locked into setting it up at once.
      if (policyCovers(requireTwoFactor, me.role) && !await hasSecondFactor(me.id)) {
        return reply.code(409).send({ error: 'Set up two-factor authentication on your own account first (Settings → Two-factor authentication)' });
      }
      await setSetting('require_2fa', requireTwoFactor);
      if (before !== requireTwoFactor) {
        const affected = (
          await db.all<{ role: Role }>(
            `SELECT role FROM users u WHERE u.totp_secret IS NULL AND NOT EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = u.id)`,
          )
        ).filter((u) => policyCovers(requireTwoFactor, u.role)).length;
        await audit(request, { action: 'settings.2fa_policy', detail: { from: before, to: requireTwoFactor, usersWithout2fa: affected } });
      }
      return await loginPolicy();
    },
  );
}
