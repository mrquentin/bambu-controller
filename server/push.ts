import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PUSH_EVENTS, type PushDevice, type PushEventKind, type PushPreferences } from '../shared/api.ts';
import { config } from './config.ts';
import type { Queryable } from './database/types.ts';
import { db } from './db.ts';
import { HttpError } from './http-error.ts';
import { log } from './log.ts';
import { checkPushEndpoint } from './net-policy.ts';
import { decrypt, encrypt } from './secrets.ts';
import {
  encryptPayload,
  fromB64url,
  generateVapidJwk,
  isP256PublicKey,
  vapidAuthorization,
  vapidKeysFromJwk,
  type VapidKeys,
} from './webpush.ts';

/**
 * Browser push notifications for print-job events. Every subscribed device
 * (browser or installed PWA) gets the events it opted into; the payload is
 * end-to-end encrypted for the browser and relayed by its vendor's push
 * service (FCM, Mozilla autopush, Apple, WNS), so the server needs outbound
 * HTTPS to that service.
 */

/** Per-user cap on subscribed devices. */
const MAX_SUBSCRIPTIONS_PER_USER = 20;

interface PushSubscriptionRow {
  id: number;
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  on_started: number;
  on_finished: number;
  on_failed: number;
  on_paused: number;
  on_hms: number;
  created_at: number;
  last_success_at: number | null;
}

export interface PushMessage {
  title: string;
  body: string;
  /** Notification tag: a newer notification with the same tag replaces the old one. */
  tag: string;
  url: string;
  urgency: 'normal' | 'high';
  /** Push-service collapse key: an undelivered message is replaced by a newer one. */
  topic?: string;
  /** Seconds the push service keeps an undelivered message. */
  ttl: number;
}

export type DeliveryResult = 'sent' | 'gone' | 'failed';

// ---------------------------------------------------------------- VAPID keys

let vapidKeys: VapidKeys | null = null;

/**
 * The VAPID key pair is generated on first use and stored in the data
 * directory, encrypted with the app secret (owner-only permissions). If it
 * can't be decrypted any more (APP_SECRET changed) a new pair is generated;
 * existing subscriptions are bound to the old key and are dropped.
 */
export function getVapidKeys(): VapidKeys {
  if (vapidKeys) return vapidKeys;
  const file = vapidFile();
  let stored: string | null = null;
  try {
    stored = fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (stored !== null) {
    try {
      vapidKeys = vapidKeysFromJwk(JSON.parse(decrypt(stored)));
      return vapidKeys;
    } catch {
      log.warn('Push: vapid.key is unreadable (APP_SECRET changed?); generating a new key. Devices must re-enable notifications.');
      // Not awaited (this runs synchronously); the old subscriptions are useless either way.
      db.run('DELETE FROM push_subscriptions').catch((err) => log.error({ err: (err as Error).message }, 'Push: could not drop old subscriptions'));
      fs.rmSync(file, { force: true });
    }
  }
  const jwk = generateVapidJwk();
  fs.writeFileSync(file, encrypt(JSON.stringify(jwk)), { mode: 0o600, flag: 'wx' });
  vapidKeys = vapidKeysFromJwk(jwk);
  return vapidKeys;
}

const vapidFile = () => path.join(config.dataDir, 'vapid.key');

/** The stored VAPID key pair (for backups), or null when there is none or it can't be decrypted. */
export function storedVapidJwk(): crypto.JsonWebKey | null {
  try {
    const jwk = JSON.parse(decrypt(fs.readFileSync(vapidFile(), 'utf8').trim())) as crypto.JsonWebKey;
    vapidKeysFromJwk(jwk);
    return jwk;
  } catch {
    return null;
  }
}

/**
 * Replace the VAPID key pair (restoring a backup), encrypted with the current
 * app secret. Written to a temporary file then renamed, so a crash never
 * leaves a half-written key.
 */
export function replaceVapidKey(jwk: crypto.JsonWebKey) {
  vapidKeysFromJwk(jwk);
  const file = vapidFile();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, encrypt(JSON.stringify(jwk)), { mode: 0o600 });
  fs.renameSync(tmp, file);
  vapidKeys = null;
}

// ---------------------------------------------------------------- subscriptions

const column = (kind: PushEventKind) => `on_${kind}` as const;

function preferencesOf(row: PushSubscriptionRow): PushPreferences {
  return Object.fromEntries(PUSH_EVENTS.map((k) => [k, row[column(k)] === 1])) as PushPreferences;
}

/** Hash of the endpoint so the browser can recognize its own subscription without the server echoing the URL. */
export const endpointFingerprint = (endpoint: string) => crypto.createHash('sha256').update(endpoint).digest('hex');

function publicView(row: PushSubscriptionRow): PushDevice {
  return {
    id: row.id,
    fingerprint: endpointFingerprint(row.endpoint),
    service: new URL(row.endpoint).hostname,
    userAgent: row.user_agent,
    createdAt: row.created_at,
    lastSuccessAt: row.last_success_at,
    preferences: preferencesOf(row),
  };
}

interface SubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** The browser's `PushSubscription.toJSON()`. */
export interface BrowserSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Validate a browser `PushSubscription.toJSON()`; returns an error message or the input. */
export async function parseSubscription(subscription: BrowserSubscription): Promise<SubscriptionInput | string> {
  const { endpoint, keys: { p256dh, auth } } = subscription;
  if (!/^[\w-]{80,100}$/.test(p256dh) || !isP256PublicKey(fromB64url(p256dh))) return 'Invalid push subscription key';
  if (!/^[\w-]{16,30}$/.test(auth) || fromB64url(auth).length !== 16) return 'Invalid push subscription secret';
  const problem = await checkPushEndpoint(endpoint);
  return problem ?? { endpoint, p256dh, auth };
}

export async function listSubscriptions(userId: number): Promise<PushDevice[]> {
  return (await db.all<PushSubscriptionRow>('SELECT * FROM push_subscriptions WHERE user_id = ? ORDER BY created_at', userId)).map(publicView);
}

function ownSubscription(userId: number, id: number) {
  return db.get<PushSubscriptionRow>('SELECT * FROM push_subscriptions WHERE id = ? AND user_id = ?', id, userId);
}

/**
 * Create or refresh the subscription for `endpoint`, bound to `userId`.
 * `replaces` is the previous endpoint of the same device when the browser
 * rotated its subscription: its preferences carry over and the old row goes.
 */
export async function saveSubscription(
  userId: number,
  input: SubscriptionInput,
  userAgent: string | null,
  replaces?: string,
): Promise<PushDevice> {
  const ua = userAgent ? userAgent.slice(0, 300) : null;
  const row = await db.transaction(async (tx) => {
    const existing = await tx.get('SELECT id FROM push_subscriptions WHERE endpoint = ?', input.endpoint);
    const old = replaces ? await tx.get<PushSubscriptionRow>('SELECT * FROM push_subscriptions WHERE endpoint = ? AND user_id = ?', replaces, userId) : undefined;
    const count = (await tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', userId))!.n;
    if (!existing && !old && count >= MAX_SUBSCRIPTIONS_PER_USER) {
      throw new HttpError(400, `At most ${MAX_SUBSCRIPTIONS_PER_USER} devices per user; remove one first`);
    }
    await tx.run(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent`,
      userId,
      input.endpoint,
      input.p256dh,
      input.auth,
      ua,
      Date.now(),
    );
    if (old && old.endpoint !== input.endpoint) {
      await setPreferencesWhere(tx, 'endpoint = ?', [input.endpoint], preferencesOf(old));
      await tx.run('DELETE FROM push_subscriptions WHERE id = ?', old.id);
    }
    return (await tx.get<PushSubscriptionRow>('SELECT * FROM push_subscriptions WHERE endpoint = ?', input.endpoint))!;
  });
  return publicView(row);
}

async function setPreferencesWhere(q: Queryable, where: string, params: (string | number)[], prefs: Partial<PushPreferences>) {
  const entries = Object.entries(prefs) as [PushEventKind, boolean][];
  if (!entries.length) return;
  // Column names come from the fixed PUSH_EVENTS list, never from input.
  const sets = entries.map(([k]) => `${column(k)} = ?`).join(', ');
  await q.run(`UPDATE push_subscriptions SET ${sets} WHERE ${where}`, ...entries.map(([, v]) => (v ? 1 : 0)), ...params);
}

export async function updatePreferences(userId: number, id: number, prefs: Partial<PushPreferences>): Promise<PushDevice | null> {
  if (!(await ownSubscription(userId, id))) return null;
  await setPreferencesWhere(db, 'id = ?', [id], prefs);
  const row = await ownSubscription(userId, id);
  return row ? publicView(row) : null;
}

/** Returns the deleted subscription (for the audit log), or null when it isn't the user's. */
export async function deleteSubscription(userId: number, id: number): Promise<PushDevice | null> {
  const row = await db.get<PushSubscriptionRow>('DELETE FROM push_subscriptions WHERE id = ? AND user_id = ? RETURNING *', id, userId);
  return row ? publicView(row) : null;
}

function subscriptionsFor(kind: PushEventKind): Promise<PushSubscriptionRow[]> {
  return db.all<PushSubscriptionRow>(`SELECT * FROM push_subscriptions WHERE ${column(kind)} = 1`);
}

// ---------------------------------------------------------------- delivery

const hostOf = (endpoint: string) => {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return '?';
  }
};

/**
 * Encrypt and POST one message. Never throws. Subscriptions the push service
 * reports as gone (404/410) are deleted. Logs carry only the service host:
 * the endpoint URL itself is a bearer capability.
 */
export async function deliver(row: PushSubscriptionRow, message: PushMessage): Promise<DeliveryResult> {
  const host = hostOf(row.endpoint);
  try {
    // Checked again at send time: DNS may have changed since the subscription was stored.
    const problem = await checkPushEndpoint(row.endpoint);
    if (problem) {
      log.warn({ push: { host, subscription: row.id } }, `push refused: ${problem}`);
      return 'failed';
    }
    const payload = JSON.stringify({ title: message.title, body: message.body, tag: message.tag, url: message.url, at: Date.now() });
    const body = encryptPayload(Buffer.from(payload), fromB64url(row.p256dh), fromB64url(row.auth));
    const res = await fetch(row.endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: vapidAuthorization(row.endpoint, getVapidKeys(), config.vapidSubject),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(message.ttl),
        Urgency: message.urgency,
        ...(message.topic ? { Topic: message.topic } : {}),
      },
      body: new Uint8Array(body),
    });
    await res.body?.cancel().catch(() => {});
    if (res.status >= 200 && res.status < 300) {
      await db.run('UPDATE push_subscriptions SET last_success_at = ? WHERE id = ?', Date.now(), row.id);
      return 'sent';
    }
    if (res.status === 404 || res.status === 410) {
      await db.run('DELETE FROM push_subscriptions WHERE id = ?', row.id);
      log.info({ push: { host, subscription: row.id, status: res.status } }, 'push subscription expired, removed');
      return 'gone';
    }
    log.warn({ push: { host, subscription: row.id, status: res.status } }, 'push delivery failed');
    return 'failed';
  } catch (err) {
    log.warn({ push: { host, subscription: row.id, error: (err as Error).message } }, 'push delivery failed');
    return 'failed';
  }
}

export async function sendTest(userId: number, id: number): Promise<DeliveryResult | null> {
  const row = await ownSubscription(userId, id);
  if (!row) return null;
  return deliver(row, {
    title: 'Bambu Controller',
    body: 'Test notification: notifications work on this device.',
    tag: 'test',
    url: '/#/settings',
    urgency: 'normal',
    ttl: 300,
  });
}

// ---------------------------------------------------------------- fan-out

/** Send a printer event's message to every subscription that wants it. Never throws. */
export async function pushToSubscribers(message: PushMessage & { kind: PushEventKind }): Promise<void> {
  let rows: PushSubscriptionRow[];
  try {
    rows = await subscriptionsFor(message.kind);
  } catch (err) {
    log.error({ err: (err as Error).message }, 'push: could not read the subscriptions');
    return;
  }
  await Promise.all(rows.map((row) => deliver(row, message)));
}
