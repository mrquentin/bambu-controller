import crypto from 'node:crypto';
import type { TwoFactorSetup, TwoFactorStatus } from '../shared/api.ts';
import { db } from './db.ts';
import { decrypt, encrypt, keyedHash } from './secrets.ts';
import { matchTotp, newRecoveryCodes, newTotpSecret, normalizeRecoveryCode, otpauthUri, qrSvg } from './totp.ts';

/**
 * Two-factor authentication (TOTP + one-time recovery codes) and the sign-in
 * challenges that wait for the second factor once the password was right.
 */

/** Time to enter the code after the password. */
export const CHALLENGE_TTL_MS = 5 * 60_000;
/** Wrong codes allowed per challenge; then the password has to be entered again. */
export const CHALLENGE_MAX_ATTEMPTS = 5;

interface TwoFactorRow {
  totp_secret: string | null;
  totp_pending_secret: string | null;
  totp_last_step: number | null;
  totp_enabled_at: number | null;
}

const row = (userId: number) =>
  db
    .prepare('SELECT totp_secret, totp_pending_secret, totp_last_step, totp_enabled_at FROM users WHERE id = ?')
    .get(userId) as TwoFactorRow | undefined;

const recoveryHash = (normalized: string) => keyedHash('recovery-code', normalized);

export function twoFactorEnabled(userId: number): boolean {
  return !!row(userId)?.totp_secret;
}

export function twoFactorStatus(userId: number): TwoFactorStatus {
  const r = row(userId);
  const left = (db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?').get(userId) as { n: number }).n;
  return { enabled: !!r?.totp_secret, enabledAt: r?.totp_enabled_at ?? null, recoveryCodesLeft: left };
}

/** A new key, kept aside until a code from it confirms the authenticator app has it. */
export function startTotpSetup(userId: number, account: string): TwoFactorSetup {
  const secret = newTotpSecret();
  db.prepare('UPDATE users SET totp_pending_secret = ? WHERE id = ?').run(encrypt(secret), userId);
  const uri = otpauthUri(secret, account);
  return { secret, uri, qrSvg: qrSvg(uri) };
}

function storeRecoveryCodes(userId: number): string[] {
  const codes = newRecoveryCodes();
  db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
  const insert = db.prepare('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)');
  for (const code of codes) insert.run(userId, recoveryHash(normalizeRecoveryCode(code)!));
  return codes;
}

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

/**
 * Turn 2FA on when `code` comes from the pending key. Returns the new recovery
 * codes (shown once), or null for a wrong code or no pending key.
 */
export function confirmTotpSetup(userId: number, code: string, now = Date.now()): string[] | null {
  const pending = row(userId)?.totp_pending_secret;
  if (!pending) return null;
  const step = matchTotp(decrypt(pending), code, now);
  if (step === null) return null;
  return transaction(() => {
    // Conditional on the same pending key: a concurrent new setup wins.
    const result = db
      .prepare(
        `UPDATE users SET totp_secret = totp_pending_secret, totp_pending_secret = NULL, totp_last_step = ?, totp_enabled_at = ?
         WHERE id = ? AND totp_pending_secret = ?`,
      )
      .run(step, now, userId, pending);
    if (!Number(result.changes)) return null;
    return storeRecoveryCodes(userId);
  });
}

export type SecondFactor = 'totp' | 'recovery';

/**
 * Check a code from the authenticator app or a recovery code, and use it up:
 * an accepted TOTP code (and any older one) is refused afterwards, a recovery
 * code is deleted. Both are single statements, so two concurrent requests
 * with the same code can't both pass.
 */
export function useSecondFactor(userId: number, code: string, now = Date.now()): SecondFactor | null {
  const r = row(userId);
  if (!r?.totp_secret) return null;
  const trimmed = code.trim().replace(/\s/g, '');
  if (/^\d{6}$/.test(trimmed)) {
    const step = matchTotp(decrypt(r.totp_secret), trimmed, now, r.totp_last_step);
    if (step === null) return null;
    const result = db
      .prepare('UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)')
      .run(step, userId, step);
    return Number(result.changes) ? 'totp' : null;
  }
  const normalized = normalizeRecoveryCode(trimmed);
  if (!normalized) return null;
  const result = db.prepare('DELETE FROM recovery_codes WHERE user_id = ? AND code_hash = ?').run(userId, recoveryHash(normalized));
  return Number(result.changes) ? 'recovery' : null;
}

/** New recovery codes; the previous ones stop working. */
export function regenerateRecoveryCodes(userId: number): string[] {
  return transaction(() => storeRecoveryCodes(userId));
}

/** Turn 2FA off (user or admin reset): key, pending key, recovery codes and waiting sign-ins go. */
export function disableTwoFactor(userId: number) {
  transaction(() => {
    db.prepare(
      'UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_last_step = NULL, totp_enabled_at = NULL WHERE id = ?',
    ).run(userId);
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM login_challenges WHERE user_id = ?').run(userId);
  });
}

// ---------------------------------------------------------------- sign-in challenges

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

export function createLoginChallenge(userId: number, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now + CHALLENGE_TTL_MS;
  db.prepare('INSERT INTO login_challenges (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    userId,
    now,
    expiresAt,
  );
  return { token, expiresAt };
}

/** A challenge that can still be answered. */
export function findLoginChallenge(token: string): { tokenHash: string; userId: number } | null {
  if (!token || token.length > 100) return null;
  const found = db
    .prepare('SELECT token_hash, user_id FROM login_challenges WHERE token_hash = ? AND expires_at > ? AND attempts < ?')
    .get(sha256(token), Date.now(), CHALLENGE_MAX_ATTEMPTS) as { token_hash: string; user_id: number } | undefined;
  return found ? { tokenHash: found.token_hash, userId: found.user_id } : null;
}

/** Count a wrong code; returns how many attempts are left (the challenge is dropped at 0). */
export function recordChallengeFailure(tokenHash: string): number {
  db.prepare('UPDATE login_challenges SET attempts = attempts + 1 WHERE token_hash = ?').run(tokenHash);
  const r = db.prepare('SELECT attempts FROM login_challenges WHERE token_hash = ?').get(tokenHash) as { attempts: number } | undefined;
  const left = Math.max(0, CHALLENGE_MAX_ATTEMPTS - (r?.attempts ?? CHALLENGE_MAX_ATTEMPTS));
  if (left === 0) consumeLoginChallenge(tokenHash);
  return left;
}

/** True for exactly one caller. */
export function consumeLoginChallenge(tokenHash: string): boolean {
  return Number(db.prepare('DELETE FROM login_challenges WHERE token_hash = ?').run(tokenHash).changes) > 0;
}

export function pruneLoginChallenges() {
  db.prepare('DELETE FROM login_challenges WHERE expires_at < ?').run(Date.now());
}
