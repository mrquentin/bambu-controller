import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { CHANNEL_TYPES, ROLES, type BackupCounts, type JobStatus } from '../shared/api.ts';
import { BACKUP } from '../shared/forms.ts';
import { CAMERA_SETTINGS } from '../shared/printer.ts';
import { config } from './config.ts';
import { SqliteDatabase } from './database/sqlite.ts';
import type { Param, Queryable } from './database/types.ts';
import { resetIdentities } from './database/copy.ts';
import { db, dbPath } from './db.ts';
import { HttpError } from './http-error.ts';
import { log } from './log.ts';
import { manager } from './manager.ts';
import { LATEST_VERSION, snapshotDatabase } from './migrations.ts';
import { replaceVapidKey, storedVapidJwk } from './push.ts';
import { NO_PASSWORD } from './proxy-auth.ts';
import { decrypt, encrypt, keyedHash } from './secrets.ts';
import { validSetting } from './settings.ts';
import { vapidKeysFromJwk } from './webpush.ts';

/**
 * Settings backups: printers, users (with their passkeys and linked OIDC accounts), API
 * tokens, print history, filament spools, push subscriptions, notification channels and in-app settings in
 * one file, for host moves and APP_SECRET rotation.
 *
 * The file is JSON. A plain-text header says what it is (format version, the
 * database schema version it was taken from, the key derivation parameters);
 * the data itself is one AES-256-GCM ciphertext under a key derived from the
 * admin's passphrase with scrypt. Secrets stored encrypted under APP_SECRET
 * (printer access codes, channel settings, the VAPID key) are decrypted into that payload, so
 * the file restores under any APP_SECRET and is useless without the
 * passphrase. Password hashes and email addresses are inside the ciphertext
 * too. The header is the cipher's additional data: editing it breaks the file.
 *
 * Not included: sessions (a restore signs everyone out), pending invitation
 * and reset links, the security log (it stays with the server it describes),
 * and environment settings (SMTP, APP_SECRET, ...), which live outside the
 * database.
 */

export const BACKUP_FORMAT = 'bambu-controller-backup';
export const BACKUP_FORMAT_VERSION = 1;
/** Oldest schema a backup can come from (the first release with backups). */
export const MIN_BACKUP_SCHEMA = 3;
/** The decompressed payload may not grow past this (gzip bombs). */
const MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;

/** scrypt cost for new backups (64 MiB of memory) and the bounds accepted on import. */
const SCRYPT = { N: 1 << 16, r: 8, p: 1 };
const SCRYPT_LIMITS = { minN: 1 << 14, maxN: 1 << 20, maxR: 16, maxP: 4 };
const SCRYPT_MAXMEM = 1024 * 1024 * 1024 + 1024 * 1024; // the limits' worst case (128·N·r)
const KEY_CHECK_LABEL = 'bambu-controller backup key check';

// ---------------------------------------------------------------- tables

/**
 * The columns a backup carries, per table, as of schema 9. A migration that
 * adds or changes a column must update this list too, and keep backups from
 * older schemas (down to MIN_BACKUP_SCHEMA) restorable: fill the new column's
 * default for them before validating, and a new table sets `since` (test/backup-api.test.ts).
 */
type Kind = 'int' | 'int?' | 'num' | 'num?' | 'str' | 'str?';
interface Column {
  kind: Kind;
  /** Allowed values (strings). */
  values?: readonly string[];
  /** First schema version with this column: older backups restore it as NULL, or as `missing` gives it. */
  since?: number;
  /** The value of a column (`since`) that an older backup doesn't have, from the rest of its row. */
  missing?: (row: Record<string, unknown>) => unknown;
}
interface Table {
  name: string;
  columns: Record<string, Column>;
  /** First schema version with this table: older backups restore it empty. */
  since?: number;
  /** Extra check on a valid row: an error message or null. */
  check?: (row: Record<string, unknown>) => string | null;
}

const JOB_STATUSES: readonly JobStatus[] = ['running', 'paused', 'finished', 'failed', 'interrupted'];
const int: Column = { kind: 'int' };
const intOrNull: Column = { kind: 'int?' };
const str: Column = { kind: 'str' };
const strOrNull: Column = { kind: 'str?' };
const num: Column = { kind: 'num' };

const TABLES = {
  users: {
    name: 'users',
    columns: {
      id: int,
      username: str,
      password_hash: str,
      role: { kind: 'str', values: ROLES },
      email: strOrNull,
      created_at: int,
      // Two-factor key in plain text inside the (encrypted) payload; encrypted
      // again under APP_SECRET on restore. A setup in progress isn't kept.
      totp_secret: { kind: 'str?', since: 5 },
      totp_last_step: { kind: 'int?', since: 5 },
      totp_enabled_at: { kind: 'int?', since: 5 },
      // WebAuthn user handle (random): passkeys store it, so it must not change.
      webauthn_id: { kind: 'str?', since: 6 },
      // Withdrawn by identity-provider groups (auth.ts revokeGroupAccess).
      access_revoked_at: { kind: 'int?', since: 9 },
      // Made by the reverse proxy, which then sets its role from groups; as migration 9 guesses it for older backups.
      proxy_managed: { kind: 'int', since: 9, missing: (row) => (row.password_hash === NO_PASSWORD ? 1 : 0) },
    },
    check: (row) => {
      const hash = String(row.password_hash);
      if (!hash.startsWith('scrypt$') && hash !== NO_PASSWORD) return 'unknown password hash format';
      return (row.totp_secret === null) === (row.totp_enabled_at === null) ? null : 'incomplete two-factor settings';
    },
  },
  printers: {
    name: 'printers',
    columns: {
      id: int,
      name: str,
      model: str,
      serial: str,
      ip: str,
      // Plain text in the (encrypted) payload; encrypted again under APP_SECRET on restore.
      access_code: str,
      camera: { kind: 'str', values: CAMERA_SETTINGS },
      tls_verify: int,
      created_at: int,
      power_w: { kind: 'num?', since: 8 },
    },
  },
  printJobs: {
    name: 'print_jobs',
    columns: {
      id: int,
      printer_id: intOrNull,
      printer_name: str,
      task: strOrNull,
      gcode_file: strOrNull,
      status: { kind: 'str', values: JOB_STATUSES },
      started_at: int,
      ended_at: intOrNull,
      updated_at: int,
      observed_midway: int,
      total_layers: intOrNull,
      last_layer: intOrNull,
      last_percent: intOrNull,
      remaining_minutes: intOrNull,
      print_error: intOrNull,
      paused_ms: int,
      paused_at: intOrNull,
      file_path: { kind: 'str?', since: 8 },
      plate: { kind: 'int?', since: 8 },
      estimated_s: { kind: 'int?', since: 8 },
      used_g: { kind: 'num?', since: 8 },
      filament_cost: { kind: 'num?', since: 8 },
      energy_kwh: { kind: 'num?', since: 8 },
      energy_cost: { kind: 'num?', since: 8 },
      timelapse: { kind: 'str?', since: 8 },
    },
  },
  spools: {
    name: 'spools',
    since: 8,
    columns: {
      id: int,
      name: strOrNull,
      brand: strOrNull,
      material: str,
      color: str,
      weight_g: num,
      remaining_g: num,
      price: { kind: 'num?' },
      printer_id: intOrNull,
      tray: intOrNull,
      tag_uid: strOrNull,
      notes: strOrNull,
      created_at: int,
      last_used_at: intOrNull,
      archived_at: intOrNull,
    },
  },
  jobFilaments: {
    name: 'job_filaments',
    since: 8,
    columns: {
      id: int,
      job_id: int,
      slot: int,
      material: strOrNull,
      color: strOrNull,
      planned_g: num,
      tray: intOrNull,
      spool_id: intOrNull,
      used_g: { kind: 'num?' },
      cost: { kind: 'num?' },
    },
  },
  apiTokens: {
    name: 'api_tokens',
    since: 4,
    columns: {
      id: int,
      user_id: int,
      name: str,
      // SHA-256 of a random token: not tied to APP_SECRET, restores as is.
      token_hash: str,
      hint: str,
      role: { kind: 'str', values: ROLES },
      created_at: int,
      expires_at: intOrNull,
      last_used_at: intOrNull,
      last_used_ip: strOrNull,
    },
    check: (row) => (/^[0-9a-f]{64}$/.test(String(row.token_hash)) ? null : 'bad token hash'),
  },
  recoveryCodes: {
    name: 'recovery_codes',
    since: 5,
    // Keyed hashes under APP_SECRET (secrets.ts keyedHash): they only restore
    // on a server with the same secret (see recoveryKeyId).
    columns: {
      user_id: int,
      code_hash: str,
    },
  },
  passkeys: {
    name: 'passkeys',
    since: 6,
    // Public keys: nothing secret, and not tied to APP_SECRET.
    columns: {
      id: int,
      user_id: int,
      credential_id: str,
      public_key: str,
      algorithm: { kind: 'int' },
      rp_id: str,
      sign_count: int,
      transports: strOrNull,
      backed_up: int,
      name: str,
      created_at: int,
      last_used_at: intOrNull,
    },
    check: (row) => (/^[A-Za-z0-9_-]+$/.test(String(row.credential_id)) ? null : 'bad passkey id'),
  },
  oidcIdentities: {
    name: 'oidc_identities',
    since: 6,
    columns: {
      id: int,
      user_id: int,
      issuer: str,
      subject: str,
      email: strOrNull,
      created_at: int,
      last_used_at: intOrNull,
    },
  },
  appSettings: {
    name: 'app_settings',
    since: 6,
    columns: {
      key: str,
      value: str,
    },
    check: (row) => (validSetting(String(row.key), String(row.value)) ? null : `unknown setting ${String(row.key).slice(0, 40)}`),
  },
  pushSubscriptions: {
    name: 'push_subscriptions',
    columns: {
      id: int,
      user_id: int,
      endpoint: str,
      p256dh: str,
      auth: str,
      user_agent: strOrNull,
      on_started: int,
      on_finished: int,
      on_failed: int,
      on_paused: int,
      on_hms: int,
      created_at: int,
      last_success_at: intOrNull,
    },
    check: (row) => {
      try {
        return new URL(String(row.endpoint)).protocol === 'https:' ? null : 'push endpoint must use https';
      } catch {
        return 'invalid push endpoint';
      }
    },
  },
  notificationChannels: {
    name: 'notification_channels',
    since: 7,
    columns: {
      id: int,
      name: str,
      type: { kind: 'str', values: CHANNEL_TYPES },
      enabled: int,
      // Plain-text JSON inside the (encrypted) payload; encrypted again under APP_SECRET on restore.
      settings: str,
      on_started: int,
      on_finished: int,
      on_failed: int,
      on_paused: int,
      on_hms: int,
      created_at: int,
      last_success_at: intOrNull,
      last_error: strOrNull,
      last_error_at: intOrNull,
    },
    check: (row) => {
      try {
        const settings = JSON.parse(String(row.settings));
        return typeof settings === 'object' && settings !== null && !Array.isArray(settings) ? null : 'invalid channel settings';
      } catch {
        return 'invalid channel settings';
      }
    },
  },
} satisfies Record<string, Table>;

type TableKey = keyof typeof TABLES;
type Row = Record<string, string | number | null>;

interface BackupData {
  users: Row[];
  printers: Row[];
  printJobs: Row[];
  pushSubscriptions: Row[];
  apiTokens: Row[];
  recoveryCodes: Row[];
  passkeys: Row[];
  oidcIdentities: Row[];
  appSettings: Row[];
  notificationChannels: Row[];
  spools: Row[];
  jobFilaments: Row[];
  /**
   * Fingerprint of the key recovery codes are hashed under: when it differs
   * from this server's (another APP_SECRET), the codes can't be checked and are
   * left out of the restore. Null before schema 5.
   */
  recoveryKeyId: string | null;
  /** The push (VAPID) key pair the subscriptions are bound to. */
  vapidKey: crypto.JsonWebKey | null;
}

const TABLE_KEYS = Object.keys(TABLES) as TableKey[];
/** Restore order (foreign keys: users and printers before the rows that point at them). */
const INSERT_ORDER: TableKey[] = [
  'users', 'printers', 'printJobs', 'pushSubscriptions', 'apiTokens', 'recoveryCodes', 'passkeys', 'oidcIdentities', 'appSettings',
  'notificationChannels', 'spools', 'jobFilaments',
];
const MAX_STRING = 64 * 1024;

const countsOf = (data: BackupData): BackupCounts => ({
  users: data.users.length,
  printers: data.printers.length,
  printJobs: data.printJobs.length,
  pushSubscriptions: data.pushSubscriptions.length,
});

// ---------------------------------------------------------------- file format

interface BackupHeader {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  /** Database schema (migrations.ts LATEST_VERSION) of the server that made it. */
  schemaVersion: number;
  appVersion: string;
  createdAt: number;
  compression: 'gzip' | 'none';
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: { name: 'aes-256-gcm'; iv: string };
}

interface BackupFile extends BackupHeader {
  /** Proves the passphrase before decrypting, so a wrong one is told apart from a damaged file. */
  keyCheck: string;
  tag: string;
  payload: string;
}

/** The header in a fixed key order: the cipher's additional authenticated data. */
const headerBytes = (h: BackupHeader) =>
  Buffer.from(
    JSON.stringify([
      h.format,
      h.formatVersion,
      h.schemaVersion,
      h.appVersion,
      h.createdAt,
      h.compression,
      [h.kdf.name, h.kdf.N, h.kdf.r, h.kdf.p, h.kdf.salt],
      [h.cipher.name, h.cipher.iv],
    ]),
  );

function deriveKeys(passphrase: string, kdf: BackupHeader['kdf']): Promise<{ key: Buffer; check: string }> {
  return new Promise((resolve, reject) =>
    crypto.scrypt(
      passphrase.normalize('NFC'),
      Buffer.from(kdf.salt, 'base64'),
      64,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: SCRYPT_MAXMEM },
      (err, derived) => {
        if (err) return reject(err);
        const check = crypto.createHmac('sha256', derived.subarray(32)).update(KEY_CHECK_LABEL).digest('base64');
        resolve({ key: derived.subarray(0, 32), check });
      },
    ),
  );
}

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

export function passphraseProblem(passphrase: string): string | null {
  const { minLength, maxLength } = BACKUP.passphrase;
  if (passphrase.length < minLength) return `The passphrase must be at least ${minLength} characters`;
  if (passphrase.length > maxLength) return `The passphrase is too long (max ${maxLength} characters)`;
  return null;
}

// ---------------------------------------------------------------- export

/** Identifies this server's recovery code key without revealing it. */
const recoveryKeyId = () => keyedHash('backup-recovery-key-id', '');

/** Every table read in one transaction: a consistent snapshot. */
async function readData(): Promise<BackupData> {
  const tables = await db.transaction(async (tx) => {
    // PostgreSQL's default isolation takes a new snapshot per statement.
    if (db.dialect === 'postgres') await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const read = {} as Record<TableKey, Row[]>;
    for (const key of Object.keys(TABLES) as TableKey[]) {
      read[key] = await tx.all<Row>(`SELECT ${Object.keys(TABLES[key].columns).join(', ')} FROM ${TABLES[key].name} ORDER BY 1, 2`);
    }
    return read;
  });
  const select = (key: TableKey) => tables[key];
  const vapidKey = storedVapidJwk();
  return {
    users: select('users').map((u) => ({ ...u, totp_secret: u.totp_secret === null ? null : decrypt(String(u.totp_secret)) })),
    printers: select('printers').map((p) => ({ ...p, access_code: decrypt(String(p.access_code)) })),
    printJobs: select('printJobs'),
    // Subscriptions are bound to the VAPID key: without it they are worthless.
    pushSubscriptions: vapidKey ? select('pushSubscriptions') : [],
    apiTokens: select('apiTokens'),
    recoveryCodes: select('recoveryCodes'),
    passkeys: select('passkeys'),
    oidcIdentities: select('oidcIdentities'),
    appSettings: select('appSettings'),
    notificationChannels: select('notificationChannels').map((c) => ({ ...c, settings: decrypt(String(c.settings)) })),
    spools: select('spools'),
    jobFilaments: select('jobFilaments'),
    recoveryKeyId: recoveryKeyId(),
    vapidKey,
  };
}

/** Make a backup file encrypted under `passphrase`. */
export async function createBackup(passphrase: string, options: { compress?: boolean } = {}) {
  const problem = passphraseProblem(passphrase);
  if (problem) throw new HttpError(400, problem);
  const header: BackupHeader = {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    schemaVersion: LATEST_VERSION,
    appVersion: config.version,
    createdAt: Date.now(),
    compression: options.compress === false ? 'none' : 'gzip',
    kdf: { name: 'scrypt', ...SCRYPT, salt: crypto.randomBytes(16).toString('base64') },
    cipher: { name: 'aes-256-gcm', iv: crypto.randomBytes(12).toString('base64') },
  };
  const { key, check } = await deriveKeys(passphrase, header.kdf);
  // Read after the slow key derivation.
  const data = await readData();
  const json = Buffer.from(JSON.stringify(data));
  const plain = header.compression === 'gzip' ? await gzip(json) : json;
  const cipher = crypto.createCipheriv('aes-256-gcm', key, Buffer.from(header.cipher.iv, 'base64'), { authTagLength: 16 });
  cipher.setAAD(headerBytes(header));
  const payload = Buffer.concat([cipher.update(plain), cipher.final()]);
  const file: BackupFile = { ...header, keyCheck: check, tag: cipher.getAuthTag().toString('base64'), payload: payload.toString('base64') };
  return { body: JSON.stringify(file), counts: countsOf(data), createdAt: header.createdAt };
}

export function backupFileName(createdAt: number) {
  return `bambu-controller-backup-${new Date(createdAt).toISOString().slice(0, 10)}.json`;
}

// ---------------------------------------------------------------- import: validation

/** A backup that can't be restored; the message is shown to the admin as is. */
export class BackupError extends HttpError {
  reason: string;
  constructor(message: string, reason = 'invalid') {
    super(400, message);
    this.reason = reason;
  }
}

const invalid = (detail: string) => new BackupError(`This is not a valid backup file (${detail})`);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function exactKeys(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (!isObject(value)) throw invalid(`${where} must be an object`);
  const extra = Object.keys(value).find((k) => !keys.includes(k));
  if (extra) throw invalid(`unexpected field "${extra}" in ${where}`);
  const missing = keys.find((k) => !(k in value));
  if (missing) throw invalid(`missing field "${missing}" in ${where}`);
  return value;
}

function base64Field(value: unknown, where: string, bytes?: [number, number]): string {
  if (typeof value !== 'string' || !BASE64.test(value) || value.length % 4 !== 0) throw invalid(`${where} must be base64`);
  const length = Buffer.from(value, 'base64').length;
  if (bytes && (length < bytes[0] || length > bytes[1])) throw invalid(`${where} has the wrong length`);
  return value;
}

const safeInt = (v: unknown, min: number, max: number) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;

/** Check the plain-text part; nothing is decrypted yet. */
export function parseBackupFile(raw: Buffer): BackupFile {
  if (raw[0] === 0x1f && raw[1] === 0x8b) {
    try {
      raw = zlib.gunzipSync(raw, { maxOutputLength: MAX_PAYLOAD_BYTES * 2 });
    } catch {
      throw invalid('damaged gzip data');
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw invalid('not JSON');
  }
  if (!isObject(parsed) || parsed.format !== BACKUP_FORMAT) throw invalid('unknown format');
  if (!safeInt(parsed.formatVersion, 1, Number.MAX_SAFE_INTEGER)) throw invalid('bad format version');
  if ((parsed.formatVersion as number) > BACKUP_FORMAT_VERSION) {
    throw new BackupError('This backup was made by a newer version of Bambu Controller: upgrade this server first', 'newer');
  }
  const f = exactKeys(parsed, [
    'format', 'formatVersion', 'schemaVersion', 'appVersion', 'createdAt', 'compression', 'kdf', 'cipher', 'keyCheck', 'tag', 'payload',
  ], 'the file');
  if (!safeInt(f.schemaVersion, 0, Number.MAX_SAFE_INTEGER)) throw invalid('bad schema version');
  const schemaVersion = f.schemaVersion as number;
  if (schemaVersion > LATEST_VERSION) {
    throw new BackupError(
      `This backup comes from a newer database (schema ${schemaVersion}, this server supports up to ${LATEST_VERSION}): upgrade this server first`,
      'newer',
    );
  }
  if (schemaVersion < MIN_BACKUP_SCHEMA) throw invalid(`schema ${schemaVersion} is too old`);
  if (typeof f.appVersion !== 'string' || f.appVersion.length > 64) throw invalid('bad app version');
  if (!safeInt(f.createdAt, 0, 8.64e15)) throw invalid('bad date');
  if (f.compression !== 'gzip' && f.compression !== 'none') throw invalid('unknown compression');

  const kdf = exactKeys(f.kdf, ['name', 'N', 'r', 'p', 'salt'], 'kdf');
  const { minN, maxN, maxR, maxP } = SCRYPT_LIMITS;
  const n = kdf.N as number;
  if (kdf.name !== 'scrypt' || !safeInt(n, minN, maxN) || (n & (n - 1)) !== 0 || !safeInt(kdf.r, 1, maxR) || !safeInt(kdf.p, 1, maxP)) {
    throw invalid('unsupported key derivation');
  }
  const cipher = exactKeys(f.cipher, ['name', 'iv'], 'cipher');
  if (cipher.name !== 'aes-256-gcm') throw invalid('unsupported cipher');

  return {
    format: BACKUP_FORMAT,
    formatVersion: f.formatVersion as number,
    schemaVersion,
    appVersion: f.appVersion,
    createdAt: f.createdAt as number,
    compression: f.compression,
    kdf: { name: 'scrypt', N: n, r: kdf.r as number, p: kdf.p as number, salt: base64Field(kdf.salt, 'kdf.salt', [16, 64]) },
    cipher: { name: 'aes-256-gcm', iv: base64Field(cipher.iv, 'cipher.iv', [12, 12]) },
    keyCheck: base64Field(f.keyCheck, 'keyCheck', [32, 32]),
    tag: base64Field(f.tag, 'tag', [16, 16]),
    payload: base64Field(f.payload, 'payload'),
  };
}

function validRow(table: Table, value: unknown, where: string, schemaVersion: number): Row {
  const present = Object.keys(table.columns).filter((name) => schemaVersion >= (table.columns[name]!.since ?? 0));
  const row = exactKeys(value, present, where);
  for (const [name, column] of Object.entries(table.columns)) {
    if (!present.includes(name)) {
      row[name] = column.missing ? column.missing(row) : null;
      continue;
    }
    const v = row[name];
    const nullable = column.kind.endsWith('?');
    if (v === null && nullable) continue;
    const wrong = column.kind.startsWith('int')
      ? !Number.isSafeInteger(v)
      : column.kind.startsWith('num')
        ? typeof v !== 'number' || !Number.isFinite(v)
        : typeof v !== 'string' || v.length > MAX_STRING;
    if (wrong) {
      throw invalid(`${where}.${name} has the wrong type`);
    }
    if (column.values && !column.values.includes(v as string)) throw invalid(`${where}.${name} has an unknown value`);
  }
  const problem = table.check?.(row);
  if (problem) throw invalid(`${where}: ${problem}`);
  return row as Row;
}

function validData(value: unknown, schemaVersion: number): BackupData {
  // Tables added after the backup's schema are absent from it and restore empty.
  const present = TABLE_KEYS.filter((key) => schemaVersion >= ((TABLES[key] as Table).since ?? 0));
  const hasKeyId = schemaVersion >= (TABLES.recoveryCodes.since ?? 0);
  const data = exactKeys(value, [...present, ...(hasKeyId ? ['recoveryKeyId'] : []), 'vapidKey'], 'the data');
  const out = {} as BackupData;
  for (const key of TABLE_KEYS) {
    if (!present.includes(key)) {
      out[key] = [];
      continue;
    }
    const rows = data[key];
    if (!Array.isArray(rows)) throw invalid(`${key} must be a list`);
    out[key] = rows.map((row, i) => validRow(TABLES[key], row, `${key}[${i}]`, schemaVersion));
  }
  if (hasKeyId && typeof data.recoveryKeyId !== 'string') throw invalid('bad recovery key id');
  out.recoveryKeyId = hasKeyId ? (data.recoveryKeyId as string) : null;
  if (!out.users.some((u) => u.role === 'admin')) throw invalid('it has no administrator account');
  if (data.vapidKey === null) {
    if (out.pushSubscriptions.length) throw invalid('push subscriptions without their key');
    out.vapidKey = null;
  } else {
    if (!isObject(data.vapidKey)) throw invalid('bad push key');
    try {
      vapidKeysFromJwk(data.vapidKey as crypto.JsonWebKey);
    } catch {
      throw invalid('bad push key');
    }
    out.vapidKey = data.vapidKey as crypto.JsonWebKey;
  }
  return out;
}

export interface OpenedBackup {
  data: BackupData;
  createdAt: number;
  schemaVersion: number;
  counts: BackupCounts;
}

/** Check the file and decrypt it with `passphrase`. Changes nothing. */
export async function openBackup(raw: Buffer, passphrase: string): Promise<OpenedBackup> {
  const file = parseBackupFile(raw);
  const { key, check } = await deriveKeys(passphrase, file.kdf);
  if (!crypto.timingSafeEqual(Buffer.from(check, 'base64'), Buffer.from(file.keyCheck, 'base64'))) {
    throw new BackupError('Wrong passphrase for this backup', 'passphrase');
  }
  let plain: Buffer;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.cipher.iv, 'base64'), { authTagLength: 16 });
    decipher.setAAD(headerBytes(file));
    decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
    plain = Buffer.concat([decipher.update(Buffer.from(file.payload, 'base64')), decipher.final()]);
  } catch {
    throw new BackupError('The backup file is damaged or was modified', 'tampered');
  }
  let json: unknown;
  try {
    const bytes = file.compression === 'gzip' ? await gunzip(plain, { maxOutputLength: MAX_PAYLOAD_BYTES }) : plain;
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw invalid('unreadable data');
  }
  const data = validData(json, file.schemaVersion);
  return { data, createdAt: file.createdAt, schemaVersion: file.schemaVersion, counts: countsOf(data) };
}

// ---------------------------------------------------------------- import: restore

async function replaceData(data: BackupData) {
  try {
    await db.transaction((tx) => insertData(tx, data));
  } catch (err) {
    // Constraint failures (duplicate serials, a job pointing at a missing printer...).
    throw invalid(`inconsistent data: ${(err as Error).message}`);
  }
}

async function insertData(tx: Queryable, data: BackupData) {
  {
    // Children first; the audit log is kept (it belongs to this server).
    for (const table of [
      'job_filaments', 'spools', 'notification_channels', 'sessions', 'account_links', 'login_challenges', 'webauthn_challenges', 'oidc_states', 'recovery_codes', 'passkeys',
      'oidc_identities', 'app_settings', 'api_tokens', 'push_subscriptions', 'print_jobs', 'printers', 'users',
    ]) {
      await tx.exec(`DELETE FROM ${table}`);
    }
    // Recovery codes hashed under another APP_SECRET can never match: leave them out.
    const keepCodes = data.recoveryKeyId === recoveryKeyId();
    if (!keepCodes && data.recoveryCodes.length) {
      log.warn('backup restore: recovery codes were made under another APP_SECRET and were not restored');
    }
    for (const key of INSERT_ORDER) {
      if (key === 'recoveryCodes' && !keepCodes) continue;
      const columns = Object.keys(TABLES[key].columns);
      const insert = `INSERT INTO ${TABLES[key].name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
      for (const row of data[key]) {
        const values = columns.map((c) =>
          ((key === 'printers' && c === 'access_code') ||
            (key === 'users' && c === 'totp_secret') ||
            (key === 'notificationChannels' && c === 'settings')) &&
          row[c] !== null
            ? encrypt(String(row[c]))
            : row[c]!,
        );
        await tx.run(insert, ...(values as Param[]));
      }
    }
    // Rows came with their ids: new ones must continue after them.
    await resetIdentities(tx, db.dialect);
  }
}

/**
 * Replace printers, users, history and push subscriptions with the backup's,
 * in one transaction. On SQLite a safety copy of the database is taken first
 * (`bambu-controller.db.bak-restore`); PostgreSQL is the operator's to back
 * up. Every session ends; printers reconnect. Returns the safety copy's file
 * name, or null on PostgreSQL.
 */
export async function restoreBackup(opened: OpenedBackup): Promise<string | null> {
  let safety: string | null = null;
  if (db instanceof SqliteDatabase) {
    try {
      safety = path.basename(snapshotDatabase(db.raw, dbPath, 'bak-restore'));
    } catch (err) {
      throw new HttpError(500, `Could not back up the database before restoring: ${(err as Error).message}`);
    }
  }
  // Stop recording first: open jobs flush their progress to the current rows.
  await manager.shutdown();
  try {
    await replaceData(opened.data);
  } finally {
    try {
      await manager.init();
    } catch (err) {
      log.error({ err }, 'backup restore: could not reconnect the printers');
    }
  }
  if (opened.data.vapidKey) {
    try {
      replaceVapidKey(opened.data.vapidKey);
    } catch (err) {
      // The data is restored; devices will just have to re-enable notifications.
      log.error({ err }, 'backup restore: could not write the push key');
    }
  }
  return safety;
}
