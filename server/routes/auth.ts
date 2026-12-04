import type { FastifyInstance } from 'fastify';
import {
  ROLES,
  type AccountLinkInfo,
  type AccountLinkPreview,
  type AuthState,
  type CreatedAccountLink,
  type Role,
} from '../../shared/api.ts';
import { ACCOUNT, ACCOUNT_LINK } from '../../shared/forms.ts';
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
  findUser,
  getUser,
  hashPassword,
  listAccountLinks,
  listSessions,
  listUsers,
  loginBlockedFor,
  passwordProblem,
  recordLoginFailure,
  revokeAccountLink,
  revokeSession,
  setPassword,
  setRole,
  setSessionCookie,
  userCount,
  verifyPassword,
} from '../auth.ts';
import { db } from '../db.ts';
import { HttpError } from '../http-error.ts';
import { idParams, type IdParams } from '../validation.ts';

interface Credentials {
  username: string;
  password: string;
}

const ROLE_RULE = `Role must be one of: ${ROLES.join(', ')}`;
const roleSchema = { type: 'string', enum: ROLES, errorMessage: ROLE_RULE };
const LINK_INVALID = 'This link is invalid, expired or already used';

const { username: USERNAME, password: PASSWORD } = ACCOUNT;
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

/** Login: any malformed input gets the same message as a wrong password (no hint about the account). */
const loginBody = {
  type: 'object',
  required: ['username', 'password'],
  additionalProperties: false,
  properties: {
    username: { type: 'string', maxLength: USERNAME.maxLength, errorMessage: 'Invalid username or password' },
    password: { type: 'string', maxLength: PASSWORD.maxLength, errorMessage: 'Invalid username or password' },
  },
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

/** Admin-created accounts: same as above plus the role. */
const newUserBody = {
  ...newCredentialsBody,
  properties: { ...newCredentialsBody.properties, role: roleSchema },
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

/** Run `fn` in a write transaction (synchronous: node:sqlite). */
function transaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

/** Signing in and out: open to anonymous callers. */
export async function authRoutes(app: FastifyInstance) {
  app.get('/api/auth/state', async (request): Promise<AuthState> => ({
    setupRequired: userCount() === 0,
    user: request.user,
  }));

  app.post<{ Body: Credentials }>('/api/auth/setup', { config: credentialLimit, schema: { body: newCredentialsBody } }, async (request, reply) => {
    if (userCount() > 0) return reply.code(409).send({ error: 'Setup already completed' });
    const creds = validCredentials(request.body);
    const userId = await createFirstUser(creds.username, creds.password);
    if (userId === null) return reply.code(409).send({ error: 'Setup already completed' });
    setSessionCookie(reply, createSession(userId, request));
    audit(request, { action: 'auth.setup', username: creds.username });
    return { ok: true };
  });

  app.post<{ Body: Credentials }>('/api/auth/login', { config: credentialLimit, schema: { body: loginBody } }, async (request, reply) => {
    const username = request.body.username.trim();
    const password = request.body.password;
    const blocked = loginBlockedFor(request.ip, username);
    if (blocked > 0) {
      audit(request, { action: 'auth.login', outcome: 'blocked', username });
      return reply
        .code(429)
        .send({ error: `Too many failed attempts. Try again in ${Math.ceil(blocked / 60_000)} min.` });
    }
    const user = findUser(username);
    const ok = await verifyPassword(password, user?.password_hash ?? (await dummyPasswordHash()));
    if (!user || !ok) {
      const locked = recordLoginFailure(request.ip, username);
      audit(request, { action: 'auth.login', outcome: 'failure', username, detail: locked ? { lockout: true } : undefined });
      return reply.code(401).send({ error: 'Invalid username or password' });
    }
    clearLoginFailures(request.ip, username);
    setSessionCookie(reply, createSession(user.id, request));
    audit(request, { action: 'auth.login', username: user.username });
    return { ok: true };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) deleteSession(token);
    if (request.user) audit(request, { action: 'auth.logout' });
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  // Invitation and password reset links, used by people who aren't signed in.
  app.post<{ Body: { token: string } }>(
    '/api/auth/link',
    { config: credentialLimit, schema: { body: linkTokenBody } },
    async (request, reply): Promise<AccountLinkPreview | void> => {
      const link = findAccountLink(request.body.token);
      if (!link) return reply.code(404).send({ error: LINK_INVALID });
      return { kind: link.kind, role: link.role, username: link.username, expiresAt: link.expiresAt };
    },
  );

  app.post<{ Body: { token: string; username?: string; password: string } }>(
    '/api/auth/link/accept',
    { config: credentialLimit, schema: { body: linkAcceptBody } },
    async (request, reply) => {
      const link = findAccountLink(request.body.token);
      if (!link) {
        audit(request, { action: 'auth.link_accept', outcome: 'failure', username: null });
        return reply.code(404).send({ error: LINK_INVALID });
      }

      if (link.kind === 'invite') {
        const creds = validCredentials({ username: request.body.username ?? '', password: request.body.password });
        if (findUser(creds.username)) return reply.code(409).send({ error: 'That username already exists' });
        const hash = await hashPassword(creds.password);
        // Using up the link and creating the account succeed or fail together.
        const userId = transaction(() => {
          if (!consumeAccountLink(link.tokenHash)) return null;
          if (findUser(creds.username)) throw new HttpError(409, 'That username already exists');
          const result = db
            .prepare('INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)')
            .run(creds.username, hash, link.role!, Date.now());
          return Number(result.lastInsertRowid);
        });
        if (userId === null) return reply.code(404).send({ error: LINK_INVALID });
        setSessionCookie(reply, createSession(userId, request));
        audit(request, {
          action: 'user.invite_accept',
          username: creds.username,
          detail: { role: link.role, invitedBy: link.createdBy, link: link.id },
        });
        return { ok: true };
      }

      const user = getUser(link.userId!)!;
      const problem = passwordProblem(request.body.password, user.username);
      if (problem) return reply.code(400).send({ error: problem });
      const hash = await hashPassword(request.body.password);
      const applied = transaction(() => {
        if (!consumeAccountLink(link.tokenHash)) return false;
        db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
        return true;
      });
      if (!applied) return reply.code(404).send({ error: LINK_INVALID });
      clearLoginFailures(request.ip, user.username);
      setSessionCookie(reply, createSession(user.id, request));
      audit(request, { action: 'auth.password_reset', username: user.username, detail: { resetBy: link.createdBy } });
      return { ok: true };
    },
  );
}

/** Routes every signed-in user may call, whatever their role. */
const self = { access: 'viewer' as const };
const admin = { access: 'admin' as const };

/** The signed-in user's password and sessions, user management and the audit log. */
export async function accountRoutes(app: FastifyInstance) {
  app.post<{ Body: { current: string; next: string } }>(
    '/api/auth/password',
    { config: { ...credentialLimit, ...self }, schema: { body: passwordChangeBody } },
    async (request, reply) => {
      const user = getUser(request.user!.id)!;
      const { current, next } = request.body;
      if (!(await verifyPassword(current, user.password_hash))) {
        audit(request, { action: 'auth.password_change', outcome: 'failure' });
        return reply.code(400).send({ error: 'Current password is incorrect' });
      }
      const problem = passwordProblem(next, user.username);
      if (problem) return reply.code(400).send({ error: problem });
      await setPassword(user.id, next);
      const token = request.cookies[SESSION_COOKIE];
      deleteUserSessions(user.id);
      if (token) setSessionCookie(reply, createSession(user.id, request));
      audit(request, { action: 'auth.password_change' });
      return { ok: true };
    },
  );

  app.get('/api/auth/sessions', async (request) =>
    listSessions(request.user!.id, request.cookies[SESSION_COOKIE]),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/auth/sessions/:id',
    { config: self, schema: { params: sessionParams } },
    async (request, reply) => {
      if (!revokeSession(request.user!.id, request.params.id)) return reply.code(404).send({ error: 'Session not found' });
      audit(request, { action: 'auth.session_revoke' });
      return { ok: true };
    },
  );

  app.post('/api/auth/sessions/revoke-others', { config: self }, async (request) => {
    deleteUserSessions(request.user!.id, request.cookies[SESSION_COOKIE]);
    audit(request, { action: 'auth.session_revoke_others' });
    return { ok: true };
  });

  // ------------------------------------------------------------ administration

  app.get('/api/users', { config: admin }, async () => listUsers());

  app.post<{ Body: Credentials & { role?: Role } }>(
    '/api/users',
    { config: { ...credentialLimit, ...admin }, schema: { body: newUserBody } },
    async (request, reply) => {
      const creds = validCredentials(request.body);
      const role = request.body.role ?? 'viewer';
      if (findUser(creds.username)) return reply.code(409).send({ error: 'That username already exists' });
      await createUser(creds.username, creds.password, role);
      audit(request, { action: 'user.create', detail: { target: creds.username, role } });
      return { ok: true };
    },
  );

  app.put<{ Params: IdParams; Body: { role: Role } }>(
    '/api/users/:id/role',
    { config: admin, schema: { params: idParams, body: roleBody } },
    async (request, reply) => {
      const id = Number(request.params.id);
      if (id === request.user!.id) return reply.code(400).send({ error: "You can't change your own role" });
      const target = getUser(id);
      if (!target) return reply.code(404).send({ error: 'User not found' });
      const { role } = request.body;
      if (role === target.role) return { ok: true };
      if (!setRole(id, role)) return reply.code(409).send({ error: 'At least one administrator is required' });
      audit(request, { action: 'user.role_change', detail: { target: target.username, from: target.role, to: role } });
      return { ok: true };
    },
  );

  app.delete<{ Params: IdParams }>('/api/users/:id', { config: admin, schema: { params: idParams } }, async (request, reply) => {
    const id = Number(request.params.id);
    if (id === request.user!.id) return reply.code(400).send({ error: "You can't delete your own account" });
    const target = getUser(id);
    if (!target) return reply.code(404).send({ error: 'User not found' });
    deleteUser(id);
    audit(request, { action: 'user.delete', detail: { target: target.username } });
    return { ok: true };
  });

  app.post<{ Params: IdParams }>(
    '/api/users/:id/reset-link',
    { config: admin, schema: { params: idParams } },
    async (request, reply): Promise<CreatedAccountLink | void> => {
      const id = Number(request.params.id);
      if (id === request.user!.id) return reply.code(400).send({ error: 'Change your own password in Settings instead' });
      const target = getUser(id);
      if (!target) return reply.code(404).send({ error: 'User not found' });
      const created = createAccountLink({ kind: 'reset', userId: id }, request.user!.id, ACCOUNT_LINK.resetHours * 3_600_000);
      audit(request, { action: 'user.reset_link', detail: { target: target.username, link: created.link.id } });
      return created;
    },
  );

  app.get('/api/account-links', { config: admin }, async (): Promise<AccountLinkInfo[]> => listAccountLinks());

  app.post<{ Body: { role: Role; hours?: number; note?: string } }>(
    '/api/account-links',
    { config: admin, schema: { body: inviteBody } },
    async (request): Promise<CreatedAccountLink> => {
      const { role } = request.body;
      const hours = request.body.hours ?? ACCOUNT_LINK.defaultInviteHours;
      const note = request.body.note?.trim() || null;
      const created = createAccountLink({ kind: 'invite', role, note }, request.user!.id, hours * 3_600_000);
      audit(request, { action: 'user.invite', detail: { role, hours, note, link: created.link.id } });
      return created;
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/account-links/:id',
    { config: admin, schema: { params: linkParams } },
    async (request, reply) => {
      const link = revokeAccountLink(request.params.id);
      if (!link) return reply.code(404).send({ error: 'Link not found' });
      audit(request, { action: 'user.link_revoke', detail: { kind: link.kind, link: link.id, target: link.username } });
      return { ok: true };
    },
  );

  app.get('/api/audit', { config: admin }, async () => recentAudit());
}
