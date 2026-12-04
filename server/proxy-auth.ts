import net from 'node:net';
import type { FastifyRequest } from 'fastify';
import { ROLES, type Role, type SessionUser } from '../shared/api.ts';
import { ACCOUNT, EMAIL_PATTERN } from '../shared/forms.ts';
import { audit } from './audit.ts';
import { findUser, loginTaken, setRole } from './auth.ts';
import { config, type ProxyAuthConfig } from './config.ts';
import { db, isUniqueViolation } from './db.ts';

/**
 * Reverse-proxy forward-auth (Authelia, Authentik, oauth2-proxy…): the proxy
 * signs the user in and passes their name in a header (AUTH_PROXY_HEADER).
 *
 * The header is only believed when the TCP connection itself comes from an
 * AUTH_PROXY_TRUSTED address. That is the socket address, never the
 * X-Forwarded-For chain (TRUST_PROXY), which any client can write. From
 * anywhere else the header is ignored, so the proxy must be the only way in:
 * a client that reaches the app directly gets the normal sign-in page.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** The user was named by the trusted reverse proxy (not a session cookie). */
    proxyAuth: boolean;
  }
}

/** Placeholder password hash: never matches (not scrypt), so proxy-created accounts have no password until reset. */
export const NO_PASSWORD = '!proxy';
/** Successful proxy sign-ins are audited once per user and address in this window (not on every request). */
const AUDIT_EVERY_MS = 12 * 3_600_000;
const lastAudited = new Map<string, number>();

function trustedList(trusted: string[]) {
  const list = new net.BlockList();
  for (const cidr of trusted) {
    const [address, bits] = cidr.split('/') as [string, string];
    list.addSubnet(address, Number(bits), net.isIP(address) === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

let cached: { config: ProxyAuthConfig; list: net.BlockList } | null = null;
function settings() {
  const current = config.proxyAuth;
  if (!current) return null;
  if (cached?.config !== current) cached = { config: current, list: trustedList(current.trusted) };
  return cached;
}

/** The peer of the TCP connection, IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) as plain IPv4. */
export function socketAddress(request: FastifyRequest): string | null {
  const address = request.socket?.remoteAddress ?? request.raw.socket?.remoteAddress ?? null;
  if (!address) return null;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped ? mapped[1]! : address;
}

export function isTrustedProxy(address: string | null): boolean {
  const s = settings();
  if (!s || !address) return false;
  const family = net.isIP(address);
  return family !== 0 && s.list.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

function headerValue(request: FastifyRequest, name: string | null): string | null {
  if (!name) return null;
  const value = request.headers[name];
  // Repeated headers are ambiguous: ignore them.
  if (typeof value !== 'string') return null;
  return value.trim() || null;
}

/** Highest role whose groups the user is in; null when none match. */
export function roleFromGroups(groups: string[], roleGroups: Record<Role, string[]>): Role | null {
  const mine = new Set(groups);
  for (const role of [...ROLES].reverse()) if (roleGroups[role].some((g) => mine.has(g))) return role;
  return null;
}

/** Authelia sends "a,b", Authentik "a|b". */
const splitGroups = (value: string | null) => (value ?? '').split(/[,|]/).map((g) => g.trim()).filter(Boolean);

async function auditOnce(request: FastifyRequest, key: string, entry: Parameters<typeof audit>[1]) {
  const now = Date.now();
  if ((lastAudited.get(key) ?? 0) > now - AUDIT_EVERY_MS) return;
  if (lastAudited.size > 10_000) lastAudited.clear();
  lastAudited.set(key, now);
  await audit(request, entry);
}

/** Forget throttled audit entries (tests). */
export function resetProxyAuditThrottle() {
  lastAudited.clear();
}

/** The proxy's email header when it can be the new account's address, else null (the account gets none). */
async function usableEmail(value: string | null | undefined): Promise<string | null> {
  const usable = !!value && value.length <= ACCOUNT.email.maxLength && EMAIL_PATTERN.test(value) && !(await loginTaken(value));
  return usable ? value : null;
}

async function createAccount(request: FastifyRequest, s: ProxyAuthConfig, username: string, role: Role): Promise<SessionUser | null> {
  const { minLength, maxLength } = ACCOUNT.username;
  const valid = /^[\w.@-]+$/.test(username) && username.length >= minLength && username.length <= maxLength;
  const taken = valid && (await loginTaken(username));
  if (!valid || taken) {
    await auditOnce(request, `refused|${username}`, {
      action: 'auth.proxy_login',
      outcome: 'blocked',
      username,
      detail: { reason: taken ? 'name is another account’s email' : 'invalid username' },
    });
    return null;
  }
  const email = await usableEmail(headerValue(request, s.emailHeader));
  try {
    await db.run(
      'INSERT INTO users (username, password_hash, role, email, created_at) VALUES (?, ?, ?, ?, ?)',
      username,
      NO_PASSWORD,
      role,
      email,
      Date.now(),
    );
  } catch (err) {
    // A concurrent request created it first.
    if (!isUniqueViolation(err)) throw err;
  }
  const row = await findUser(username);
  if (!row) return null;
  await audit(request, { action: 'auth.proxy_create', username: row.username, detail: { role: row.role, email: row.email } });
  return { id: row.id, username: row.username, role: row.role, email: row.email };
}

/**
 * Sign the request in from the proxy's header, when it comes from a trusted
 * proxy and names an account (or one may be created). Returns false to fall
 * back to the session cookie.
 */
export async function authenticateByProxy(request: FastifyRequest): Promise<boolean> {
  const s = settings()?.config;
  if (!s) return false;
  const name = headerValue(request, s.header);
  if (!name) return false;
  const peer = socketAddress(request);
  if (!isTrustedProxy(peer)) {
    // Audited (and so logged) once per address and window: a client can repeat it at will.
    await auditOnce(request, `untrusted|${peer}`, {
      action: 'auth.proxy_login',
      outcome: 'blocked',
      username: name.slice(0, 64),
      detail: { reason: 'untrusted address', peer },
    });
    return false;
  }

  let role: Role | null = null;
  if (s.groupsHeader) {
    role = roleFromGroups(splitGroups(headerValue(request, s.groupsHeader)), s.roleGroups);
    if (!role) {
      await auditOnce(request, `nogroup|${name}`, {
        action: 'auth.proxy_login',
        outcome: 'blocked',
        username: name.slice(0, 64),
        detail: { reason: 'in none of the AUTH_PROXY_*_GROUPS' },
      });
      return false;
    }
  }

  const row = name.length <= ACCOUNT.email.maxLength ? await findUser(name) : undefined;
  let user: SessionUser | null;
  if (row) {
    user = { id: row.id, username: row.username, role: row.role, email: row.email };
  } else if (s.autoCreate) {
    user = await createAccount(request, s, name, role ?? s.defaultRole);
  } else {
    await auditOnce(request, `unknown|${name}`, {
      action: 'auth.proxy_login',
      outcome: 'failure',
      username: name.slice(0, 64),
      detail: { reason: 'no such account (AUTH_PROXY_AUTO_CREATE is off)' },
    });
    return false;
  }
  if (!user) return false;

  // With groups, the proxy decides the role (the last admin is never demoted).
  if (role && role !== user.role && (await setRole(user.id, role))) {
    await audit(request, { action: 'user.role_change', username: user.username, detail: { target: user.username, from: user.role, to: role, source: 'proxy groups' } });
    user = { ...user, role };
  }

  request.user = user;
  request.proxyAuth = true;
  await auditOnce(request, `ok|${user.id}|${peer}`, { action: 'auth.proxy_login', detail: { via: s.header } });
  return true;
}
