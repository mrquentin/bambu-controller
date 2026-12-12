import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  ROLES,
  type AccountLinkInfo,
  type AccountLinkPreview,
  type AuthState,
  type CreatedAccountLink,
  type LoginResult,
  type PasskeyAssertion,
  type RecoveryCodes,
  type Role,
  type TwoFactorSetup,
  type TwoFactorStatus,
} from '../../shared/api.ts';
import { ACCOUNT, ACCOUNT_LINK, EMAIL_PATTERN, MAIL_LOCALES, type MailLocale } from '../../shared/forms.ts';
import { audit, recentAudit } from '../audit.ts';
import {
  LINK_ID_LENGTH,
  SESSION_COOKIE,
  SESSION_ID_LENGTH,
  clearLoginFailures,
  consumeAccountLink,
  createAccountLink,
  createSession,
  createFirstUser,
  createUser,
  deleteSession,
  deleteUser,
  deleteUserSessions,
  dummyPasswordHash,
  findAccountLink,
  findUserByLogin,
  getUser,
  hashPassword,
  listAccountLinks,
  listSessions,
  listUsers,
  ACCESS_WITHDRAWN,
  beginLoginAttempt,
  endLoginAttempt,
  loginTaken,
  passwordProblem,
  recentSelfServiceReset,
  recordLoginFailure,
  revokeAccountLink,
  revokeSession,
  setEmail,
  setPassword,
  restoreGroupAccess,
  setRole,
  setSessionCookie,
  userCount,
  verifyPassword,
} from '../auth.ts';
import { config } from '../config.ts';
import type { Queryable } from '../database/types.ts';
import { db, isUniqueViolation } from '../db.ts';
import { HttpError } from '../http-error.ts';
import { log } from '../log.ts';
import { invitationEmail, mailEnabled, mailer, passwordResetEmail, sendInBackground, testEmail, type MailMessage } from '../mail.ts';
import {
  confirmTotpSetup,
  consumeLoginChallenge,
  createLoginChallenge,
  disableTwoFactor,
  findLoginChallenge,
  hasSecondFactor,
  recordChallengeFailure,
  regenerateRecoveryCodes,
  resetTwoFactor,
  secondFactorMethods,
  startTotpSetup,
  twoFactorEnabled,
  twoFactorRequiredFor,
  twoFactorStatus,
} from '../two-factor.ts';
import { passkeyCount } from '../webauthn.ts';
import { checkSecondFactor, confirmIdentity, passkeyAssertionSchema } from './sign-in.ts';
import { idParams, type IdParams } from '../validation.ts';

interface Credentials {
  username: string;
  password: string;
}

const ROLE_RULE = `Role must be one of: ${ROLES.join(', ')}`;
const roleSchema = { type: 'string', enum: ROLES, errorMessage: ROLE_RULE };
const LINK_INVALID = 'This link is invalid, expired or already used';

const { username: USERNAME, password: PASSWORD, email: EMAIL } = ACCOUNT;
const EMAIL_RULE = 'Enter a valid email address';
const emailProperty = { type: 'string', maxLength: EMAIL.maxLength, errorMessage: EMAIL_RULE };
/** Clearing an address: null or an empty string. */
const emailOrNull = { type: ['string', 'null'], maxLength: EMAIL.maxLength, errorMessage: EMAIL_RULE };
const localeProperty = { type: 'string', enum: MAIL_LOCALES, errorMessage: `Locale must be one of: ${MAIL_LOCALES.join(', ')}` };
/** Self-service resets: at most one email per account in this window (no mail bombing). */
const SELF_RESET_COOLDOWN_MS = 5 * 60_000;
const MAIL_OFF = 'Email is not set up on this server (SMTP_HOST)';
const USERNAME_RULE = `Username must be ${USERNAME.minLength}–${USERNAME.maxLength} characters (letters, digits, . _ - @)`;
const PASSWORD_MESSAGES = { maxLength: `Password is too long (max ${PASSWORD.maxLength} characters)`, type: 'Password must be a string' };

/** New accounts (setup, user creation); `validCredentials` applies the format and password policy. */
const newCredentialsBody = {
  type: 'object',
  required: ['username', 'password'],
  additionalProperties: false,
  properties: {
    username: { type: 'string', maxLength: USERNAME.maxLength, errorMessage: USERNAME_RULE },
    password: { type: 'string', maxLength: PASSWORD.maxLength, errorMessage: PASSWORD_MESSAGES },
  },
};

/**
 * Login: `username` is a username or an email address. Any malformed input
 * gets the same message as a wrong password (no hint about the account).
 */
const loginBody = {
  type: 'object',
  required: ['username', 'password'],
  additionalProperties: false,
  properties: {
    username: { type: 'string', maxLength: EMAIL.maxLength, errorMessage: 'Invalid username or password' },
    password: { type: 'string', maxLength: PASSWORD.maxLength, errorMessage: 'Invalid username or password' },
  },
};

/** A code from the authenticator app (6 digits) or a recovery code (xxxx-xxxx-xxxx). */
const CODE_INVALID = 'Invalid code';
const codeProperty = { type: 'string', maxLength: 32, errorMessage: CODE_INVALID };
const passwordProperty = { type: 'string', maxLength: PASSWORD.maxLength, errorMessage: 'Current password is incorrect' };
const CHALLENGE_EXPIRED = 'Sign-in expired, enter your password again';

/** The second step: a code, or a passkey's answer to POST /api/auth/login/2fa/passkey-options. */
const secondFactorBody = {
  type: 'object',
  required: ['challenge'],
  additionalProperties: false,
  properties: {
    challenge: { type: 'string', maxLength: 100, errorMessage: CHALLENGE_EXPIRED },
    code: codeProperty,
    passkey: passkeyAssertionSchema,
  },
};
/** Accounts without a password (created by OIDC or the proxy) leave it out: see confirmIdentity. */
const passwordBody = { type: 'object', additionalProperties: false, properties: { password: passwordProperty } };
const codeBody = { type: 'object', required: ['code'], additionalProperties: false, properties: { code: codeProperty } };
/** Password (when the account has one), then a code or a passkey's answer to POST /api/auth/2fa/reauth-options. */
const passwordAndCodeBody = {
  type: 'object',
  additionalProperties: false,
  properties: { password: passwordProperty, code: codeProperty, passkey: passkeyAssertionSchema },
};

const passwordChangeBody = {
  type: 'object',
  required: ['current', 'next'],
  additionalProperties: false,
  properties: {
    current: { type: 'string', maxLength: PASSWORD.maxLength, errorMessage: 'Current password is incorrect' },
    next: { type: 'string', maxLength: PASSWORD.maxLength, errorMessage: PASSWORD_MESSAGES },
  },
};

/** Admin-created accounts: same as above plus the role and an optional email. */
const newUserBody = {
  ...newCredentialsBody,
  properties: { ...newCredentialsBody.properties, role: roleSchema, email: emailOrNull },
};

const adminEmailBody = {
  type: 'object',
  required: ['email'],
  additionalProperties: false,
  properties: { email: emailOrNull },
};

/** Changing one's own address needs the password: it controls password resets. */
const ownEmailBody = {
  type: 'object',
  required: ['email', 'password'],
  additionalProperties: false,
  properties: {
    email: emailOrNull,
    password: { type: 'string', maxLength: PASSWORD.maxLength, errorMessage: 'Current password is incorrect' },
  },
};

const forgotBody = {
  type: 'object',
  required: ['login'],
  additionalProperties: false,
  properties: {
    login: { type: 'string', maxLength: EMAIL.maxLength, errorMessage: 'Enter your username or email' },
    locale: localeProperty,
  },
};

const resetLinkBody = {
  type: 'object',
  additionalProperties: false,
  properties: { send: { type: 'boolean' }, locale: localeProperty },
};

/** For routes whose body is optional: a POST without one validates as {}. */
const emptyBodyIsObject = async (request: { body: unknown }) => {
  request.body ??= {};
};

const mailTestBody = {
  type: 'object',
  additionalProperties: false,
  properties: { locale: localeProperty },
};

const roleBody = {
  type: 'object',
  required: ['role'],
  additionalProperties: false,
  properties: { role: roleSchema },
};

const inviteBody = {
  type: 'object',
  required: ['role'],
  additionalProperties: false,
  properties: {
    role: roleSchema,
    hours: {
      type: 'integer',
      enum: ACCOUNT_LINK.inviteHours,
      errorMessage: `Expiry must be one of: ${ACCOUNT_LINK.inviteHours.join(', ')} hours`,
    },
    note: {
      type: 'string',
      maxLength: ACCOUNT_LINK.note.maxLength,
      errorMessage: `Note is too long (max ${ACCOUNT_LINK.note.maxLength} characters)`,
    },
    /** Send the invitation to this address (needs SMTP); the account gets it. */
    email: emailProperty,
    locale: localeProperty,
  },
};

/** The token travels in the body, never the URL, so it stays out of access logs. */
const tokenProperty = { type: 'string', maxLength: 100, errorMessage: LINK_INVALID };
const linkTokenBody = {
  type: 'object',
  required: ['token'],
  additionalProperties: false,
  properties: { token: tokenProperty },
};
const linkAcceptBody = {
  type: 'object',
  required: ['token', 'password'],
  additionalProperties: false,
  properties: {
    token: tokenProperty,
    username: { type: 'string', maxLength: USERNAME.maxLength, errorMessage: USERNAME_RULE },
    password: { type: 'string', maxLength: PASSWORD.maxLength, errorMessage: PASSWORD_MESSAGES },
    /** Invitations not sent by email: an optional address for the new account. */
    email: emailOrNull,
  },
};

const linkParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', pattern: `^[a-f0-9]{${LINK_ID_LENGTH}}$`, errorMessage: 'Link not found' } },
};

const sessionParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', pattern: `^[a-f0-9]{${SESSION_ID_LENGTH}}$`, errorMessage: 'Session not found' } },
};

/** Strict limits for endpoints that accept credentials. */
const credentialLimit = { rateLimit: { max: 10, timeWindow: '1 minute' } };

function validCredentials(body: Credentials): Credentials {
  const username = body.username.trim();
  const password = body.password;
  if (!/^[\w.@-]+$/.test(username) || username.length < USERNAME.minLength) {
    throw new HttpError(400, USERNAME_RULE);
  }
  const problem = passwordProblem(password, username);
  if (problem) throw new HttpError(400, problem);
  return { username, password };
}

/** Trimmed address, null when blank; throws on an invalid one. */
function validEmail(value: string | null | undefined): string | null {
  const email = value?.trim() ?? '';
  if (!email) return null;
  if (email.length > EMAIL.maxLength || !EMAIL_PATTERN.test(email)) throw new HttpError(400, EMAIL_RULE);
  return email;
}

/** A new username or address must not be any other account's username or address (both sign in). */
async function assertLoginFree(value: string | null, kind: 'username' | 'email', exceptUserId: number | null = null, q: Queryable = db) {
  // No value (no email given) is never taken: NULL matches nothing in SQL.
  if (await loginTaken(value, exceptUserId, q)) {
    throw new HttpError(409, kind === 'username' ? 'That username already exists' : 'Another account already uses this email');
  }
}

/** Send now and report failures to the caller (admin actions, where the admin can retry). */
async function sendOrFail(message: MailMessage, onFailure: () => Promise<unknown>) {
  try {
    await mailer.send(message);
  } catch (err) {
    await onFailure();
    log.error({ err }, 'email not sent');
    throw new HttpError(502, `The email could not be sent: ${(err as Error).message}`.slice(0, 300));
  }
}

/**
 * Run `fn` in a transaction. A unique violation (an account created at the
 * same moment, which PostgreSQL only notices on INSERT) is a 409.
 */
async function transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
  try {
    return await db.transaction(fn);
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'That username or email was just taken');
    throw err;
  }
}

/** Signing in and out: open to anonymous callers. */
export async function authRoutes(app: FastifyInstance) {
  app.get('/api/auth/state', async (request): Promise<AuthState> => ({
    setupRequired: await userCount() === 0,
    user: request.user,
    mail: mailEnabled(),
    proxy: request.proxyAuth,
    oidc: config.oidc?.label ?? null,
  }));

  app.post<{ Body: Credentials }>('/api/auth/setup', { config: credentialLimit, schema: { body: newCredentialsBody } }, async (request, reply) => {
    if (await userCount() > 0) return reply.code(409).send({ error: 'Setup already completed' });
    const creds = validCredentials(request.body);
    const userId = await createFirstUser(creds.username, creds.password);
    if (userId === null) return reply.code(409).send({ error: 'Setup already completed' });
    setSessionCookie(reply, await createSession(userId, request, 'setup'));
    await audit(request, { action: 'auth.setup', username: creds.username });
    return { ok: true };
  });

  app.post<{ Body: Credentials }>('/api/auth/login', { config: credentialLimit, schema: { body: loginBody } }, async (request, reply): Promise<LoginResult | void> => {
    const login = request.body.username.trim();
    const password = request.body.password;
    const user = await findUserByLogin(login);
    // Throttle per account, however it is named (username or email).
    const username = user?.username ?? login;
    const blocked = beginLoginAttempt(request.ip, username);
    if (blocked > 0) {
      await audit(request, { action: 'auth.login', outcome: 'blocked', username });
      return reply
        .code(429)
        .send({ error: `Too many failed attempts. Try again in ${Math.ceil(blocked / 60_000)} min.` });
    }
    try {
      const ok = await verifyPassword(password, user?.password_hash ?? (await dummyPasswordHash()));
      if (!user || !ok) {
        const locked = recordLoginFailure(request.ip, username);
        await audit(request, { action: 'auth.login', outcome: 'failure', username, detail: locked ? { lockout: true } : undefined });
        return reply.code(401).send({ error: 'Invalid username or password' });
      }
      if (user.access_revoked_at !== null) {
        // The identity provider's groups refused the account: the password can't get around them.
        clearLoginFailures(request.ip, username);
        await audit(request, { action: 'auth.login', outcome: 'blocked', username: user.username, detail: { reason: 'access withdrawn' } });
        return reply.code(403).send({ error: ACCESS_WITHDRAWN });
      }
      if (await hasSecondFactor(user.id)) {
        // The password was right; the session waits for the second factor.
        const { token, expiresAt } = await createLoginChallenge(user.id);
        await audit(request, { action: 'auth.login_password', username: user.username, detail: { next: '2fa' } });
        return { twoFactor: true, challenge: token, expiresAt, methods: await secondFactorMethods(user.id) };
      }
      clearLoginFailures(request.ip, username);
      setSessionCookie(reply, await createSession(user.id, request));
      await audit(request, { action: 'auth.login', username: user.username });
      return { ok: true };
    } finally {
      endLoginAttempt(request.ip, username);
    }
  });

  /**
   * Second sign-in step: a code from the authenticator app or a recovery
   * code. Wrong codes count towards the same lockouts as wrong passwords, and
   * a challenge allows CHALLENGE_MAX_ATTEMPTS of them.
   */
  app.post<{ Body: { challenge: string; code?: string; passkey?: PasskeyAssertion } }>(
    '/api/auth/login/2fa',
    { config: credentialLimit, schema: { body: secondFactorBody } },
    async (request, reply): Promise<LoginResult | void> => {
      const challenge = await findLoginChallenge(request.body.challenge);
      if (request.body.code === undefined && !request.body.passkey) return reply.code(400).send({ error: CODE_INVALID });
      const user = challenge ? await getUser(challenge.userId) : undefined;
      if (!challenge || !user) {
        await audit(request, { action: 'auth.login_2fa', outcome: 'failure', username: null, detail: { reason: 'expired or unknown challenge' } });
        return reply.code(401).send({ error: CHALLENGE_EXPIRED });
      }
      const blocked = beginLoginAttempt(request.ip, user.username);
      if (blocked > 0) {
        await audit(request, { action: 'auth.login_2fa', outcome: 'blocked', username: user.username });
        return reply.code(429).send({ error: `Too many failed attempts. Try again in ${Math.ceil(blocked / 60_000)} min.` });
      }
      try {
        const check = await checkSecondFactor(user.id, request.body, 'second-factor', challenge.tokenHash);
        if (!check.ok) {
          const locked = recordLoginFailure(request.ip, user.username);
          const attemptsLeft = await recordChallengeFailure(challenge.tokenHash);
          await audit(request, {
            action: 'auth.login_2fa',
            outcome: 'failure',
            username: user.username,
            detail: { attemptsLeft, ...(check.passkey ? { passkey: check.passkey } : {}), ...(locked ? { lockout: true } : {}) },
          });
          if (attemptsLeft === 0) return reply.code(401).send({ error: 'Too many wrong codes, enter your password again' });
          return reply.code(400).send({ error: check.reason === 'passkey' ? 'The passkey could not be verified' : CODE_INVALID });
        }
        const { method } = check;
        if (!await consumeLoginChallenge(challenge.tokenHash)) return reply.code(401).send({ error: CHALLENGE_EXPIRED });
        clearLoginFailures(request.ip, user.username);
        setSessionCookie(reply, await createSession(user.id, request, '2fa'));
        const detail: Record<string, unknown> = { method };
        if (method === 'recovery') detail.recoveryCodesLeft = (await twoFactorStatus(user.id)).recoveryCodesLeft;
        await audit(request, { action: 'auth.login', username: user.username, detail });
        return { ok: true };
      } finally {
        endLoginAttempt(request.ip, user.username);
      }
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) await deleteSession(token);
    if (request.user) await audit(request, { action: 'auth.logout' });
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  /**
   * "Forgot password?": emails a reset link when the account has an address.
   * Always the same answer, sent before the email goes out, so it reveals
   * neither whether the account exists nor whether it has an address.
   */
  app.post<{ Body: { login: string; locale?: MailLocale } }>(
    '/api/auth/forgot',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } }, schema: { body: forgotBody } },
    async (request, reply) => {
      if (!mailEnabled()) return reply.code(400).send({ error: MAIL_OFF });
      const login = request.body.login.trim();
      const user = await findUserByLogin(login); // an empty login matches no account
      if (!user?.email) {
        await audit(request, { action: 'auth.forgot', outcome: 'failure', username: login, detail: { reason: user ? 'no email' : 'unknown' } });
      } else if (await recentSelfServiceReset(user.id, SELF_RESET_COOLDOWN_MS)) {
        await audit(request, { action: 'auth.forgot', outcome: 'blocked', username: user.username, detail: { reason: 'cooldown' } });
      } else {
        const created = await createAccountLink({ kind: 'reset', userId: user.id }, null, ACCOUNT_LINK.resetHours * 3_600_000);
        sendInBackground(
          passwordResetEmail({
            to: user.email,
            token: created.token,
            username: user.username,
            expiresAt: created.link.expiresAt,
            locale: request.body.locale ?? 'en',
          }),
          'password reset (self-service)',
        );
        await audit(request, { action: 'auth.forgot', username: user.username, detail: { link: created.link.id } });
      }
      return { ok: true };
    },
  );

  // Invitation and password reset links, used by people who aren't signed in.
  app.post<{ Body: { token: string } }>(
    '/api/auth/link',
    { config: credentialLimit, schema: { body: linkTokenBody } },
    async (request, reply): Promise<AccountLinkPreview | void> => {
      const link = await findAccountLink(request.body.token);
      if (!link) return reply.code(404).send({ error: LINK_INVALID });
      return { kind: link.kind, role: link.role, username: link.username, email: link.email, expiresAt: link.expiresAt };
    },
  );

  app.post<{ Body: { token: string; username?: string; password: string; email?: string | null } }>(
    '/api/auth/link/accept',
    { config: credentialLimit, schema: { body: linkAcceptBody } },
    async (request, reply) => {
      const link = await findAccountLink(request.body.token);
      if (!link) {
        await audit(request, { action: 'auth.link_accept', outcome: 'failure', username: null });
        return reply.code(404).send({ error: LINK_INVALID });
      }

      if (link.kind === 'invite') {
        const creds = validCredentials({ username: request.body.username ?? '', password: request.body.password });
        // An emailed invitation fixes the address (it reached that mailbox).
        const email = link.email ?? validEmail(request.body.email);
        await assertLoginFree(creds.username, 'username');
        await assertLoginFree(email, 'email');
        const hash = await hashPassword(creds.password);
        // Using up the link and creating the account succeed or fail together.
        const userId = await transaction(async (tx) => {
          if (!(await consumeAccountLink(link.tokenHash, tx))) return null;
          await assertLoginFree(creds.username, 'username', null, tx);
          await assertLoginFree(email, 'email', null, tx);
          const created = await tx.get<{ id: number }>(
            'INSERT INTO users (username, password_hash, role, email, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
            creds.username,
            hash,
            link.role!,
            email,
            Date.now(),
          );
          return created!.id;
        });
        if (userId === null) return reply.code(404).send({ error: LINK_INVALID });
        setSessionCookie(reply, await createSession(userId, request, 'link'));
        await audit(request, {
          action: 'user.invite_accept',
          username: creds.username,
          detail: { role: link.role, invitedBy: link.createdBy, link: link.id },
        });
        return { ok: true };
      }

      const user = (await getUser(link.userId!))!;
      const problem = passwordProblem(request.body.password, user.username);
      if (problem) return reply.code(400).send({ error: problem });
      const hash = await hashPassword(request.body.password);
      const applied = await transaction(async (tx) => {
        if (!(await consumeAccountLink(link.tokenHash, tx))) return false;
        await tx.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, user.id);
        await tx.run('DELETE FROM sessions WHERE user_id = ?', user.id);
        return true;
      });
      if (!applied) return reply.code(404).send({ error: LINK_INVALID });
      clearLoginFailures(request.ip, user.username);
      // A password reset doesn't get past a second factor: it is asked at the next sign-in.
      if (await hasSecondFactor(user.id)) {
        await audit(request, { action: 'auth.password_reset', username: user.username, detail: { resetBy: link.createdBy, next: '2fa' } });
        return { ok: true, signIn: true };
      }
      setSessionCookie(reply, await createSession(user.id, request, 'link'));
      await audit(request, { action: 'auth.password_reset', username: user.username, detail: { resetBy: link.createdBy } });
      return { ok: true };
    },
  );
}

/** Routes every signed-in user may call, whatever their role. */
const self = { access: 'viewer' as const };
const admin = { access: 'admin' as const };
/** Account security and user administration: browser sessions only, never API tokens. */
const ownAccount = { ...self, sessionOnly: true };
const userAdmin = { ...admin, sessionOnly: true };

/** The signed-in user's password and sessions, user management and the audit log. */
export async function accountRoutes(app: FastifyInstance) {
  app.post<{ Body: { current: string; next: string } }>(
    '/api/auth/password',
    { config: { ...credentialLimit, ...ownAccount }, schema: { body: passwordChangeBody } },
    async (request, reply) => {
      const user = (await getUser(request.user!.id))!;
      const { current, next } = request.body;
      if (!(await verifyPassword(current, user.password_hash))) {
        await audit(request, { action: 'auth.password_change', outcome: 'failure' });
        return reply.code(400).send({ error: 'Current password is incorrect' });
      }
      const problem = passwordProblem(next, user.username);
      if (problem) return reply.code(400).send({ error: problem });
      await setPassword(user.id, next);
      const token = request.cookies[SESSION_COOKIE];
      await deleteUserSessions(user.id);
      if (token) setSessionCookie(reply, await createSession(user.id, request));
      await audit(request, { action: 'auth.password_change' });
      return { ok: true };
    },
  );

  app.put<{ Body: { email: string | null; password: string } }>(
    '/api/auth/email',
    { config: { ...credentialLimit, ...ownAccount }, schema: { body: ownEmailBody } },
    async (request, reply) => {
      const user = (await getUser(request.user!.id))!;
      if (!(await verifyPassword(request.body.password, user.password_hash))) {
        await audit(request, { action: 'auth.email_change', outcome: 'failure' });
        return reply.code(400).send({ error: 'Current password is incorrect' });
      }
      const email = validEmail(request.body.email);
      await assertLoginFree(email, 'email', user.id);
      await setEmail(user.id, email);
      await audit(request, { action: 'auth.email_change', detail: { from: user.email, to: email } });
      return { ok: true };
    },
  );

  app.get('/api/auth/sessions', { config: ownAccount }, async (request) =>
    await listSessions(request.user!.id, request.cookies[SESSION_COOKIE]),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/auth/sessions/:id',
    { config: ownAccount, schema: { params: sessionParams } },
    async (request, reply) => {
      if (!await revokeSession(request.user!.id, request.params.id)) return reply.code(404).send({ error: 'Session not found' });
      await audit(request, { action: 'auth.session_revoke' });
      return { ok: true };
    },
  );

  app.post('/api/auth/sessions/revoke-others', { config: ownAccount }, async (request) => {
    await deleteUserSessions(request.user!.id, request.cookies[SESSION_COOKIE]);
    await audit(request, { action: 'auth.session_revoke_others' });
    return { ok: true };
  });

  // ------------------------------------------------------------ two-factor authentication

  /**
   * Password (see confirmIdentity), then a code or a passkey: what turning
   * the app off or replacing recovery codes needs. Returns an error or null.
   */
  async function checkPasswordAndCode(
    request: FastifyRequest<{ Body: { password?: string; code?: string; passkey?: PasskeyAssertion } }>,
    action: string,
  ): Promise<string | null> {
    const userId = request.user!.id;
    // Malformed (neither): refused like a schema error, without counting as a failure.
    if (request.body.code === undefined && !request.body.passkey) return CODE_INVALID;
    const problem = await confirmIdentity(request, request.body.password);
    if (problem) {
      await audit(request, { action, outcome: 'failure', detail: { reason: 'password' } });
      return problem;
    }
    const check = await checkSecondFactor(userId, request.body, 'reauth');
    if (check.ok) return null;
    await audit(request, { action, outcome: 'failure', detail: { reason: check.reason, ...(check.passkey ? { passkey: check.passkey } : {}) } });
    return check.message ?? CODE_INVALID;
  }

  app.get('/api/auth/2fa', { config: { twoFactorSetup: true } }, async (request): Promise<TwoFactorStatus> => await twoFactorStatus(request.user!.id));

  /** A new key for the authenticator app; 2FA turns on once a code from it is confirmed. */
  app.post<{ Body: { password?: string } }>(
    '/api/auth/2fa/setup',
    { config: { ...credentialLimit, ...ownAccount, twoFactorSetup: true }, schema: { body: passwordBody } },
    async (request, reply): Promise<TwoFactorSetup | void> => {
      const user = (await getUser(request.user!.id))!;
      if (await twoFactorEnabled(user.id)) return reply.code(409).send({ error: 'Two-factor authentication is already on' });
      const problem = await confirmIdentity(request, request.body.password);
      if (problem) {
        await audit(request, { action: 'auth.2fa_setup', outcome: 'failure' });
        return reply.code(400).send({ error: problem });
      }
      await audit(request, { action: 'auth.2fa_setup' });
      return await startTotpSetup(user.id, user.username);
    },
  );

  app.post<{ Body: { code: string } }>(
    '/api/auth/2fa/enable',
    { config: { ...credentialLimit, ...ownAccount, twoFactorSetup: true }, schema: { body: codeBody } },
    async (request, reply): Promise<RecoveryCodes | void> => {
      const userId = request.user!.id;
      if (await twoFactorEnabled(userId)) return reply.code(409).send({ error: 'Two-factor authentication is already on' });
      const codes = await confirmTotpSetup(userId, request.body.code.trim());
      if (!codes) {
        await audit(request, { action: 'auth.2fa_enable', outcome: 'failure' });
        return reply.code(400).send({ error: 'Invalid code: check the time on your phone, or scan the QR code again' });
      }
      await audit(request, { action: 'auth.2fa_enable' });
      return { recoveryCodes: codes };
    },
  );

  app.post<{ Body: { password?: string; code?: string; passkey?: PasskeyAssertion } }>(
    '/api/auth/2fa/disable',
    { config: { ...credentialLimit, ...ownAccount }, schema: { body: passwordAndCodeBody } },
    async (request, reply) => {
      const { id, role } = request.user!;
      if (!await twoFactorEnabled(id)) return reply.code(409).send({ error: 'Two-factor authentication is off' });
      if (await twoFactorRequiredFor(role) && await passkeyCount(id) === 0) {
        return reply.code(409).send({ error: 'Two-factor authentication is required for your account: add a passkey before turning the app off' });
      }
      const problem = await checkPasswordAndCode(request, 'auth.2fa_disable');
      if (problem) return reply.code(400).send({ error: problem });
      await disableTwoFactor(request.user!.id);
      await audit(request, { action: 'auth.2fa_disable' });
      return { ok: true };
    },
  );

  app.post<{ Body: { password?: string; code?: string; passkey?: PasskeyAssertion } }>(
    '/api/auth/2fa/recovery-codes',
    { config: { ...credentialLimit, ...ownAccount }, schema: { body: passwordAndCodeBody } },
    async (request, reply): Promise<RecoveryCodes | void> => {
      if (!await hasSecondFactor(request.user!.id)) return reply.code(409).send({ error: 'Two-factor authentication is off' });
      const problem = await checkPasswordAndCode(request, 'auth.2fa_recovery_codes');
      if (problem) return reply.code(400).send({ error: problem });
      await audit(request, { action: 'auth.2fa_recovery_codes' });
      return { recoveryCodes: await regenerateRecoveryCodes(request.user!.id) };
    },
  );

  // ------------------------------------------------------------ administration

  app.get('/api/users', { config: admin }, async () => await listUsers());

  app.post<{ Body: Credentials & { role?: Role; email?: string | null } }>(
    '/api/users',
    { config: { ...credentialLimit, ...userAdmin }, schema: { body: newUserBody } },
    async (request) => {
      const creds = validCredentials(request.body);
      const role = request.body.role ?? 'viewer';
      const email = validEmail(request.body.email);
      await assertLoginFree(creds.username, 'username');
      await assertLoginFree(email, 'email');
      await createUser(creds.username, creds.password, role, email);
      await audit(request, { action: 'user.create', detail: { target: creds.username, role, email } });
      return { ok: true };
    },
  );

  app.put<{ Params: IdParams; Body: { email: string | null } }>(
    '/api/users/:id/email',
    { config: userAdmin, schema: { params: idParams, body: adminEmailBody } },
    async (request, reply) => {
      const target = await getUser(Number(request.params.id));
      if (!target) return reply.code(404).send({ error: 'User not found' });
      const email = validEmail(request.body.email);
      await assertLoginFree(email, 'email', target.id);
      await setEmail(target.id, email);
      await audit(request, { action: 'user.email_change', detail: { target: target.username, from: target.email, to: email } });
      return { ok: true };
    },
  );

  app.put<{ Params: IdParams; Body: { role: Role } }>(
    '/api/users/:id/role',
    { config: userAdmin, schema: { params: idParams, body: roleBody } },
    async (request, reply) => {
      const id = Number(request.params.id);
      if (id === request.user!.id) return reply.code(400).send({ error: "You can't change your own role" });
      const target = await getUser(id);
      if (!target) return reply.code(404).send({ error: 'User not found' });
      const { role } = request.body;
      // Setting the role also gives back an access the identity provider's groups withdrew.
      const revoked = target.access_revoked_at !== null;
      if (role === target.role && !revoked) return { ok: true };
      if (role !== target.role) {
        if (!await setRole(id, role)) return reply.code(409).send({ error: 'At least one administrator is required' });
        await audit(request, { action: 'user.role_change', detail: { target: target.username, from: target.role, to: role } });
      }
      if (revoked && await restoreGroupAccess(id)) await audit(request, { action: 'user.access_restored', detail: { target: target.username } });
      return { ok: true };
    },
  );

  app.delete<{ Params: IdParams }>('/api/users/:id', { config: userAdmin, schema: { params: idParams } }, async (request, reply) => {
    const id = Number(request.params.id);
    if (id === request.user!.id) return reply.code(400).send({ error: "You can't delete your own account" });
    const target = await getUser(id);
    if (!target) return reply.code(404).send({ error: 'User not found' });
    await deleteUser(id);
    await audit(request, { action: 'user.delete', detail: { target: target.username } });
    return { ok: true };
  });

  app.post<{ Params: IdParams; Body: { send?: boolean; locale?: MailLocale } | undefined }>(
    '/api/users/:id/reset-link',
    { config: userAdmin, preValidation: emptyBodyIsObject, schema: { params: idParams, body: resetLinkBody } },
    async (request, reply): Promise<CreatedAccountLink | void> => {
      const id = Number(request.params.id);
      if (id === request.user!.id) return reply.code(400).send({ error: 'Change your own password in Settings instead' });
      const target = await getUser(id);
      if (!target) return reply.code(404).send({ error: 'User not found' });
      const send = request.body?.send === true;
      if (send && !mailEnabled()) return reply.code(400).send({ error: MAIL_OFF });
      if (send && !target.email) return reply.code(400).send({ error: 'This account has no email address' });
      const created = await createAccountLink({ kind: 'reset', userId: id }, request.user!.id, ACCOUNT_LINK.resetHours * 3_600_000);
      if (send) {
        const message = passwordResetEmail({
          to: target.email!,
          token: created.token,
          username: target.username,
          expiresAt: created.link.expiresAt,
          locale: request.body?.locale ?? 'en',
        });
        await sendOrFail(message, () => revokeAccountLink(created.link.id));
        created.emailedTo = target.email;
      }
      await audit(request, { action: 'user.reset_link', detail: { target: target.username, link: created.link.id, emailed: send } });
      return created;
    },
  );

  /**
   * Lost phone, security key and recovery codes: the authenticator app,
   * passkeys and recovery codes all go. The user then signs in with the
   * password alone and sets two-factor authentication up again (at once, when
   * the policy requires it).
   */
  app.delete<{ Params: IdParams }>('/api/users/:id/2fa', { config: userAdmin, schema: { params: idParams } }, async (request, reply) => {
    const id = Number(request.params.id);
    if (id === request.user!.id) return reply.code(400).send({ error: 'Turn off your own two-factor authentication in Settings instead' });
    const target = await getUser(id);
    if (!target) return reply.code(404).send({ error: 'User not found' });
    if (!await hasSecondFactor(id)) return reply.code(409).send({ error: 'Two-factor authentication is off for this account' });
    const removed = { totp: await twoFactorEnabled(id), passkeys: await passkeyCount(id) };
    await resetTwoFactor(id);
    await audit(request, { action: 'user.2fa_reset', detail: { target: target.username, ...removed } });
    return { ok: true };
  });

  app.get('/api/account-links', { config: admin }, async (): Promise<AccountLinkInfo[]> => await listAccountLinks());

  app.post<{ Body: { role: Role; hours?: number; note?: string; email?: string; locale?: MailLocale } }>(
    '/api/account-links',
    { config: userAdmin, schema: { body: inviteBody } },
    async (request, reply): Promise<CreatedAccountLink | void> => {
      const { role } = request.body;
      const hours = request.body.hours ?? ACCOUNT_LINK.defaultInviteHours;
      const note = request.body.note?.trim() || null;
      const email = validEmail(request.body.email);
      if (email && !mailEnabled()) return reply.code(400).send({ error: MAIL_OFF });
      await assertLoginFree(email, 'email');
      const created = await createAccountLink({ kind: 'invite', role, note, email }, request.user!.id, hours * 3_600_000);
      if (email) {
        const message = invitationEmail({
          to: email,
          token: created.token,
          role,
          invitedBy: request.user!.username,
          expiresAt: created.link.expiresAt,
          locale: request.body.locale ?? 'en',
        });
        await sendOrFail(message, () => revokeAccountLink(created.link.id));
        created.emailedTo = email;
      }
      await audit(request, { action: 'user.invite', detail: { role, hours, note, email, link: created.link.id } });
      return created;
    },
  );

  /** Email status for the admin page, and a test message to the admin's own address. */
  app.get('/api/mail', { config: admin }, async () => ({
    enabled: mailEnabled(),
    from: config.smtp?.from ?? null,
    publicUrl: config.publicUrl,
  }));

  app.post<{ Body: { locale?: MailLocale } | undefined }>(
    '/api/mail/test',
    {
      config: { ...userAdmin, rateLimit: { max: 5, timeWindow: '1 minute' } },
      preValidation: emptyBodyIsObject,
      schema: { body: mailTestBody },
    },
    async (request, reply) => {
      if (!mailEnabled()) return reply.code(400).send({ error: MAIL_OFF });
      const to = request.user!.email;
      if (!to) return reply.code(400).send({ error: 'Add an email address to your account first (Settings → Profile)' });
      await sendOrFail(testEmail({ to, locale: request.body?.locale ?? 'en' }), async () => {});
      await audit(request, { action: 'mail.test', detail: { to } });
      return { ok: true, to };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/account-links/:id',
    { config: userAdmin, schema: { params: linkParams } },
    async (request, reply) => {
      const link = await revokeAccountLink(request.params.id);
      if (!link) return reply.code(404).send({ error: 'Link not found' });
      await audit(request, { action: 'user.link_revoke', detail: { kind: link.kind, link: link.id, target: link.username } });
      return { ok: true };
    },
  );

  app.get('/api/audit', { config: admin }, async () => await recentAudit());
}
