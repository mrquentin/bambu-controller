import crypto from 'node:crypto';
import type {
  PasskeyAssertion,
  PasskeyAttestation,
  PasskeyCreationOptions,
  PasskeyRequestOptions,
} from '../../shared/api.ts';

/**
 * A software WebAuthn authenticator for tests: it answers the server's
 * options like a browser + passkey would (clientDataJSON, authenticator data,
 * attestation object in CBOR, signatures).
 */

// ---------------------------------------------------------------- CBOR encoder (the subset WebAuthn uses)

type Cbor = number | string | Buffer | boolean | null | Cbor[] | Map<Cbor, Cbor>;

function head(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
  if (length < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(length, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(length, 1);
  return b;
}

export function encodeCbor(value: Cbor): Buffer {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === null) return Buffer.from([0xf6]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(encodeCbor)]);
  const parts: Buffer[] = [head(5, value.size)];
  for (const [k, v] of value) parts.push(encodeCbor(k), encodeCbor(v));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- authenticator

export type Algorithm = 'ES256' | 'Ed25519' | 'RS256';

const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest();

export interface SoftPasskey {
  id: Buffer;
  rpId: string;
  userHandle: string;
  algorithm: Algorithm;
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
  signCount: number;
}

function coseKey(algorithm: Algorithm, publicKey: crypto.KeyObject): Map<Cbor, Cbor> {
  const jwk = publicKey.export({ format: 'jwk' });
  const b = (v: string | undefined) => Buffer.from(v!, 'base64url');
  if (algorithm === 'ES256') return new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, b(jwk.x)], [-3, b(jwk.y)]]);
  if (algorithm === 'Ed25519') return new Map<Cbor, Cbor>([[1, 1], [3, -8], [-1, 6], [-2, b(jwk.x)]]);
  return new Map<Cbor, Cbor>([[1, 3], [3, -257], [-1, b(jwk.n)], [-2, b(jwk.e)]]);
}

function keyPair(algorithm: Algorithm) {
  if (algorithm === 'ES256') return crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  if (algorithm === 'Ed25519') return crypto.generateKeyPairSync('ed25519');
  return crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
}

function sign(passkey: SoftPasskey, data: Buffer): Buffer {
  if (passkey.algorithm === 'Ed25519') return crypto.sign(null, data, passkey.privateKey);
  return crypto.sign('sha256', data, passkey.privateKey);
}

export interface Options {
  origin?: string;
  /** Flags: user present / user verified (default both). */
  up?: boolean;
  uv?: boolean;
  /** Count to report (default: the next one, or 0 for "synced" passkeys). */
  signCount?: number;
  type?: string;
  rpId?: string;
  crossOrigin?: boolean;
}

function authData(rpId: string, flags: number, signCount: number, attested?: Buffer) {
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(signCount);
  return Buffer.concat([sha256(rpId), Buffer.from([flags]), counter, ...(attested ? [attested] : [])]);
}

const flagsOf = (o: Options, extra = 0) => ((o.up ?? true) ? 0x01 : 0) | ((o.uv ?? true) ? 0x04 : 0) | extra;

export function createPasskey(
  options: PasskeyCreationOptions,
  algorithm: Algorithm = 'ES256',
  o: Options = {},
): { passkey: SoftPasskey; credential: PasskeyAttestation } {
  const { privateKey, publicKey } = keyPair(algorithm);
  const passkey: SoftPasskey = {
    id: crypto.randomBytes(32),
    rpId: options.rp.id,
    userHandle: options.user.id,
    algorithm,
    privateKey,
    publicKey,
    signCount: o.signCount ?? 0,
  };
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: o.type ?? 'webauthn.create',
      challenge: options.challenge,
      origin: o.origin ?? 'http://localhost',
      ...(o.crossOrigin !== undefined ? { crossOrigin: o.crossOrigin } : {}),
    }),
  );
  const idLength = Buffer.alloc(2);
  idLength.writeUInt16BE(passkey.id.length);
  const attested = Buffer.concat([Buffer.alloc(16), idLength, passkey.id, encodeCbor(coseKey(algorithm, publicKey))]);
  const data = authData(o.rpId ?? options.rp.id, flagsOf(o, 0x40 | 0x08 | 0x10), passkey.signCount, attested);
  const attestationObject = encodeCbor(new Map<Cbor, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]]));
  return {
    passkey,
    credential: {
      id: passkey.id.toString('base64url'),
      type: 'public-key',
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal', 'hybrid', 'bogus'],
      },
    },
  };
}

export function usePasskey(passkey: SoftPasskey, options: PasskeyRequestOptions, o: Options = {}): PasskeyAssertion {
  if (o.signCount !== undefined) passkey.signCount = o.signCount;
  else if (passkey.signCount > 0) passkey.signCount += 1;
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: o.type ?? 'webauthn.get',
      challenge: options.challenge,
      origin: o.origin ?? 'http://localhost',
      ...(o.crossOrigin !== undefined ? { crossOrigin: o.crossOrigin } : {}),
    }),
  );
  const data = authData(o.rpId ?? passkey.rpId, flagsOf(o), passkey.signCount);
  const signature = sign(passkey, Buffer.concat([data, sha256(clientDataJSON)]));
  return {
    id: passkey.id.toString('base64url'),
    type: 'public-key',
    response: {
      clientDataJSON: clientDataJSON.toString('base64url'),
      authenticatorData: data.toString('base64url'),
      signature: signature.toString('base64url'),
      userHandle: passkey.userHandle,
    },
  };
}
