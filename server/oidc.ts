import crypto from 'node:crypto';
import type { OidcIdentityInfo } from '../shared/api.ts';
import { config, type OidcConfig } from './config.ts';
import type { Queryable } from './database/types.ts';
import { db } from './db.ts';

/**
 * OpenID Connect sign-in: authorization code flow with PKCE (S256), state
 * bound to the browser by a cookie, and a nonce in the ID token. The ID token
 * is checked against the provider's published keys (JWKS); the provider is
 * found by discovery from OIDC_ISSUER.
 *
 * Provider accounts are linked to app accounts by issuer + subject (the
 * provider's stable id), never by name or email: a first sign-in either
 * creates an account (OIDC_AUTO_CREATE) or needs the user to link it from
 * Settings while signed in.
 */

/** Time to come back from the provider. */
export const OIDC_STATE_TTL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const DISCOVERY_TTL_MS = 60 * 60_000;
/** Unknown key ids refetch the JWKS (key rotation), at most this often. */
const JWKS_REFRESH_MS = 60_000;
const CLOCK_SKEW_S = 60;

/** A failed OIDC sign-in: `code` picks the message shown in the app, `detail` goes to the security log. */
export class OidcError extends Error {
  code: string;
  constructor(code: string, detail: string) {
    super(detail);
    this.code = code;
  }
}

const sha256hex = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

function secureUrl(value: unknown, what: string): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new OidcError('failed', `provider ${what} is not a URL`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new OidcError('failed', `provider ${what} must use https`);
  }
  return url.href;
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new OidcError('unreachable', `${new URL(url).origin} unreachable: ${(err as Error).message}`);
  }
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new OidcError('failed', `${new URL(url).pathname} answered ${res.status} without JSON`);
  }
  if (!res.ok) {
    const error = (body as { error?: unknown })?.error;
    throw new OidcError('failed', `${new URL(url).pathname} answered ${res.status}${error ? ` (${String(error).slice(0, 100)})` : ''}`);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new OidcError('failed', `${new URL(url).pathname}: not a JSON object`);
  return body as Record<string, unknown>;
}

// ---------------------------------------------------------------- discovery and keys

interface Provider {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  /** client_secret_basic (default) or client_secret_post. */
  tokenAuth: 'basic' | 'post';
}

let provider: { config: OidcConfig; value: Provider; at: number } | null = null;
let jwks: { uri: string; keys: crypto.JsonWebKey[]; at: number } | null = null;

/** Forget the cached discovery document and keys (tests). */
export function resetOidcCache() {
  provider = null;
  jwks = null;
}

function settings(): OidcConfig {
  if (!config.oidc) throw new OidcError('disabled', 'OIDC sign-in is not set up');
  return config.oidc;
}

async function discover(): Promise<Provider> {
  const s = settings();
  if (provider?.config === s && Date.now() - provider.at < DISCOVERY_TTL_MS) return provider.value;
  const doc = await fetchJson(`${s.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  // OpenID Connect Discovery 1.0 §4.3: the document must name exactly the configured issuer.
  if (doc.issuer !== s.issuer) {
    throw new OidcError('failed', `the provider calls itself "${String(doc.issuer).slice(0, 200)}", not OIDC_ISSUER "${s.issuer}"`);
  }
  const methods = Array.isArray(doc.token_endpoint_auth_methods_supported) ? doc.token_endpoint_auth_methods_supported : null;
  const value: Provider = {
    authorizationEndpoint: secureUrl(doc.authorization_endpoint, 'authorization endpoint'),
    tokenEndpoint: secureUrl(doc.token_endpoint, 'token endpoint'),
    jwksUri: secureUrl(doc.jwks_uri, 'jwks_uri'),
    userinfoEndpoint: doc.userinfo_endpoint ? secureUrl(doc.userinfo_endpoint, 'userinfo endpoint') : null,
    tokenAuth: !methods || methods.includes('client_secret_basic') || !methods.includes('client_secret_post') ? 'basic' : 'post',
  };
  provider = { config: s, value, at: Date.now() };
  return value;
}

async function signingKey(jwksUri: string, kid: string | undefined, kty: string): Promise<crypto.KeyObject> {
  const pick = () =>
    jwks?.uri === jwksUri
      ? jwks.keys.filter((k) => (kid === undefined || k.kid === kid) && k.kty === kty && (k.use === undefined || k.use === 'sig'))
      : [];
  let found = pick();
  if (found.length !== 1 && (!jwks || jwks.uri !== jwksUri || Date.now() - jwks.at > JWKS_REFRESH_MS)) {
    const doc = await fetchJson(jwksUri);
    if (!Array.isArray(doc.keys)) throw new OidcError('failed', 'the provider key set has no keys');
    jwks = { uri: jwksUri, keys: doc.keys as crypto.JsonWebKey[], at: Date.now() };
    found = pick();
  }
  if (found.length !== 1) throw new OidcError('failed', `no single signing key ${kid ?? `of type ${kty}`} in the provider key set`);
  try {
    return crypto.createPublicKey({ key: found[0]!, format: 'jwk' });
  } catch {
    throw new OidcError('failed', 'unusable provider signing key');
  }
}

// ---------------------------------------------------------------- ID token (JWT)

type Claims = Record<string, unknown>;

const JWT_ALGORITHMS: Record<string, { kty: string; verify: (key: crypto.KeyObject, data: Buffer, sig: Buffer) => boolean }> = {
  RS256: { kty: 'RSA', verify: (key, d, s) => crypto.verify('sha256', d, key, s) },
  RS384: { kty: 'RSA', verify: (key, d, s) => crypto.verify('sha384', d, key, s) },
  RS512: { kty: 'RSA', verify: (key, d, s) => crypto.verify('sha512', d, key, s) },
  PS256: { kty: 'RSA', verify: (key, d, s) => crypto.verify('sha256', d, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, s) },
  PS384: { kty: 'RSA', verify: (key, d, s) => crypto.verify('sha384', d, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 }, s) },
  PS512: { kty: 'RSA', verify: (key, d, s) => crypto.verify('sha512', d, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 }, s) },
  ES256: { kty: 'EC', verify: (key, d, s) => crypto.verify('sha256', d, { key, dsaEncoding: 'ieee-p1363' }, s) },
  ES384: { kty: 'EC', verify: (key, d, s) => crypto.verify('sha384', d, { key, dsaEncoding: 'ieee-p1363' }, s) },
  ES512: { kty: 'EC', verify: (key, d, s) => crypto.verify('sha512', d, { key, dsaEncoding: 'ieee-p1363' }, s) },
  EdDSA: { kty: 'OKP', verify: (key, d, s) => crypto.verify(null, d, key, s) },
};

function decodePart(part: string | undefined, what: string): Claims {
  try {
    const value = JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8'));
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
  } catch {}
  throw new OidcError('failed', `malformed ID token ${what}`);
}

/** Check the ID token's signature and claims (OpenID Connect Core §3.1.3.7); returns its claims. */
export async function verifyIdToken(idToken: string, nonce: string, now = Date.now()): Promise<Claims> {
  const s = settings();
  const { jwksUri } = await discover();
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new OidcError('failed', 'the ID token is not a signed JWT');
  const header = decodePart(parts[0], 'header');
  const alg = JWT_ALGORITHMS[String(header.alg)];
  // "none" and HMAC algorithms are never accepted.
  if (!alg || typeof header.alg !== 'string') throw new OidcError('failed', `unsupported ID token algorithm ${String(header.alg).slice(0, 20)}`);
  const key = await signingKey(jwksUri, typeof header.kid === 'string' ? header.kid : undefined, alg.kty);
  let valid = false;
  try {
    valid = alg.verify(key, Buffer.from(`${parts[0]}.${parts[1]}`), Buffer.from(parts[2]!, 'base64url'));
  } catch {}
  if (!valid) throw new OidcError('failed', 'bad ID token signature');

  const claims = decodePart(parts[1], 'payload');
  const seconds = now / 1000;
  if (claims.iss !== s.issuer) throw new OidcError('failed', 'ID token from another issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(s.clientId)) throw new OidcError('failed', 'ID token for another client');
  if (aud.length > 1 && claims.azp !== undefined && claims.azp !== s.clientId) throw new OidcError('failed', 'ID token for another party');
  if (typeof claims.exp !== 'number' || claims.exp < seconds - CLOCK_SKEW_S) throw new OidcError('expired', 'the ID token expired');
  if (typeof claims.iat === 'number' && claims.iat > seconds + CLOCK_SKEW_S) throw new OidcError('failed', 'ID token issued in the future');
  if (typeof claims.nonce !== 'string' || claims.nonce !== nonce) throw new OidcError('failed', 'ID token nonce mismatch');
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) throw new OidcError('failed', 'ID token without a subject');
  return claims;
}

// ---------------------------------------------------------------- the flow

export type OidcMode = 'login' | 'link';

/** Start a sign-in: returns the provider URL to send the browser to, and the state for its cookie. */
export async function startOidc(mode: OidcMode, userId: number | null): Promise<{ url: string; state: string }> {
  const s = settings();
  const p = await discover();
  const state = crypto.randomBytes(32).toString('base64url');
  const nonce = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  await db.run(
    'INSERT INTO oidc_states (state_hash, mode, user_id, nonce, verifier, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    sha256hex(state),
    mode,
    mode === 'link' ? userId : null,
    nonce,
    verifier,
    now,
    now + OIDC_STATE_TTL_MS,
  );
  const url = new URL(p.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', s.clientId);
  url.searchParams.set('redirect_uri', s.redirectUri);
  url.searchParams.set('scope', s.scopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', crypto.createHash('sha256').update(verifier).digest('base64url'));
  url.searchParams.set('code_challenge_method', 'S256');
  return { url: url.href, state };
}

export interface OidcState {
  mode: OidcMode;
  userId: number | null;
  nonce: string;
  verifier: string;
}

/** Use up a sign-in in progress: once, before it expires. */
export async function takeOidcState(state: string): Promise<OidcState | null> {
  if (!state || state.length > 100) return null;
  const row = await db.get<{ mode: OidcMode; user_id: number | null; nonce: string; verifier: string }>(
    'DELETE FROM oidc_states WHERE state_hash = ? AND expires_at > ? RETURNING mode, user_id, nonce, verifier',
    sha256hex(state),
    Date.now(),
  );
  return row ? { mode: row.mode, userId: row.user_id, nonce: row.nonce, verifier: row.verifier } : null;
}

export async function pruneOidcStates() {
  await db.run('DELETE FROM oidc_states WHERE expires_at < ?', Date.now());
}

/** What the app uses of the provider's account. */
export interface OidcProfile {
  subject: string;
  username: string | null;
  email: string | null;
  groups: string[];
}

const formEncode = (value: string) => encodeURIComponent(value).replace(/%20/g, '+');

function claimList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((g): g is string => typeof g === 'string');
  if (typeof value === 'string') return value.split(/[,\s]+/).filter(Boolean);
  return [];
}

/** Exchange the code from the callback for the user's profile. */
export async function finishOidc(code: string, state: OidcState): Promise<OidcProfile> {
  const s = settings();
  const p = await discover();
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: s.redirectUri,
    code_verifier: state.verifier,
    client_id: s.clientId,
  });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (s.clientSecret !== null) {
    if (p.tokenAuth === 'basic') {
      // RFC 6749 §2.3.1: form-encode both parts before base64.
      headers.authorization = `Basic ${Buffer.from(`${formEncode(s.clientId)}:${formEncode(s.clientSecret)}`).toString('base64')}`;
    } else {
      form.set('client_secret', s.clientSecret);
    }
  }
  const tokens = await fetchJson(p.tokenEndpoint, { method: 'POST', headers, body: form.toString() });
  if (typeof tokens.id_token !== 'string') throw new OidcError('failed', 'the provider sent no ID token');
  const claims = await verifyIdToken(tokens.id_token, state.nonce);

  // The user info endpoint may add claims the ID token leaves out (groups, username).
  let info: Claims = {};
  if (p.userinfoEndpoint && typeof tokens.access_token === 'string') {
    try {
      info = await fetchJson(p.userinfoEndpoint, { headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json' } });
    } catch {
      info = {};
    }
    if (info.sub !== claims.sub) info = {};
  }
  const merged: Claims = { ...info, ...claims };
  if (s.groupsClaim && claims[s.groupsClaim] === undefined && info[s.groupsClaim] !== undefined) merged[s.groupsClaim] = info[s.groupsClaim];

  const username = merged[s.usernameClaim];
  const email = merged.email;
  return {
    subject: claims.sub as string,
    username: typeof username === 'string' ? username.trim() || null : null,
    // An address the provider says is unverified is never used.
    email: typeof email === 'string' && merged.email_verified !== false ? email.trim() || null : null,
    groups: s.groupsClaim ? claimList(merged[s.groupsClaim]) : [],
  };
}

// ---------------------------------------------------------------- linked identities

/** The account linked to this provider account. */
export async function identityUser(subject: string): Promise<number | null> {
  const row = await db.get<{ user_id: number }>('SELECT user_id FROM oidc_identities WHERE issuer = ? AND subject = ?', settings().issuer, subject);
  return row?.user_id ?? null;
}

export async function touchIdentity(subject: string, email: string | null) {
  await db.run(
    'UPDATE oidc_identities SET last_used_at = ?, email = COALESCE(?, email) WHERE issuer = ? AND subject = ?',
    Date.now(),
    email,
    settings().issuer,
    subject,
  );
}

/** Link a provider account; false when it is already linked to an account. */
export async function linkIdentity(userId: number, profile: OidcProfile, q: Queryable = db): Promise<boolean> {
  // ON CONFLICT rather than catching the error: inside a PostgreSQL
  // transaction a failed statement aborts the whole transaction.
  const inserted = await q.run(
    'INSERT INTO oidc_identities (user_id, issuer, subject, email, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (issuer, subject) DO NOTHING',
    userId,
    settings().issuer,
    profile.subject,
    profile.email,
    Date.now(),
    Date.now(),
  );
  return inserted > 0;
}

export async function listIdentities(userId: number): Promise<OidcIdentityInfo[]> {
  return db.all<OidcIdentityInfo>(
    'SELECT id, issuer, email, created_at AS "createdAt", last_used_at AS "lastUsedAt" FROM oidc_identities WHERE user_id = ? ORDER BY created_at',
    userId,
  );
}

export async function unlinkIdentity(userId: number, id: number): Promise<OidcIdentityInfo | null> {
  const row = await db.get<OidcIdentityInfo>(
    'DELETE FROM oidc_identities WHERE id = ? AND user_id = ? RETURNING id, issuer, email, created_at AS "createdAt", last_used_at AS "lastUsedAt"',
    id,
    userId,
  );
  return row ?? null;
}
