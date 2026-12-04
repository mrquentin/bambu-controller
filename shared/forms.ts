/**
 * What the web forms send and the limits both sides enforce: the server
 * validates request bodies against them, the UI gives its inputs the same
 * bounds so the user hears about a problem before submitting.
 */
import type { ChannelType, CostSettings } from './api.ts';
import type { CameraSetting } from './printer.ts';

export const ACCOUNT = {
  username: { minLength: 3, maxLength: 32 },
  password: { minLength: 10, maxLength: 256 },
  email: { maxLength: 254 },
  /** A label the user gives each passkey ("Phone", "YubiKey"…). */
  passkeyName: { maxLength: 64 },
  /** Per account. */
  maxPasskeys: 20,
};

/**
 * Deliberately simple: one @, a dot in the domain, no spaces, quotes, angle
 * brackets or separators (nothing that could alter a mail header).
 */
export const EMAIL_PATTERN = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\].]+(\.[^\s@<>()",;:\\[\].]+)+$/;

/** UI languages emails can be written in. */
export const MAIL_LOCALES = ['en', 'fr'] as const;
export type MailLocale = (typeof MAIL_LOCALES)[number];

/** Invitation and password reset links (see AccountLinkInfo). */
export const ACCOUNT_LINK = {
  note: { maxLength: 64 },
  /** Lifetimes an admin can pick for an invitation, in hours. */
  inviteHours: [1, 24, 72, 168] as const,
  defaultInviteHours: 72,
  resetHours: 24,
};

/** Every API token starts with this, so secret scanners and people can tell what it is. */
export const BEARER_PREFIX = 'bc_';

/** Personal API tokens (see ApiTokenInfo). */
export const API_TOKEN = {
  name: { maxLength: 64 },
  /** Lifetimes a user can pick, in days; no expiry is also allowed. */
  expiryDays: [7, 30, 90, 365] as const,
  defaultExpiryDays: 90,
  /** Per account. */
  maxPerUser: 25,
  prefix: BEARER_PREFIX,
};

export const PRINTER = {
  name: { maxLength: 64 },
  serial: { minLength: 6, maxLength: 32 },
  host: { maxLength: 253 },
  /** Shown on the printer's screen (8 characters on current models). */
  accessCode: { minLength: 4, maxLength: 32 },
};

/** Body of POST /api/printers (add) and PUT /api/printers/:id (edit). */
export interface PrinterRequest {
  name: string;
  model: string;
  serial: string;
  ip: string;
  /** On edit, blank keeps the stored one. */
  accessCode?: string;
  camera?: CameraSetting;
  tlsVerify?: boolean;
  /** Add only: save without checking the connection first (printer offline). */
  skipTest?: boolean;
}

export const PLATE = { min: 1, max: 99 };

/** Body of POST /api/printers/:id/print: start a sliced project from the printer's storage. */
export interface PrintRequest {
  path: string;
  /** Where `path` is: on the printer (default), or in the library (sent to the printer first). */
  source?: 'printer' | 'library';
  plate?: number;
  bedLeveling?: boolean;
  timelapse?: boolean;
  useAms?: boolean;
  flowCali?: boolean;
  vibrationCali?: boolean;
  layerInspect?: boolean;
  /** AMS slot per filament of the project; -1 leaves a filament unmapped. */
  amsMapping?: number[];
}

export const MAX_PATH_LENGTH = 1024;

/** Settings backups (see server/backup.ts). */
export const BACKUP = {
  /** Protects the backup's encryption key: long, since the file may end up anywhere. */
  passphrase: { minLength: 12, maxLength: 256 },
  /** Largest backup file accepted on import. */
  maxFileBytes: 64 * 1024 * 1024,
};

/** One setting of a notification channel; `secret` ones are write-only. */
export interface ChannelField {
  key: string;
  kind: 'url' | 'text' | 'secret';
  required: boolean;
  /** Pre-filled value for a new channel. */
  initial?: string;
  maxLength: number;
  /** Shown in the input (examples, not defaults). */
  placeholder?: string;
}

/** Notification channels (see server/channels.ts). */
export const CHANNEL = {
  name: { maxLength: 64 },
  maxChannels: 20,
  fields: {
    ntfy: [
      { key: 'server', kind: 'url', required: true, initial: 'https://ntfy.sh', maxLength: 512 },
      { key: 'topic', kind: 'text', required: true, maxLength: 64, placeholder: 'my-printers' },
      { key: 'token', kind: 'secret', required: false, maxLength: 256, placeholder: 'tk_…' },
    ],
    gotify: [
      { key: 'server', kind: 'url', required: true, maxLength: 512, placeholder: 'https://gotify.example.com' },
      { key: 'token', kind: 'secret', required: true, maxLength: 256 },
    ],
    discord: [
      { key: 'webhookUrl', kind: 'secret', required: true, maxLength: 512, placeholder: 'https://discord.com/api/webhooks/…' },
    ],
    telegram: [
      { key: 'botToken', kind: 'secret', required: true, maxLength: 128, placeholder: '123456:ABC…' },
      { key: 'chatId', kind: 'text', required: true, maxLength: 64, placeholder: '-1001234567890' },
    ],
    webhook: [
      { key: 'url', kind: 'secret', required: true, maxLength: 1024, placeholder: 'https://example.com/hooks/printers' },
      { key: 'signingSecret', kind: 'secret', required: false, maxLength: 256 },
    ],
  } satisfies Record<ChannelType, readonly ChannelField[]>,
};

/** Filament spools (see server/spools.ts). */
export const SPOOL = {
  name: { maxLength: 64 },
  brand: { maxLength: 64 },
  material: { maxLength: 32 },
  notes: { maxLength: 500 },
  /** Grams. */
  weight: { min: 1, max: 100_000 },
  price: { min: 0, max: 100_000 },
  maxSpools: 1000,
};

export const COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;

/** Materials offered in the spool form (anything else can be typed). */
export const MATERIALS = ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PC', 'PVA', 'PLA-CF', 'PETG-CF', 'PA-CF', 'HIPS'] as const;

/** Cost settings (Settings → Costs). */
export const COSTS = {
  currency: /^[A-Z]{3}$/,
  price: { min: 0, max: 100_000 },
  power: { min: 0, max: 10_000 },
};

const priceOrNull = (v: unknown) =>
  v === null || (typeof v === 'number' && Number.isFinite(v) && v >= COSTS.price.min && v <= COSTS.price.max);

export function validCostSettings(v: unknown): v is CostSettings {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const c = v as Record<string, unknown>;
  return (
    Object.keys(c).every((k) => ['currency', 'filamentPerKg', 'energyPerKwh'].includes(k)) &&
    typeof c.currency === 'string' &&
    COSTS.currency.test(c.currency) &&
    priceOrNull(c.filamentPerKg) &&
    priceOrNull(c.energyPerKwh)
  );
}
