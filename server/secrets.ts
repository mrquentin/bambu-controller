import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';

/**
 * Encryption at rest for printer access codes and two-factor keys (AES-256-GCM).
 *
 * Key source, in order:
 *  1. APP_SECRET env var, or the file named by APP_SECRET_FILE (any string;
 *     hashed to 32 bytes). Recommended: keep it outside the data volume so a
 *     copied database alone is useless.
 *  2. data/secret.key, generated on first start (owner-only permissions).
 */
const PREFIX = 'enc:v1:';

function loadKey(): Buffer {
  if (config.appSecret) {
    return crypto.createHash('sha256').update(config.appSecret).digest();
  }
  const keyFile = path.join(config.dataDir, 'secret.key');
  // Create the key only if it does not exist yet ('wx' fails atomically
  // otherwise), instead of checking first: no race between check and write.
  try {
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const key = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64');
  if (key.length !== 32) throw new Error(`${keyFile} is corrupt (expected 32 bytes, base64)`);
  return key;
}

const key = loadKey();

export function isEncrypted(value: string) {
  return value.startsWith(PREFIX);
}

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export function decrypt(stored: string): string {
  if (!isEncrypted(stored)) return stored;
  const raw = Buffer.from(stored.slice(PREFIX.length), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(raw.subarray(12, 28));
  try {
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(
      'Could not decrypt a stored secret (printer access code or two-factor key) — was APP_SECRET (APP_SECRET_FILE) or secret.key changed?',
    );
  }
}

/**
 * Keyed hash (HMAC-SHA-256 under a subkey derived for `purpose`) for values
 * that are only ever compared, such as 2FA recovery codes: a copy of the
 * database alone isn't enough to brute-force them.
 */
export function keyedHash(purpose: string, value: string): string {
  const subkey = Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), `bambu-controller:${purpose}`, 32));
  return crypto.createHmac('sha256', subkey).update(value).digest('hex');
}
