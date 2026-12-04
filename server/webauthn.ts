import crypto from 'node:crypto';
import net from 'node:net';
import type { FastifyRequest } from 'fastify';
import type {
  PasskeyAssertion,
  PasskeyAttestation,
  PasskeyCreationOptions,
  PasskeyInfo,
  PasskeyRequestOptions,
} from '../shared/api.ts';
import { ACCOUNT } from '../shared/forms.ts';
import { config } from './config.ts';
import type { Queryable } from './database/types.ts';
import { db, isUniqueViolation } from './db.ts';
import { HttpError } from './http-error.ts';

/**
 * Passkeys (WebAuthn level 2, https://www.w3.org/TR/webauthn-2/), verified
 * with node:crypto only.
 *
 * - Attestation is not requested ("none"): the app doesn't restrict which
 *   authenticators may be used, so the attestation statement is ignored and
 *   only the credential's public key is kept.
 * - User verification (PIN, fingerprint, face) is required, and passkeys are
 *   discoverable (stored on the authenticator with the user handle): one is a
 *   full sign-in on its own (something you have + something you know / are),
 *   and also a second factor after the password.
 * - The relying party is the host name of PUBLIC_URL, else of the request
 *   (passkeys need a host name: browsers refuse IP addresses). Each passkey
 *   remembers it and only works there.
 */

/** Time to answer the browser's passkey prompt. */
export const WEBAUTHN_TIMEOUT_MS = 5 * 60_000;
/** COSE algorithms accepted, in order of preference: Ed25519, ES256 (P-256), RS256. */
const ALGORITHMS = [-8, -7, -257] as const;
const RP_NAME = 'Bambu Controller';
/** Credential ids are at most 1023 bytes (WebAuthn level 3). */
const MAX_CREDENTIAL_ID = 1023;

export type ChallengePurpose = 'register' | 'login' | 'second-factor' | 'reauth';

const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest();

// ---------------------------------------------------------------- relying party

export interface RelyingParty {
  /** Host name passkeys are bound to. */
  id: string;
  /** Exact origin the browser must report (scheme, host, port). */
  origin: string;
}

/** The relying party for this request; throws when passkeys can't work (IP address). */
export function relyingParty(request: FastifyRequest): RelyingParty {
  let url: URL;
  try {
    url = new URL(config.publicUrl ?? `${request.protocol}://${request.host}`);
  } catch {
    throw new HttpError(400, 'Passkeys need the app to be opened by a host name');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    throw new HttpError(400, 'Passkeys need the app to be opened by a host name (such as printers.example.com), not an IP address');
  }
  return { id: host.toLowerCase(), origin: url.origin };
}

// ---------------------------------------------------------------- CBOR (RFC 8949), the subset WebAuthn uses

export type CborValue = number | bigint | boolean | null | undefined | string | Buffer | CborValue[] | Map<CborValue, CborValue>;

class CborError extends Error {}

/** Decode one item at `offset`; returns it and the offset just after it. Definite lengths only (CTAP2 canonical CBOR). */
export function decodeCbor(buf: Buffer, offset = 0, depth = 0): { value: CborValue; end: number } {
  if (depth > 16) throw new CborError('CBOR nested too deeply');
  let pos = offset;
  const need = (n: number) => {
    if (pos + n > buf.length) throw new CborError('CBOR data is truncated');
  };
  need(1);
  const initial = buf[pos++]!;
  const major = initial >> 5;
  const info = initial & 31;

  if (major === 7) {
    if (info === 20) return { value: false, end: pos };
    if (info === 21) return { value: true, end: pos };
    if (info === 22) return { value: null, end: pos };
    if (info === 23) return { value: undefined, end: pos };
    if (info === 26) {
      need(4);
      return { value: buf.readFloatBE(pos), end: pos + 4 };
    }
    if (info === 27) {
      need(8);
      return { value: buf.readDoubleBE(pos), end: pos + 8 };
    }
    throw new CborError('Unsupported CBOR simple value');
  }

  let length: number | bigint;
  if (info < 24) length = info;
  else if (info === 24) {
    need(1);
    length = buf[pos]!;
    pos += 1;
  } else if (info === 25) {
    need(2);
    length = buf.readUInt16BE(pos);
    pos += 2;
  } else if (info === 26) {
    need(4);
    length = buf.readUInt32BE(pos);
    pos += 4;
  } else if (info === 27) {
    need(8);
    const big = buf.readBigUInt64BE(pos);
    pos += 8;
    length = big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
  } else {
    throw new CborError('Indefinite-length CBOR is not supported');
  }

  if (major === 0) return { value: length, end: pos };
  if (major === 1) return { value: typeof length === 'bigint' ? -1n - length : -1 - length, end: pos };
  if (typeof length === 'bigint') throw new CborError('CBOR length too large');

  switch (major) {
    case 2:
      need(length);
      return { value: buf.subarray(pos, pos + length), end: pos + length };
    case 3:
      need(length);
      return { value: buf.subarray(pos, pos + length).toString('utf8'), end: pos + length };
    case 4: {
      if (length > buf.length - pos) throw new CborError('CBOR array too long');
      const items: CborValue[] = [];
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(buf, pos, depth + 1);
        items.push(item.value);
        pos = item.end;
      }
      return { value: items, end: pos };
    }
    case 5: {
      if (length * 2 > buf.length - pos) throw new CborError('CBOR map too long');
      const map = new Map<CborValue, CborValue>();
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(buf, pos, depth + 1);
        const value = decodeCbor(buf, key.end, depth + 1);
        map.set(key.value, value.value);
        pos = value.end;
      }
      return { value: map, end: pos };
    }
    case 6:
      // A tag: keep the tagged value.
      return decodeCbor(buf, pos, depth + 1);
    default:
      throw new CborError('Unsupported CBOR type');
  }
}

// ---------------------------------------------------------------- COSE keys (RFC 9053)

/** A COSE_Key from the authenticator as a node public key, for one of ALGORITHMS. */
export function coseToPublicKey(cose: CborValue): { key: crypto.KeyObject; algorithm: number } {
  if (!(cose instanceof Map)) throw new Error('The passkey public key is malformed');
  const kty = cose.get(1);
  const alg = cose.get(3);
  const bytes = (label: number, length?: number) => {
    const value = cose.get(label);
    if (!Buffer.isBuffer(value) || (length !== undefined && value.length !== length)) throw new Error('The passkey public key is malformed');
    return value.toString('base64url');
  };
  let jwk: crypto.JsonWebKey;
  if (alg === -7 && kty === 2 && cose.get(-1) === 1) {
    jwk = { kty: 'EC', crv: 'P-256', x: bytes(-2, 32), y: bytes(-3, 32) };
  } else if (alg === -8 && kty === 1 && cose.get(-1) === 6) {
    jwk = { kty: 'OKP', crv: 'Ed25519', x: bytes(-2, 32) };
  } else if (alg === -257 && kty === 3) {
    jwk = { kty: 'RSA', n: bytes(-1), e: bytes(-2) };
    if (Buffer.from(jwk.n!, 'base64url').length < 256) throw new Error('The passkey uses an RSA key shorter than 2048 bits');
  } else {
    throw new Error('The passkey uses an unsupported algorithm');
  }
  return { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), algorithm: alg };
}

export function verifySignature(algorithm: number, publicKey: string, data: Buffer, signature: Buffer): boolean {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    if (algorithm === -7) return crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, signature);
    if (algorithm === -257) return crypto.verify('sha256', data, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
    if (algorithm === -8) return crypto.verify(null, data, key, signature);
    return false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- authenticator data

export interface AuthenticatorData {
  rpIdHash: Buffer;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backedUp: boolean;
  signCount: number;
  credential: { id: Buffer; publicKey: CborValue } | null;
}

export function parseAuthenticatorData(data: Buffer): AuthenticatorData {
  if (data.length < 37) throw new Error('Authenticator data is too short');
  const flags = data[32]!;
  let credential: AuthenticatorData['credential'] = null;
  if (flags & 0x40) {
    if (data.length < 55) throw new Error('Authenticator data is truncated');
    const idLength = data.readUInt16BE(53);
    if (idLength > MAX_CREDENTIAL_ID || data.length < 55 + idLength) throw new Error('Authenticator data is truncated');
    const id = data.subarray(55, 55 + idLength);
    const { value } = decodeCbor(data, 55 + idLength);
    credential = { id, publicKey: value };
  }
  return {
    rpIdHash: data.subarray(0, 32),
    userPresent: !!(flags & 0x01),
    userVerified: !!(flags & 0x04),
    backupEligible: !!(flags & 0x08),
    backedUp: !!(flags & 0x10),
    signCount: data.readUInt32BE(33),
    credential,
  };
}

// ---------------------------------------------------------------- challenges

interface ChallengeRow {
  challenge: string;
  purpose: ChallengePurpose;
  user_id: number | null;
  rp_id: string;
  origin: string;
  login_challenge: string | null;
}

async function newChallenge(purpose: ChallengePurpose, rp: RelyingParty, userId: number | null, loginChallenge: string | null = null) {
  const challenge = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  await db.run(
    'INSERT INTO webauthn_challenges (challenge, purpose, user_id, rp_id, origin, login_challenge, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    challenge, purpose, userId, rp.id, rp.origin, loginChallenge, now, now + WEBAUTHN_TIMEOUT_MS,
  );
  return challenge;
}

/** Use up a challenge: true for exactly one caller. */
async function takeChallenge(challenge: string, purpose: ChallengePurpose): Promise<ChallengeRow | null> {
  if (typeof challenge !== 'string' || challenge.length > 100) return null;
  return (
    (await db.get<ChallengeRow>(
      'DELETE FROM webauthn_challenges WHERE challenge = ? AND purpose = ? AND expires_at > ? RETURNING challenge, purpose, user_id, rp_id, origin, login_challenge',
      challenge,
      purpose,
      Date.now(),
    )) ?? null
  );
}

export async function pruneWebauthnChallenges() {
  await db.run('DELETE FROM webauthn_challenges WHERE expires_at < ?', Date.now());
}

/** A failed ceremony; `reason` goes to the security log, the message to the user. */
export class PasskeyError extends HttpError {
  reason: string;
  constructor(reason: string, message = 'The passkey could not be verified') {
    super(400, message);
    this.reason = reason;
  }
}

const b64u = (value: unknown, what: string, max = 64 * 1024): Buffer => {
  if (typeof value !== 'string' || value.length > max || !/^[A-Za-z0-9_-]*$/.test(value)) throw new PasskeyError(`malformed ${what}`);
  return Buffer.from(value, 'base64url');
};

/** Check clientDataJSON and use up its challenge. */
async function clientData(encoded: string, type: 'webauthn.create' | 'webauthn.get', purpose: ChallengePurpose) {
  const raw = b64u(encoded, 'client data');
  let parsed: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new PasskeyError('malformed client data');
  }
  if (parsed.type !== type) throw new PasskeyError('wrong ceremony type');
  const row = await takeChallenge(String(parsed.challenge), purpose);
  if (!row) throw new PasskeyError('unknown or expired challenge', 'The passkey request expired, try again');
  if (parsed.origin !== row.origin) throw new PasskeyError(`origin ${String(parsed.origin).slice(0, 100)} instead of ${row.origin}`);
  if (parsed.crossOrigin === true) throw new PasskeyError('cross-origin request');
  return { row, hash: sha256(raw) };
}

// ---------------------------------------------------------------- passkeys

interface PasskeyRow {
  id: number;
  user_id: number;
  credential_id: string;
  public_key: string;
  algorithm: number;
  rp_id: string;
  sign_count: number;
  transports: string | null;
  backed_up: number;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

const info = (p: PasskeyRow): PasskeyInfo => ({
  id: p.id,
  name: p.name,
  rpId: p.rp_id,
  backedUp: !!p.backed_up,
  createdAt: p.created_at,
  lastUsedAt: p.last_used_at,
});

const transportsOf = (p: PasskeyRow): string[] | undefined => {
  try {
    const list = p.transports ? JSON.parse(p.transports) : null;
    return Array.isArray(list) ? list : undefined;
  } catch {
    return undefined;
  }
};

const descriptor = (p: PasskeyRow) => {
  const transports = transportsOf(p);
  return { type: 'public-key' as const, id: p.credential_id, ...(transports ? { transports } : {}) };
};

const userPasskeys = (userId: number) => db.all<PasskeyRow>('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at', userId);

export const listPasskeys = async (userId: number): Promise<PasskeyInfo[]> => (await userPasskeys(userId)).map(info);

export const passkeyCount = async (userId: number, q: Queryable = db): Promise<number> =>
  (await q.get<{ n: number }>('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', userId))!.n;

/** Returns the removed passkey, or null when it isn't one of the user's. */
export async function deletePasskey(userId: number, id: number): Promise<PasskeyInfo | null> {
  const row = await db.get<PasskeyRow>('DELETE FROM passkeys WHERE id = ? AND user_id = ? RETURNING *', id, userId);
  return row ? info(row) : null;
}

export async function renamePasskey(userId: number, id: number, name: string): Promise<boolean> {
  return (await db.run('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?', name, id, userId)) > 0;
}

/** The user's WebAuthn user handle, created on first use. */
async function userHandle(userId: number): Promise<string> {
  await db.run('UPDATE users SET webauthn_id = ? WHERE id = ? AND webauthn_id IS NULL', crypto.randomBytes(32).toString('base64url'), userId);
  return (await db.get<{ webauthn_id: string }>('SELECT webauthn_id FROM users WHERE id = ?', userId))!.webauthn_id;
}

export async function registrationOptions(user: { id: number; username: string }, rp: RelyingParty): Promise<PasskeyCreationOptions> {
  return {
    challenge: await newChallenge('register', rp, user.id),
    rp: { id: rp.id, name: RP_NAME },
    user: { id: await userHandle(user.id), name: user.username, displayName: user.username },
    pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
    timeout: WEBAUTHN_TIMEOUT_MS,
    attestation: 'none',
    excludeCredentials: (await userPasskeys(user.id))
      .filter((p) => p.rp_id === rp.id)
      .map(descriptor),
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
  };
}

const KNOWN_TRANSPORTS = new Set(['usb', 'nfc', 'ble', 'smart-card', 'hybrid', 'internal']);

/** Check a new passkey against the registration challenge and store it. */
export async function verifyRegistration(userId: number, credential: PasskeyAttestation, name: string): Promise<PasskeyInfo> {
  const { row } = await clientData(credential.response.clientDataJSON, 'webauthn.create', 'register');
  if (row.user_id !== userId) throw new PasskeyError('challenge of another user');

  let attestation: CborValue;
  try {
    attestation = decodeCbor(b64u(credential.response.attestationObject, 'attestation object')).value;
  } catch (err) {
    if (err instanceof PasskeyError) throw err;
    throw new PasskeyError('malformed attestation object');
  }
  const authDataBytes = attestation instanceof Map ? attestation.get('authData') : null;
  if (!Buffer.isBuffer(authDataBytes)) throw new PasskeyError('attestation without authenticator data');
  let auth: AuthenticatorData;
  try {
    auth = parseAuthenticatorData(authDataBytes);
  } catch (err) {
    throw new PasskeyError((err as Error).message);
  }
  if (!auth.rpIdHash.equals(sha256(row.rp_id))) throw new PasskeyError('wrong relying party');
  if (!auth.userPresent || !auth.userVerified) {
    throw new PasskeyError('user not verified', 'This passkey did not verify you (PIN, fingerprint or face): try another one');
  }
  if (!auth.credential) throw new PasskeyError('no credential in the attestation');
  const credentialId = auth.credential.id.toString('base64url');
  if (credentialId !== credential.id) throw new PasskeyError('credential id mismatch');

  let publicKey: { key: crypto.KeyObject; algorithm: number };
  try {
    publicKey = coseToPublicKey(auth.credential.publicKey);
  } catch (err) {
    throw new PasskeyError('unsupported key', (err as Error).message);
  }
  const transports = (credential.response.transports ?? []).filter((t) => KNOWN_TRANSPORTS.has(t));
  try {
    const result = await db.get<PasskeyRow>(
      `INSERT INTO passkeys (user_id, credential_id, public_key, algorithm, rp_id, sign_count, transports, backed_up, name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      userId,
        credentialId,
        publicKey.key.export({ type: 'spki', format: 'der' }).toString('base64'),
        publicKey.algorithm,
        row.rp_id,
        auth.signCount,
        transports.length ? JSON.stringify(transports) : null,
        auth.backedUp ? 1 : 0,
      name.slice(0, ACCOUNT.passkeyName.maxLength),
      Date.now(),
    );
    return info(result!);
  } catch (err) {
    if (isUniqueViolation(err)) throw new PasskeyError('already registered', 'This passkey is already registered');
    throw err;
  }
}

/**
 * Options for using a passkey: any discoverable one (passwordless sign-in), or
 * one of the user's (second factor, confirming it's them).
 */
export async function assertionOptions(
  rp: RelyingParty,
  purpose: Exclude<ChallengePurpose, 'register'>,
  userId: number | null = null,
  loginChallenge: string | null = null,
): Promise<PasskeyRequestOptions> {
  return {
    challenge: await newChallenge(purpose, rp, userId, loginChallenge),
    rpId: rp.id,
    timeout: WEBAUTHN_TIMEOUT_MS,
    allowCredentials: userId === null ? [] : (await userPasskeys(userId)).filter((p) => p.rp_id === rp.id).map(descriptor),
    userVerification: 'required',
  };
}

/**
 * Check a passkey's answer to an assertion challenge and record its use.
 * Returns the passkey's owner. Throws a PasskeyError otherwise; the challenge
 * is used up either way.
 */
export async function verifyAssertion(
  credential: PasskeyAssertion,
  purpose: Exclude<ChallengePurpose, 'register'>,
  expect: { userId?: number; loginChallenge?: string } = {},
): Promise<{ userId: number; passkey: PasskeyInfo }> {
  const { row, hash } = await clientData(credential.response.clientDataJSON, 'webauthn.get', purpose);
  if (expect.userId !== undefined && row.user_id !== expect.userId) throw new PasskeyError('challenge of another user');
  if (expect.loginChallenge !== undefined && row.login_challenge !== expect.loginChallenge) throw new PasskeyError('challenge of another sign-in');

  const id = b64u(credential.id, 'credential id', 2 * MAX_CREDENTIAL_ID).toString('base64url');
  const passkey = await db.get<PasskeyRow>('SELECT * FROM passkeys WHERE credential_id = ?', id);
  if (!passkey) throw new PasskeyError('unknown passkey', 'This passkey is not registered here (it may have been removed)');
  if (row.user_id !== null && passkey.user_id !== row.user_id) throw new PasskeyError('passkey of another user');
  if (passkey.rp_id !== row.rp_id) throw new PasskeyError(`passkey registered for ${passkey.rp_id}`, `This passkey works on ${passkey.rp_id} only`);

  const authDataBytes = b64u(credential.response.authenticatorData, 'authenticator data');
  let auth: AuthenticatorData;
  try {
    auth = parseAuthenticatorData(authDataBytes);
  } catch (err) {
    throw new PasskeyError((err as Error).message);
  }
  if (!auth.rpIdHash.equals(sha256(passkey.rp_id))) throw new PasskeyError('wrong relying party');
  if (!auth.userPresent || !auth.userVerified) {
    throw new PasskeyError('user not verified', 'This passkey did not verify you (PIN, fingerprint or face)');
  }
  const handle = credential.response.userHandle;
  if (handle) {
    const owner = await db.get<{ webauthn_id: string | null }>('SELECT webauthn_id FROM users WHERE id = ?', passkey.user_id);
    if (owner?.webauthn_id !== handle) throw new PasskeyError('user handle mismatch');
  }
  const signature = b64u(credential.response.signature, 'signature');
  if (!verifySignature(passkey.algorithm, passkey.public_key, Buffer.concat([authDataBytes, hash]), signature)) {
    throw new PasskeyError('bad signature');
  }
  // A counter that doesn't move forward means a copied authenticator (synced passkeys always send 0).
  if ((auth.signCount !== 0 || passkey.sign_count !== 0) && auth.signCount <= passkey.sign_count) {
    throw new PasskeyError('signature counter went backwards (possible cloned authenticator)');
  }
  const now = Date.now();
  await db.run(
    'UPDATE passkeys SET sign_count = ?, backed_up = ?, last_used_at = ? WHERE id = ?',
    auth.signCount,
    auth.backedUp ? 1 : 0,
    now,
    passkey.id,
  );
  return { userId: passkey.user_id, passkey: info({ ...passkey, last_used_at: now }) };
}
