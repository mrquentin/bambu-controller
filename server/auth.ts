import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.ts';
import {
  hasRole,
  type AccountLinkInfo,
  type AccountLinkKind,
  type Role,
  type SessionInfo,
  type SessionUser,
  type UserInfo,
} from '../shared/api.ts';
import { ACCOUNT } from '../shared/forms.ts';
import type { RequestApiToken } from './api-tokens.ts';
import { audit } from './audit.ts';
import type { Queryable } from './database/types.ts';
import { db, type UserRow } from './db.ts';
import { twoFactorPolicy, twoFactorRequiredFor } from './two-factor.ts';

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const SESSION_COOKIE = 'bc_session';
/** Public session ids: the first hex characters of the token hash. */
export const SESSION_ID_LENGTH = 16;

// ---------------------------------------------------------------- passwords

function scrypt(password: string, salt: Buffer, keylen: number, opts: crypto.ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, n, r, p, saltB64, hashB64] = stored.split('$');
  if (algo !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return crypto.timingSafeEqual(actual, expected);
}

/** Used to keep login timing similar whether or not the user exists. */
let dummyHash: Promise<string> | undefined;
export function dummyPasswordHash() {
  dummyHash ??= hashPassword(crypto.randomBytes(16).toString('hex'));
  return dummyHash;
}

const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', 'passw0rd', '12345678', '123456789', '1234567890', 'qwerty123',
  'qwertyuiop', 'iloveyou', 'admin123', 'administrator', 'letmein123', 'welcome1', 'welcome123', 'changeme',
  'bambulab', 'bambulab1', 'printer123', '11111111', '00000000', 'abc12345', 'football', 'baseball',
]);

/**
 * At least 10 characters with 3 of 4 character classes (lower, upper, digit,
 * symbol) — or a passphrase of 16+ characters. Common passwords and passwords
 * containing the username are rejected. Returns an error message or null.
 */
export function passwordProblem(password: string, username: string): string | null {
  const { minLength, maxLength } = ACCOUNT.password;
  if (password.length > maxLength) return `Password is too long (max ${maxLength} characters)`;
  if (password.length < minLength) return `Password must be at least ${minLength} characters`;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (password.length < 16 && classes < 3) {
    return 'Use at least 3 of: lowercase, uppercase, digits, symbols — or a passphrase of 16+ characters';
  }
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return 'That password is too common';
  if (username && lower.includes(username.toLowerCase())) return 'Password must not contain the username';
  return null;
}

// ---------------------------------------------------------------- sessions

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** How a session was signed in (sessions.method). */
export type SignInMethod = 'password' | '2fa' | 'passkey' | 'oidc' | 'setup' | 'link';

export async function createSession(userId: number, request: FastifyRequest, method: SignInMethod = 'password', q: Queryable = db): Promise<string> {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  await q.run(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, ip, user_agent, method) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    sha256(token),
    userId,
    now + config.sessionTtlMs,
    now,
    now,
    request.ip,
    String(request.headers['user-agent'] ?? '').slice(0, 200) || null,
    method,
  );
  return token;
}

/** When the request's session was signed in (epoch ms), or null without one. */
export async function sessionSignedInAt(request: FastifyRequest): Promise<number | null> {
  const token = request.cookies[SESSION_COOKIE];
  if (!token || token.length > 100 || request.apiToken || request.proxyAuth) return null;
  const row = await db.get<{ created_at: number }>('SELECT created_at FROM sessions WHERE token_hash = ?', sha256(token));
  return row?.created_at ?? null;
}

export async function deleteSession(token: string) {
  await db.run('DELETE FROM sessions WHERE token_hash = ?', sha256(token));
}

export async function deleteUserSessions(userId: number, exceptToken?: string, q: Queryable = db) {
  if (exceptToken) {
    await q.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', userId, sha256(exceptToken));
  } else {
    await q.run('DELETE FROM sessions WHERE user_id = ?', userId);
  }
}

/**
 * Sessions expire after SESSION_TTL_DAYS (absolute) or SESSION_IDLE_HOURS
 * without activity, whichever comes first.
 */
export async function userFromToken(token: string | undefined): Promise<SessionUser | null> {
  if (!token || token.length > 100) return null;
  const hash = sha256(token);
  const row = await db.get<{
    id: number;
    username: string;
    role: Role;
    email: string | null;
    expires_at: number;
    last_seen_at: number;
    method: SignInMethod;
    has_second_factor: number;
  }>(
    `SELECT u.id, u.username, u.role, u.email, s.expires_at, s.last_seen_at, s.method,
            (u.totp_secret IS NOT NULL OR EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = u.id)) AS has_second_factor
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND u.access_revoked_at IS NULL`,
    hash,
  );
  if (!row) return null;
  const now = Date.now();
  if (row.expires_at < now || (row.last_seen_at && now - row.last_seen_at > config.sessionIdleMs)) {
    await db.run('DELETE FROM sessions WHERE token_hash = ?', hash);
    return null;
  }
  if (now - row.last_seen_at > 60_000) {
    await db.run('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', now, hash);
  }
  // The role is read on every request: a change applies to open sessions at once.
  const user: SessionUser = { id: row.id, username: row.username, role: row.role, email: row.email };
  // So is the two-factor policy: a session without a second factor can only set one up.
  const trustedProvider = row.method === 'oidc' && config.oidc?.twoFactor === 'provider';
  if (!row.has_second_factor && !trustedProvider && (await twoFactorRequiredFor(row.role))) user.twoFactorSetupRequired = true;
  return user;
}

export async function listSessions(userId: number, currentToken: string | undefined): Promise<SessionInfo[]> {
  const current = currentToken ? sha256(currentToken) : '';
  const rows = await db.all<{ token_hash: string; created_at: number; last_seen_at: number; ip: string | null; user_agent: string | null }>(
    'SELECT token_hash, created_at, last_seen_at, ip, user_agent FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC',
    userId,
  );
  return rows.map((s) => ({
    id: s.token_hash.slice(0, SESSION_ID_LENGTH),
    createdAt: s.created_at,
    lastSeenAt: s.last_seen_at,
    ip: s.ip,
    userAgent: s.user_agent,
    current: s.token_hash === current,
  }));
}

export async function revokeSession(userId: number, id: string): Promise<boolean> {
  return (await db.run(`DELETE FROM sessions WHERE user_id = ? AND substr(token_hash, 1, ${SESSION_ID_LENGTH}) = ?`, userId, id)) > 0;
}

export async function pruneSessions() {
  await db.run('DELETE FROM sessions WHERE expires_at < ? OR (last_seen_at > 0 AND last_seen_at < ?)', Date.now(), Date.now() - config.sessionIdleMs);
}

// ---------------------------------------------------------------- accounts

export async function userCount(): Promise<number> {
  return (await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM users'))!.c;
}

/** Usernames (and emails) are case-insensitive. */
export async function findUser(username: string, q: Queryable = db): Promise<UserRow | undefined> {
  return q.get<UserRow>('SELECT * FROM users WHERE lower(username) = lower(?)', username);
}

/**
 * The account to sign in to: `login` is a username or an email address. A
 * username wins, and `loginTaken` keeps one account's email from being
 * another's username, so the answer is never ambiguous.
 */
export async function findUserByLogin(login: string): Promise<UserRow | undefined> {
  return (await findUser(login)) ?? (await db.get<UserRow>('SELECT * FROM users WHERE lower(email) = lower(?)', login));
}

/** Whether `value` is already some other account's username or email (case-insensitive); never for null. */
export async function loginTaken(value: string | null, exceptUserId: number | null = null, q: Queryable = db): Promise<boolean> {
  return !!(await q.get(
    'SELECT 1 FROM users WHERE (lower(username) = lower(?) OR lower(email) = lower(?)) AND id IS DISTINCT FROM ?',
    value,
    value,
    exceptUserId,
  ));
}

export async function getUser(id: number, q: Queryable = db): Promise<UserRow | undefined> {
  return q.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
}

export async function listUsers(): Promise<UserInfo[]> {
  const rows = await db.all<Omit<UserInfo, 'twoFactor' | 'sso' | 'twoFactorMissing' | 'accessRevoked'> & { twoFactor: number; sso: number; accessRevoked: number }>(
    `SELECT u.id, u.username, u.role, u.email, u.created_at AS "createdAt",
            (SELECT MAX(s.last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS "lastSeenAt",
            u.totp_secret IS NOT NULL AS "twoFactor",
            u.access_revoked_at IS NOT NULL AS "accessRevoked",
            (SELECT COUNT(*) FROM passkeys p WHERE p.user_id = u.id) AS passkeys,
            EXISTS (SELECT 1 FROM oidc_identities o WHERE o.user_id = u.id) AS sso
     FROM users u ORDER BY lower(u.username)`,
  );
  const requiredFor = await twoFactorPolicy();
  return rows.map((u) => {
    const twoFactor = !!u.twoFactor;
    return {
      ...u,
      twoFactor,
      sso: !!u.sso,
      accessRevoked: !!u.accessRevoked,
      twoFactorMissing: !twoFactor && u.passkeys === 0 && requiredFor(u.role),
    };
  });
}

/** Returns the new user's id. */
export async function createUser(username: string, password: string, role: Role, email: string | null = null, q: Queryable = db): Promise<number> {
  const hash = await hashPassword(password);
  const row = await q.get<{ id: number }>(
    'INSERT INTO users (username, password_hash, role, email, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
    username,
    hash,
    role,
    email,
    Date.now(),
  );
  return row!.id;
}

export async function setEmail(userId: number, email: string | null) {
  await db.run('UPDATE users SET email = ? WHERE id = ?', email, userId);
}

/** The first-run account (an admin): returns its id, or null when an account already exists. */
export async function createFirstUser(username: string, password: string): Promise<number | null> {
  const hash = await hashPassword(password);
  // The conditional INSERT makes concurrent first-run setups safe on SQLite; on
  // PostgreSQL two could both see no user, so the check runs under a lock there.
  return db.transaction(async (tx) => {
    if (db.dialect === 'postgres') await tx.exec('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');
    const row = await tx.get<{ id: number }>(
      `INSERT INTO users (username, password_hash, role, created_at) SELECT ?, ?, 'admin', ? WHERE NOT EXISTS (SELECT 1 FROM users) RETURNING id`,
      username,
      hash,
      Date.now(),
    );
    return row?.id ?? null;
  });
}

export async function setPassword(userId: number, password: string, q: Queryable = db) {
  const hash = await hashPassword(password);
  await q.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, userId);
}

/**
 * Change a user's role, refusing to demote the last administrator. Returns
 * false when refused. Checked in the same statement on SQLite; on PostgreSQL
 * two concurrent demotions could each still count the other admin, so the
 * admins are locked first.
 */
export async function setRole(userId: number, role: Role): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (db.dialect === 'postgres' && role !== 'admin') await tx.all(`SELECT id FROM users WHERE role = 'admin' FOR UPDATE`);
    const changed = await tx.run(
      `UPDATE users SET role = ? WHERE id = ?
         AND (? = 'admin' OR role != 'admin' OR (SELECT COUNT(*) FROM users WHERE role = 'admin') > 1)`,
      role,
      userId,
      role,
    );
    return changed > 0;
  });
}

/**
 * The identity provider's groups (OIDC_GROUPS_CLAIM, AUTH_PROXY_GROUPS_HEADER)
 * refused this account: its sessions, API tokens, push subscriptions and
 * waiting sign-ins go, and userFromToken / userFromApiToken refuse it until
 * restoreGroupAccess. Password and passkey sign-in can't get around the
 * groups then. The last administrator is never locked out (false), as it is
 * never demoted.
 */
export async function revokeGroupAccess(userId: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (db.dialect === 'postgres') await tx.all(`SELECT id FROM users WHERE role = 'admin' FOR UPDATE`);
    const changed = await tx.run(
      `UPDATE users SET access_revoked_at = ? WHERE id = ? AND access_revoked_at IS NULL
         AND (role != 'admin' OR (SELECT COUNT(*) FROM users WHERE role = 'admin' AND access_revoked_at IS NULL) > 1)`,
      Date.now(),
      userId,
    );
    if (!changed) return false;
    // account_links: its pending password resets (invitations name no user).
    for (const table of ['sessions', 'api_tokens', 'push_subscriptions', 'login_challenges', 'account_links']) {
      await tx.run(`DELETE FROM ${table} WHERE user_id = ?`, userId);
    }
    return true;
  });
}

/** Shown when a revoked account (revokeGroupAccess) tries to sign in another way. */
export const ACCESS_WITHDRAWN = 'Your access was withdrawn by your sign-in provider: ask an administrator';

/** The groups let the account in again, or an admin set its role: it may sign in again. True when it was revoked. */
export async function restoreGroupAccess(userId: number): Promise<boolean> {
  return (await db.run('UPDATE users SET access_revoked_at = NULL WHERE id = ? AND access_revoked_at IS NOT NULL', userId)) > 0;
}

/** Its sessions and pending password resets go with it (foreign key cascade). */
export async function deleteUser(id: number) {
  await db.run('DELETE FROM users WHERE id = ?', id);
}

// ---------------------------------------------------------------- account links (invitations, password resets)

/** Public link ids: the first hex characters of the token hash. */
export const LINK_ID_LENGTH = 16;

interface AccountLinkRow {
  token_hash: string;
  kind: AccountLinkKind;
  role: Role | null;
  user_id: number | null;
  email: string | null;
  note: string | null;
  created_at: number;
  expires_at: number;
  username: string | null;
  created_by_name: string | null;
}

const LINK_SELECT = `
  SELECT l.*, u.username, c.username AS created_by_name
  FROM account_links l
  LEFT JOIN users u ON u.id = l.user_id
  LEFT JOIN users c ON c.id = l.created_by`;

const linkInfo = (l: AccountLinkRow): AccountLinkInfo => ({
  id: l.token_hash.slice(0, LINK_ID_LENGTH),
  kind: l.kind,
  role: l.role,
  username: l.username,
  email: l.email,
  note: l.note,
  createdBy: l.created_by_name,
  createdAt: l.created_at,
  expiresAt: l.expires_at,
});

export type NewAccountLink =
  | { kind: 'invite'; role: Role; note: string | null; email: string | null }
  | { kind: 'reset'; userId: number };

/**
 * Create a one-time link. The token is returned once and only its hash is
 * stored. A new password reset replaces the user's previous one.
 */
export async function createAccountLink(link: NewAccountLink, createdBy: number | null, ttlMs: number) {
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = sha256(token);
  const now = Date.now();
  const row = await db.transaction(async (tx) => {
    if (link.kind === 'reset') await tx.run(`DELETE FROM account_links WHERE kind = 'reset' AND user_id = ?`, link.userId);
    await tx.run(
      'INSERT INTO account_links (token_hash, kind, role, user_id, email, note, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      hash,
      link.kind,
      link.kind === 'invite' ? link.role : null,
      link.kind === 'reset' ? link.userId : null,
      link.kind === 'invite' ? link.email : null,
      link.kind === 'invite' ? link.note : null,
      createdBy,
      now,
      now + ttlMs,
    );
    return (await tx.get<AccountLinkRow>(`${LINK_SELECT} WHERE l.token_hash = ?`, hash))!;
  });
  return { token, link: linkInfo(row), emailedTo: null as string | null };
}

/** Links that can still be used, newest first. */
export async function listAccountLinks(): Promise<AccountLinkInfo[]> {
  return (await db.all<AccountLinkRow>(`${LINK_SELECT} WHERE l.expires_at > ? ORDER BY l.created_at DESC`, Date.now())).map(linkInfo);
}

/** A valid (unexpired) link by its secret token. */
export async function findAccountLink(token: string): Promise<(AccountLinkInfo & { userId: number | null; tokenHash: string }) | null> {
  if (!token || token.length > 100) return null;
  const row = await db.get<AccountLinkRow>(`${LINK_SELECT} WHERE l.token_hash = ? AND l.expires_at > ?`, sha256(token), Date.now());
  return row ? { ...linkInfo(row), userId: row.user_id, tokenHash: row.token_hash } : null;
}

/**
 * Use up a link: true for exactly one caller, even with concurrent requests.
 * Call inside the transaction that applies the link's effect (pass its `tx`).
 */
export async function consumeAccountLink(tokenHash: string, q: Queryable): Promise<boolean> {
  return (await q.run('DELETE FROM account_links WHERE token_hash = ? AND expires_at > ?', tokenHash, Date.now())) > 0;
}

export async function revokeAccountLink(id: string): Promise<AccountLinkInfo | null> {
  const row = await db.get<AccountLinkRow>(`${LINK_SELECT} WHERE substr(l.token_hash, 1, ${LINK_ID_LENGTH}) = ?`, id);
  if (!row) return null;
  await db.run('DELETE FROM account_links WHERE token_hash = ?', row.token_hash);
  return linkInfo(row);
}

/** A reset the user requested themselves ("Forgot password?") within the last `ms`. */
export async function recentSelfServiceReset(userId: number, ms: number): Promise<boolean> {
  return !!(await db.get(
    `SELECT 1 FROM account_links WHERE kind = 'reset' AND user_id = ? AND created_by IS NULL AND created_at > ?`,
    userId,
    Date.now() - ms,
  ));
}

export async function pruneAccountLinks() {
  await db.run('DELETE FROM account_links WHERE expires_at < ?', Date.now());
}

export function setSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: config.cookieSecure,
    maxAge: Math.floor(config.sessionTtlMs / 1000),
  });
}

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
    /** Set when the request authenticated with an API token (bearer) rather than a session cookie. */
    apiToken: RequestApiToken | null;
  }
  interface FastifyContextConfig {
    /**
     * Least role allowed to call a signed-in route. Defaults to viewer for
     * reads (GET / HEAD) and operator for everything else, so a new
     * state-changing route is never open to viewers by accident.
     */
    access?: Role;
    /**
     * Needs a signed-in browser session: refused to API tokens. For account
     * security (password, email, sessions, tokens) and user administration,
     * so a leaked token can't take over or entrench itself in an account.
     */
    sessionOnly?: boolean;
    /**
     * Allowed while the two-factor policy makes the user set up a second
     * factor first (SessionUser.twoFactorSetupRequired): setting one up.
     */
    twoFactorSetup?: boolean;
  }
}

// ---------------------------------------------------------------- brute force

/**
 * Two independent throttles (in memory):
 *  - per IP: 5 failures -> 30 s lockout, doubling up to 15 min
 *  - per account name: 5 failures -> 15 min lockout (tracked for unknown names
 *    too, so lockouts don't reveal which accounts exist)
 *
 * Password and code checks are slow (scrypt) and asynchronous, so failures are
 * only known after a while: attempts still running count against the limits
 * too (beginLoginAttempt), or a burst of parallel guesses would all be checked
 * before the first failure is recorded.
 */
interface FailureEntry {
  count: number;
  blockedUntil: number;
  last: number;
  /** Attempts started (beginLoginAttempt) and not finished yet. */
  inFlight: number;
}
const ipFailures = new Map<string, FailureEntry>();
const accountFailures = new Map<string, FailureEntry>();
const ACCOUNT_LOCK_MS = 15 * 60_000;
const MAX_FAILURES = 5;
/** Retry delay given when the running attempts already use up what the limits allow. */
const BUSY_RETRY_MS = 5_000;

const newEntry = (now: number): FailureEntry => ({ count: 0, blockedUntil: 0, last: now, inFlight: 0 });

/** The account's entry, its count reset once the lock window has passed. */
function accountEntry(name: string, now: number): FailureEntry {
  const entry = accountFailures.get(name) ?? newEntry(now);
  if (now - entry.last > ACCOUNT_LOCK_MS && entry.inFlight === 0) entry.count = 0;
  accountFailures.set(name, entry);
  return entry;
}

/** `username` null: an attempt that names no account (passwordless passkey), throttled per IP only. */
export function loginBlockedFor(ip: string, username: string | null): number {
  const now = Date.now();
  const a = ipFailures.get(ip)?.blockedUntil ?? 0;
  const b = username === null ? 0 : (accountFailures.get(username.toLowerCase())?.blockedUntil ?? 0);
  return Math.max(0, a - now, b - now);
}

/**
 * Start a password or code check: returns 0 and reserves the attempt, or the
 * milliseconds to wait. An attempt in progress counts as a failure until it
 * ends, so no more checks run at once than failures are left before a
 * lockout (one at a time for an IP past its first lockout). Every 0 must be
 * followed by endLoginAttempt (try/finally), after recordLoginFailure or
 * clearLoginFailures.
 */
export function beginLoginAttempt(ip: string, username: string | null): number {
  const blocked = loginBlockedFor(ip, username);
  if (blocked > 0) return blocked;
  const now = Date.now();
  const ipEntry = ipFailures.get(ip) ?? newEntry(now);
  if (ipEntry.inFlight >= Math.max(1, MAX_FAILURES - ipEntry.count)) return BUSY_RETRY_MS;
  const acct = username === null ? null : accountEntry(username.toLowerCase(), now);
  if (acct && acct.inFlight >= MAX_FAILURES - acct.count) return BUSY_RETRY_MS;
  ipEntry.inFlight += 1;
  ipEntry.last = now;
  ipFailures.set(ip, ipEntry);
  if (acct) {
    acct.inFlight += 1;
    acct.last = now;
  }
  return 0;
}

/** The attempt that beginLoginAttempt reserved is over. */
export function endLoginAttempt(ip: string, username: string | null) {
  const release = (entry: FailureEntry | undefined) => {
    if (entry) entry.inFlight = Math.max(0, entry.inFlight - 1);
  };
  release(ipFailures.get(ip));
  if (username !== null) release(accountFailures.get(username.toLowerCase()));
}

/** Returns true when this failure triggered a new lockout. */
export function recordLoginFailure(ip: string, username: string | null): boolean {
  const now = Date.now();
  const ipEntry = ipFailures.get(ip) ?? newEntry(now);
  ipEntry.count += 1;
  ipEntry.last = now;
  let locked = false;
  if (ipEntry.count >= MAX_FAILURES) {
    ipEntry.blockedUntil = now + Math.min(15 * 60_000, 30_000 * 2 ** (ipEntry.count - MAX_FAILURES));
    locked = true;
  }
  ipFailures.set(ip, ipEntry);
  if (username === null) return locked;

  const acct = accountEntry(username.toLowerCase(), now);
  acct.count += 1;
  acct.last = now;
  if (acct.count >= MAX_FAILURES) {
    acct.blockedUntil = now + ACCOUNT_LOCK_MS;
    acct.count = 0;
    locked = true;
  }
  return locked;
}

/** After a successful sign-in: the counts go, attempts still running stay counted. */
export function clearLoginFailures(ip: string, username: string | null) {
  const clear = (map: Map<string, FailureEntry>, key: string) => {
    const entry = map.get(key);
    if (!entry) return;
    if (entry.inFlight > 0) Object.assign(entry, { count: 0, blockedUntil: 0 });
    else map.delete(key);
  };
  clear(ipFailures, ip);
  if (username !== null) clear(accountFailures, username.toLowerCase());
}

/** Drop stale throttle entries so the maps can't grow without bound. */
export function pruneLoginFailures() {
  const cutoff = Date.now() - ACCOUNT_LOCK_MS;
  for (const map of [ipFailures, accountFailures]) {
    for (const [key, e] of map) if (e.last < cutoff && e.blockedUntil < Date.now() && e.inFlight === 0) map.delete(key);
  }
}

const READ_METHODS = new Set(['GET', 'HEAD']);

export function requiredRole(method: string, access: Role | undefined): Role {
  return access ?? (READ_METHODS.has(method) ? 'viewer' : 'operator');
}

/** Signed in, with a role that allows the route (see `access`). */
export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  if (!request.user) {
    return reply.code(401).send({ error: 'Not authenticated' });
  }
  if (request.apiToken && request.routeOptions.config.sessionOnly) {
    await audit(request, {
      action: 'auth.forbidden',
      outcome: 'blocked',
      detail: { route: `${request.method} ${request.routeOptions.url}`, reason: 'session only' },
    });
    return reply.code(403).send({ error: "API tokens can't do this: sign in to the web interface" });
  }
  if (request.user.twoFactorSetupRequired && !request.routeOptions.config.twoFactorSetup) {
    return reply.code(403).send({ error: 'Set up two-factor authentication first: it is required for your account', twoFactorSetupRequired: true });
  }
  const needed = requiredRole(request.method, request.routeOptions.config.access);
  if (!hasRole(request.user, needed)) {
    await audit(request, {
      action: 'auth.forbidden',
      outcome: 'blocked',
      detail: { route: `${request.method} ${request.routeOptions.url}`, role: request.user.role },
    });
    return reply.code(403).send({ error: "Your account isn't allowed to do this" });
  }
}
