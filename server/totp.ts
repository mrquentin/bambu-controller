import crypto from 'node:crypto';
import { renderSVG } from 'uqr';

/**
 * Time-based one-time passwords (RFC 6238, on top of HOTP, RFC 4226), as
 * authenticator apps expect them: SHA-1, 6 digits, 30-second steps.
 */
export const TOTP = { digits: 6, periodSeconds: 30, secretBytes: 20, issuer: 'Bambu Controller' };

/** Steps accepted on each side of the current one (clock drift, slow typing). */
const WINDOW = 1;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 without padding (what otpauth:// URIs carry). */
export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error('Invalid base32');
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** HOTP value (RFC 4226 §5.3, dynamic truncation) for a counter. */
export function hotp(key: Buffer, counter: number, digits = TOTP.digits, algorithm: 'sha1' | 'sha256' | 'sha512' = 'sha1'): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, key).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** Time step (counter) for a moment, in epoch milliseconds. */
export const timeStep = (nowMs: number) => Math.floor(nowMs / 1000 / TOTP.periodSeconds);

export function newTotpSecret(): string {
  return base32Encode(crypto.randomBytes(TOTP.secretBytes));
}

/**
 * The time step `code` belongs to, within ±1 step of now, or null. Steps up
 * to `lastUsedStep` are refused: a code works once (no replay), and nothing
 * older than the last accepted one either.
 */
export function matchTotp(secret: string, code: string, nowMs: number, lastUsedStep: number | null = null): number | null {
  if (!new RegExp(`^\\d{${TOTP.digits}}$`).test(code)) return null;
  const key = base32Decode(secret);
  const current = timeStep(nowMs);
  const given = Buffer.from(code);
  let matched: number | null = null;
  // Every candidate is computed and compared, so the timing doesn't tell which one matched.
  for (let step = current - WINDOW; step <= current + WINDOW; step++) {
    const ok = crypto.timingSafeEqual(Buffer.from(hotp(key, step)), given);
    if (ok && matched === null && (lastUsedStep === null || step > lastUsedStep)) matched = step;
  }
  return matched;
}

/** otpauth:// URI for authenticator apps (Key Uri Format). */
export function otpauthUri(secret: string, account: string): string {
  const label = `${encodeURIComponent(TOTP.issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret,
    issuer: TOTP.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP.digits),
    period: String(TOTP.periodSeconds),
  });
  return `otpauth://totp/${label}?${params.toString().replace(/\+/g, '%20')}`;
}

/** The URI as a QR code, an SVG image (black on white, which every scanner reads). */
export function qrSvg(text: string): string {
  return renderSVG(text, { ecc: 'M', border: 2, pixelSize: 6 });
}

// ---------------------------------------------------------------- recovery codes

/** Unambiguous characters only (no 0/O, 1/I/L). */
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_LENGTH = 12;

/** 12 characters (about 59 bits), shown as xxxx-xxxx-xxxx. */
export function newRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    let code = '';
    for (let i = 0; i < RECOVERY_CODE_LENGTH; i++) code += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
    return code.match(/.{4}/g)!.join('-');
  });
}

/** What is hashed and compared: case, spaces and dashes don't matter. */
export function normalizeRecoveryCode(code: string): string | null {
  const clean = code.toUpperCase().replace(/[\s-]/g, '');
  return clean.length === RECOVERY_CODE_LENGTH && [...clean].every((c) => RECOVERY_ALPHABET.includes(c)) ? clean : null;
}
