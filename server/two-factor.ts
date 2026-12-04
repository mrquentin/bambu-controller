import crypto from 'node:crypto';
import { policyCovers, type Role, type SecondFactorMethod, type TwoFactorSetup, type TwoFactorStatus } from '../shared/api.ts';
import { db } from './db.ts';
import { decrypt, encrypt, keyedHash } from './secrets.ts';
import { getSetting } from './settings.ts';
import { matchTotp, newRecoveryCodes, newTotpSecret, normalizeRecoveryCode, otpauthUri, qrSvg } from './totp.ts';
import { passkeyCount } from './webauthn.ts';

/**
 * Two-factor authentication and the sign-in challenges that wait for the
 * second factor once the password was right.
 *
 * Second factors are an authenticator app (TOTP) and passkeys. One-time
 * recovery codes exist while the account has at least one of them: they are
 * created with the first and go with the last.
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

/** The authenticator app (TOTP) is on. */
export function twoFactorEnabled(userId: number): boolean {
  return !!row(userId)?.totp_secret;
}

/** Second factors the account has, for the sign-in's second step. */
export function secondFactorMethods(userId: number): SecondFactorMethod[] {
  const methods: SecondFactorMethod[] = [];
  if (twoFactorEnabled(userId)) methods.push('totp');
  if (passkeyCount(userId) > 0) methods.push('passkey');
  return methods;
}

/** An authenticator app or a passkey: the password alone no longer signs in. */
export const hasSecondFactor = (userId: number) => secondFactorMethods(userId).length > 0;

/** The admin's two-factor policy applies to this role. */
export const twoFactorRequiredFor = (role: Role) => policyCovers(getSetting('require_2fa'), role);

const recoveryCodesLeft = (userId: number) =>
  (db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?').get(userId) as { n: number }).n;

export function twoFactorStatus(userId: number): TwoFactorStatus {
  const r = row(userId);
  const user = db.prepare('SELECT role, password_hash FROM users WHERE id = ?').get(userId) as { role: Role; password_hash: string } | undefined;
  return {
    enabled: !!r?.totp_secret,
    enabledAt: r?.totp_enabled_at ?? null,
    recoveryCodesLeft: recoveryCodesLeft(userId),
    passkeys: passkeyCount(userId),
    required: !!user && twoFactorRequiredFor(user.role),
    password: !!user && user.password_hash.startsWith('scrypt$'),
  };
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
  if (!r) return null;
  const trimmed = code.trim().replace(/\s/g, '');
  if (/^\d{6}$/.test(trimmed)) {
    if (!r.totp_secret) return null;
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

/**
 * After a passkey was added: recovery codes when it is the account's first
 * second factor (shown once), else null.
 */
export function recoveryCodesForFirstPasskey(userId: number): string[] | null {
  if (twoFactorEnabled(userId) || passkeyCount(userId) !== 1) return null;
  return transaction(() => storeRecoveryCodes(userId));
}

/** Without any second factor left, recovery codes and waiting sign-ins go too. */
function dropLeftoversWithoutFactor(userId: number) {
  if (hasSecondFactor(userId)) return;
  db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM login_challenges WHERE user_id = ?').run(userId);
}

/** Turn the authenticator app off: its key and pending key go; recovery codes too unless passkeys remain. */
export function disableTwoFactor(userId: number) {
  transaction(() => {
    db.prepare(
      'UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_last_step = NULL, totp_enabled_at = NULL WHERE id = ?',
    ).run(userId);
    dropLeftoversWithoutFactor(userId);
  });
}

/** After removing a passkey. */
export function passkeyRemoved(userId: number) {
  transaction(() => dropLeftoversWithoutFactor(userId));
}

/** Admin reset (lost phone and security key): authenticator app, passkeys, recovery codes and waiting sign-ins all go. */
export function resetTwoFactor(userId: number) {
  transaction(() => {
    db.prepare('DELETE FROM passkeys WHERE user_id = ?').run(userId);
    db.prepare(
      'UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_last_step = NULL, totp_enabled_at = NULL WHERE id = ?',
    ).run(userId);
    dropLeftoversWithoutFactor(userId);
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
