import crypto from 'node:crypto';
import { policyCovers, type Role, type SecondFactorMethod, type TwoFactorSetup, type TwoFactorStatus } from '../shared/api.ts';
import type { Queryable } from './database/types.ts';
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

const row = (userId: number, q: Queryable = db) =>
  q.get<TwoFactorRow>('SELECT totp_secret, totp_pending_secret, totp_last_step, totp_enabled_at FROM users WHERE id = ?', userId);

const recoveryHash = (normalized: string) => keyedHash('recovery-code', normalized);

/** The authenticator app (TOTP) is on. */
export async function twoFactorEnabled(userId: number, q: Queryable = db): Promise<boolean> {
  return !!(await row(userId, q))?.totp_secret;
}

/** Second factors the account has, for the sign-in's second step. */
export async function secondFactorMethods(userId: number, q: Queryable = db): Promise<SecondFactorMethod[]> {
  const methods: SecondFactorMethod[] = [];
  if (await twoFactorEnabled(userId, q)) methods.push('totp');
  if ((await passkeyCount(userId, q)) > 0) methods.push('passkey');
  return methods;
}

/** An authenticator app or a passkey: the password alone no longer signs in. */
export const hasSecondFactor = async (userId: number, q: Queryable = db) => (await secondFactorMethods(userId, q)).length > 0;

/** The admin's two-factor policy, as a check per role (one read for many users). */
export async function twoFactorPolicy(): Promise<(role: Role) => boolean> {
  const policy = await getSetting('require_2fa');
  return (role) => policyCovers(policy, role);
}

/** The admin's two-factor policy applies to this role. */
export const twoFactorRequiredFor = async (role: Role) => (await twoFactorPolicy())(role);

const recoveryCodesLeft = async (userId: number) =>
  (await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?', userId))!.n;

export async function twoFactorStatus(userId: number): Promise<TwoFactorStatus> {
  const r = await row(userId);
  const user = await db.get<{ role: Role; password_hash: string }>('SELECT role, password_hash FROM users WHERE id = ?', userId);
  return {
    enabled: !!r?.totp_secret,
    enabledAt: r?.totp_enabled_at ?? null,
    recoveryCodesLeft: await recoveryCodesLeft(userId),
    passkeys: await passkeyCount(userId),
    required: !!user && (await twoFactorRequiredFor(user.role)),
    password: !!user && user.password_hash.startsWith('scrypt$'),
  };
}

/** A new key, kept aside until a code from it confirms the authenticator app has it. */
export async function startTotpSetup(userId: number, account: string): Promise<TwoFactorSetup> {
  const secret = newTotpSecret();
  await db.run('UPDATE users SET totp_pending_secret = ? WHERE id = ?', encrypt(secret), userId);
  const uri = otpauthUri(secret, account);
  return { secret, uri, qrSvg: qrSvg(uri) };
}

async function storeRecoveryCodes(userId: number, tx: Queryable): Promise<string[]> {
  const codes = newRecoveryCodes();
  await tx.run('DELETE FROM recovery_codes WHERE user_id = ?', userId);
  for (const code of codes) await tx.run('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)', userId, recoveryHash(normalizeRecoveryCode(code)!));
  return codes;
}

/**
 * Turn 2FA on when `code` comes from the pending key. Returns the new recovery
 * codes (shown once), or null for a wrong code or no pending key.
 */
export async function confirmTotpSetup(userId: number, code: string, now = Date.now()): Promise<string[] | null> {
  const pending = (await row(userId))?.totp_pending_secret;
  if (!pending) return null;
  const step = matchTotp(decrypt(pending), code, now);
  if (step === null) return null;
  return db.transaction(async (tx) => {
    // Conditional on the same pending key: a concurrent new setup wins.
    const changed = await tx.run(
      `UPDATE users SET totp_secret = totp_pending_secret, totp_pending_secret = NULL, totp_last_step = ?, totp_enabled_at = ?
       WHERE id = ? AND totp_pending_secret = ?`,
      step,
      now,
      userId,
      pending,
    );
    if (!changed) return null;
    return storeRecoveryCodes(userId, tx);
  });
}

export type SecondFactor = 'totp' | 'recovery';

/**
 * Check a code from the authenticator app or a recovery code, and use it up:
 * an accepted TOTP code (and any older one) is refused afterwards, a recovery
 * code is deleted. Both are single statements, so two concurrent requests
 * with the same code can't both pass.
 */
export async function useSecondFactor(userId: number, code: string, now = Date.now()): Promise<SecondFactor | null> {
  const r = await row(userId);
  if (!r) return null;
  const trimmed = code.trim().replace(/\s/g, '');
  if (/^\d{6}$/.test(trimmed)) {
    if (!r.totp_secret) return null;
    const step = matchTotp(decrypt(r.totp_secret), trimmed, now, r.totp_last_step);
    if (step === null) return null;
    const changed = await db.run('UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)', step, userId, step);
    return changed ? 'totp' : null;
  }
  const normalized = normalizeRecoveryCode(trimmed);
  if (!normalized) return null;
  const changed = await db.run('DELETE FROM recovery_codes WHERE user_id = ? AND code_hash = ?', userId, recoveryHash(normalized));
  return changed ? 'recovery' : null;
}

/** New recovery codes; the previous ones stop working. */
export async function regenerateRecoveryCodes(userId: number): Promise<string[]> {
  return db.transaction((tx) => storeRecoveryCodes(userId, tx));
}

/**
 * After a passkey was added: recovery codes when it is the account's first
 * second factor (shown once), else null.
 */
export async function recoveryCodesForFirstPasskey(userId: number): Promise<string[] | null> {
  return db.transaction(async (tx) => {
    if ((await twoFactorEnabled(userId, tx)) || (await passkeyCount(userId, tx)) !== 1) return null;
    return storeRecoveryCodes(userId, tx);
  });
}

/** Without any second factor left, recovery codes and waiting sign-ins go too. */
async function dropLeftoversWithoutFactor(userId: number, tx: Queryable) {
  if (await hasSecondFactor(userId, tx)) return;
  await tx.run('DELETE FROM recovery_codes WHERE user_id = ?', userId);
  await tx.run('DELETE FROM login_challenges WHERE user_id = ?', userId);
}

/** Turn the authenticator app off: its key and pending key go; recovery codes too unless passkeys remain. */
export async function disableTwoFactor(userId: number) {
  await db.transaction(async (tx) => {
    await tx.run('UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_last_step = NULL, totp_enabled_at = NULL WHERE id = ?', userId);
    await dropLeftoversWithoutFactor(userId, tx);
  });
}

/**
 * After removing a passkey. The account's other sessions are signed out: one of
 * them may have been signed in with that passkey (sessions don't record which),
 * and a removed passkey must stop giving access. The session that removed it
 * (`keepSessionToken`, its cookie) stays.
 */
export async function passkeyRemoved(userId: number, keepSessionToken: string | undefined) {
  await db.transaction(async (tx) => {
    await dropLeftoversWithoutFactor(userId, tx);
    if (keepSessionToken) await tx.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', userId, sha256(keepSessionToken));
    else await tx.run('DELETE FROM sessions WHERE user_id = ?', userId);
  });
}

/**
 * Admin reset (lost phone and security key): authenticator app, passkeys,
 * recovery codes and waiting sign-ins all go, and so do the account's
 * sessions, which a lost device may still hold.
 */
export async function resetTwoFactor(userId: number) {
  await db.transaction(async (tx) => {
    await tx.run('DELETE FROM sessions WHERE user_id = ?', userId);
    await tx.run('DELETE FROM passkeys WHERE user_id = ?', userId);
    await tx.run('UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_last_step = NULL, totp_enabled_at = NULL WHERE id = ?', userId);
    await dropLeftoversWithoutFactor(userId, tx);
  });
}

// ---------------------------------------------------------------- sign-in challenges

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

export async function createLoginChallenge(userId: number, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now + CHALLENGE_TTL_MS;
  await db.run('INSERT INTO login_challenges (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', sha256(token), userId, now, expiresAt);
  return { token, expiresAt };
}

/** A challenge that can still be answered. */
export async function findLoginChallenge(token: string): Promise<{ tokenHash: string; userId: number } | null> {
  if (!token || token.length > 100) return null;
  const found = await db.get<{ token_hash: string; user_id: number }>(
    'SELECT token_hash, user_id FROM login_challenges WHERE token_hash = ? AND expires_at > ? AND attempts < ?',
    sha256(token),
    Date.now(),
    CHALLENGE_MAX_ATTEMPTS,
  );
  return found ? { tokenHash: found.token_hash, userId: found.user_id } : null;
}

/** Count a wrong code; returns how many attempts are left (the challenge is dropped at 0). */
export async function recordChallengeFailure(tokenHash: string): Promise<number> {
  const r = await db.get<{ attempts: number }>('UPDATE login_challenges SET attempts = attempts + 1 WHERE token_hash = ? RETURNING attempts', tokenHash);
  const left = Math.max(0, CHALLENGE_MAX_ATTEMPTS - (r?.attempts ?? CHALLENGE_MAX_ATTEMPTS));
  if (left === 0) await consumeLoginChallenge(tokenHash);
  return left;
}

/** True for exactly one caller. */
export async function consumeLoginChallenge(tokenHash: string): Promise<boolean> {
  return (await db.run('DELETE FROM login_challenges WHERE token_hash = ?', tokenHash)) > 0;
}

export async function pruneLoginChallenges() {
  await db.run('DELETE FROM login_challenges WHERE expires_at < ?', Date.now());
}
