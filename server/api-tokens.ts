import crypto from 'node:crypto';
import { ROLES, type ApiTokenInfo, type CreatedApiToken, type Role, type SessionUser } from '../shared/api.ts';
import { BEARER_PREFIX } from '../shared/forms.ts';
import { db } from './db.ts';

/**
 * Personal API tokens: `Authorization: Bearer bc_…` for scripts and
 * integrations. 256-bit random, only the SHA-256 stored (like sessions). A
 * request gets the lesser of the token's role and its owner's current role,
 * read on every request.
 */

/**
 * Tokens are 256-bit random values, not passwords: a fast hash is enough (a
 * slow one would only cost time on every request), as for session tokens.
 */
const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Characters of the token kept to recognize it in lists (prefix + 4). */
const HINT_LENGTH = BEARER_PREFIX.length + 4;

/** The token used for a request, for auditing. */
export interface RequestApiToken {
  id: number;
  name: string;
}

interface ApiTokenRow {
  id: number;
  user_id: number;
  name: string;
  hint: string;
  role: Role;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  last_used_ip: string | null;
  username: string;
}

const SELECT = `SELECT t.*, u.username FROM api_tokens t JOIN users u ON u.id = t.user_id`;

const info = (t: ApiTokenRow): ApiTokenInfo => ({
  id: t.id,
  name: t.name,
  hint: t.hint,
  role: t.role,
  username: t.username,
  createdAt: t.created_at,
  expiresAt: t.expires_at,
  lastUsedAt: t.last_used_at,
  lastUsedIp: t.last_used_ip,
});

/** The less privileged of two roles. */
export const lesserRole = (a: Role, b: Role): Role => ROLES[Math.min(ROLES.indexOf(a), ROLES.indexOf(b))]!;

export function countApiTokens(userId: number): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM api_tokens WHERE user_id = ?').get(userId) as { c: number }).c;
}

/** The token is returned once; only its hash is stored. */
export function createApiToken(userId: number, name: string, role: Role, expiresAt: number | null): CreatedApiToken {
  const token = BEARER_PREFIX + crypto.randomBytes(32).toString('base64url');
  const result = db
    .prepare('INSERT INTO api_tokens (user_id, name, token_hash, hint, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(userId, name, sha256(token), token.slice(0, HINT_LENGTH), role, Date.now(), expiresAt);
  const row = db.prepare(`${SELECT} WHERE t.id = ?`).get(Number(result.lastInsertRowid)) as unknown as ApiTokenRow;
  return { token, info: info(row) };
}

/** One account's tokens, or every token (userId null), newest first. */
export function listApiTokens(userId: number | null): ApiTokenInfo[] {
  const rows =
    userId === null
      ? db.prepare(`${SELECT} ORDER BY t.created_at DESC, t.id DESC`).all()
      : db.prepare(`${SELECT} WHERE t.user_id = ? ORDER BY t.created_at DESC, t.id DESC`).all(userId);
  return (rows as unknown as ApiTokenRow[]).map(info);
}

export function getApiToken(id: number): { info: ApiTokenInfo; userId: number } | null {
  const row = db.prepare(`${SELECT} WHERE t.id = ?`).get(id) as ApiTokenRow | undefined;
  return row ? { info: info(row), userId: row.user_id } : null;
}

export function deleteApiToken(id: number): boolean {
  return Number(db.prepare('DELETE FROM api_tokens WHERE id = ?').run(id).changes) > 0;
}

/**
 * The user a bearer token acts as, with the lesser of the token's and the
 * owner's role; null for an unknown or expired token.
 */
export function userFromApiToken(token: string, ip: string): { user: SessionUser; token: RequestApiToken } | null {
  if (!token.startsWith(BEARER_PREFIX) || token.length > 100) return null;
  const row = db
    .prepare(
      `SELECT t.id, t.name, t.role AS token_role, t.expires_at, t.last_used_at, t.last_used_ip,
              u.id AS user_id, u.username, u.role, u.email
       FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`,
    )
    .get(sha256(token)) as
    | {
        id: number;
        name: string;
        token_role: Role;
        expires_at: number | null;
        last_used_at: number | null;
        last_used_ip: string | null;
        user_id: number;
        username: string;
        role: Role;
        email: string | null;
      }
    | undefined;
  if (!row) return null;
  const now = Date.now();
  if (row.expires_at !== null && row.expires_at <= now) return null;
  // At most one write a minute per token (scripts may poll every few seconds).
  if (row.last_used_at === null || now - row.last_used_at > 60_000 || row.last_used_ip !== ip) {
    db.prepare('UPDATE api_tokens SET last_used_at = ?, last_used_ip = ? WHERE id = ?').run(now, ip, row.id);
  }
  return {
    user: { id: row.user_id, username: row.username, role: lesserRole(row.token_role, row.role), email: row.email },
    token: { id: row.id, name: row.name },
  };
}

/** Expired tokens stay listed (as expired) for a week, then go. */
export function pruneApiTokens() {
  db.prepare('DELETE FROM api_tokens WHERE expires_at IS NOT NULL AND expires_at < ?').run(Date.now() - 7 * 86_400_000);
}

// ---------------------------------------------------------------- brute force

/**
 * Bad tokens, per IP (in memory): 10 failures within 15 min block every
 * bearer request from that IP for 15 min. Guessing a 256-bit token is hopeless
 * anyway; this keeps a misconfigured or hostile client from hammering the
 * database and fills the audit log with one entry per lockout, not per request.
 */
const tokenFailures = new Map<string, { count: number; blockedUntil: number; last: number }>();
const TOKEN_FAILURE_LIMIT = 10;
const TOKEN_LOCK_MS = 15 * 60_000;

export function apiTokenBlockedFor(ip: string): number {
  return Math.max(0, (tokenFailures.get(ip)?.blockedUntil ?? 0) - Date.now());
}

/** Returns true when this failure triggered a lockout. */
export function recordApiTokenFailure(ip: string): boolean {
  const now = Date.now();
  const entry = tokenFailures.get(ip) ?? { count: 0, blockedUntil: 0, last: now };
  if (now - entry.last > TOKEN_LOCK_MS) entry.count = 0;
  entry.count += 1;
  entry.last = now;
  let locked = false;
  if (entry.count >= TOKEN_FAILURE_LIMIT) {
    entry.blockedUntil = now + TOKEN_LOCK_MS;
    entry.count = 0;
    locked = true;
  }
  tokenFailures.set(ip, entry);
  return locked;
}

/** Drop stale entries so the map can't grow without bound. */
export function pruneApiTokenFailures() {
  const now = Date.now();
  for (const [ip, e] of tokenFailures) if (e.last < now - TOKEN_LOCK_MS && e.blockedUntil < now) tokenFailures.delete(ip);
}

/** Tests only. */
export function resetApiTokenFailures() {
  tokenFailures.clear();
}
