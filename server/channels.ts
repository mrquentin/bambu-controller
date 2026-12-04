import crypto from 'node:crypto';
import {
  CHANNEL_TYPES,
  PUSH_EVENTS,
  type ChannelType,
  type NotificationChannel,
  type NotificationChannelRequest,
  type PushEventKind,
  type PushPreferences,
} from '../shared/api.ts';
import { CHANNEL, type ChannelField } from '../shared/forms.ts';
import type { PrinterEvent } from './bambu/job-events.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { HttpError } from './http-error.ts';
import { log } from './log.ts';
import type { PushMessage } from './push.ts';
import { decrypt, encrypt } from './secrets.ts';

/**
 * Notification channels: server-wide destinations an admin sets up for
 * printer events, besides browser push (which needs HTTPS and a browser):
 * ntfy, Gotify, Discord, Telegram and a generic JSON webhook.
 *
 * Settings are stored encrypted under APP_SECRET: most hold a credential
 * (token, bot token, or a webhook URL that is one). The API never sends
 * secret settings back, and logs never carry a channel's URL.
 *
 * Unlike browser push endpoints, which a browser hands us, destinations are
 * chosen by an admin and may be on the LAN (a self-hosted ntfy or Gotify).
 */

/** How long a delivery may take. */
const SEND_TIMEOUT_MS = 15_000;
/** Longest error text kept for the UI. */
const MAX_ERROR = 200;

interface ChannelRow {
  id: number;
  name: string;
  type: ChannelType;
  enabled: number;
  settings: string;
  on_started: number;
  on_finished: number;
  on_failed: number;
  on_paused: number;
  on_hms: number;
  created_at: number;
  last_success_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
}

type Settings = Record<string, string>;

const column = (kind: PushEventKind) => `on_${kind}` as const;
const fieldsOf = (type: ChannelType): readonly ChannelField[] => CHANNEL.fields[type];

function settingsOf(row: ChannelRow): Settings {
  try {
    const parsed = JSON.parse(decrypt(row.settings));
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    // APP_SECRET changed: the channel needs its settings entered again.
    return {};
  }
}

function publicView(row: ChannelRow): NotificationChannel {
  const settings = settingsOf(row);
  const shown: Settings = {};
  const secretsSet: string[] = [];
  for (const field of fieldsOf(row.type)) {
    const value = settings[field.key];
    if (field.kind === 'secret') {
      if (value) secretsSet.push(field.key);
    } else {
      shown[field.key] = value ?? '';
    }
  }
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    enabled: row.enabled === 1,
    settings: shown,
    secretsSet,
    events: Object.fromEntries(PUSH_EVENTS.map((k) => [k, row[column(k)] === 1])) as PushPreferences,
    createdAt: row.created_at,
    lastSuccessAt: row.last_success_at,
    lastError: row.last_error,
    lastErrorAt: row.last_error_at,
  };
}

const getRow = (id: number) => db.get<ChannelRow>('SELECT * FROM notification_channels WHERE id = ?', id);

// ---------------------------------------------------------------- validation

function httpUrl(value: string, label: string): URL | string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${label} is not a valid URL`;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return `${label} must start with https:// or http://`;
  if (url.hash) return `${label} must not contain a #fragment`;
  return url;
}

const DISCORD_HOSTS = new Set(['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']);

/** Check one setting; returns an error message or null. */
function fieldProblem(type: ChannelType, field: ChannelField, value: string): string | null {
  const label = FIELD_LABELS[field.key] ?? field.key;
  if (value.length > field.maxLength) return `${label} is too long (max ${field.maxLength} characters)`;
  if (field.kind === 'url' || (type === 'webhook' && field.key === 'url') || (type === 'discord' && field.key === 'webhookUrl')) {
    const url = httpUrl(value, label);
    if (typeof url === 'string') return url;
    if (type === 'discord' && (url.protocol !== 'https:' || !DISCORD_HOSTS.has(url.hostname) || !url.pathname.startsWith('/api/webhooks/'))) {
      return 'Discord webhook URL must look like https://discord.com/api/webhooks/…';
    }
    if (field.kind === 'url' && (url.search || url.username || url.password)) {
      return `${label} must not contain a query or credentials`;
    }
  }
  if (type === 'ntfy' && field.key === 'topic' && !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    return 'ntfy topic may only contain letters, digits, - and _';
  }
  if (type === 'telegram' && field.key === 'botToken' && !/^\d{3,20}:[A-Za-z0-9_-]{20,100}$/.test(value)) {
    return 'Telegram bot token must look like 123456789:AA… (from @BotFather)';
  }
  if (type === 'telegram' && field.key === 'chatId' && !/^(-?\d{1,20}|@[A-Za-z0-9_]{4,32})$/.test(value)) {
    return 'Telegram chat ID must be a number (e.g. -1001234567890) or a @channelname';
  }
  if (/[\r\n]/.test(value)) return `${label} must be on one line`;
  return null;
}

/** Field names in error messages. */
const FIELD_LABELS: Record<string, string> = {
  server: 'Server URL',
  topic: 'Topic',
  token: 'Token',
  webhookUrl: 'Webhook URL',
  botToken: 'Bot token',
  chatId: 'Chat ID',
  url: 'URL',
  signingSecret: 'Signing secret',
};

interface ParsedChannel {
  name: string;
  type: ChannelType;
  enabled: boolean;
  settings: Settings;
  events: PushPreferences;
}

/**
 * Check a create/edit request. `existing` is the stored channel being edited:
 * a blank secret keeps its stored value when the type is unchanged.
 */
export function parseChannel(input: NotificationChannelRequest, existing?: ChannelRow): ParsedChannel | string {
  const name = input.name.trim();
  if (!name) return 'Name is required';
  if (!CHANNEL_TYPES.includes(input.type)) return 'Unknown channel type';
  const fields = fieldsOf(input.type);
  const unknown = Object.keys(input.settings).filter((k) => !fields.some((f) => f.key === k));
  if (unknown.length) return `Unknown setting for ${input.type}: ${unknown[0]!.slice(0, 40)}`;
  const kept = existing && existing.type === input.type ? settingsOf(existing) : {};
  const settings: Settings = {};
  for (const field of fields) {
    let value = (input.settings[field.key] ?? '').trim();
    if (!value && field.kind === 'secret' && kept[field.key]) value = kept[field.key]!;
    if (!value) {
      if (field.required) return `${FIELD_LABELS[field.key] ?? field.key} is required`;
      continue;
    }
    const problem = fieldProblem(input.type, field, value);
    if (problem) return problem;
    settings[field.key] = field.kind === 'url' ? withoutTrailingSlashes(value) : value;
  }
  const events = Object.fromEntries(PUSH_EVENTS.map((k) => [k, input.events[k] === true])) as PushPreferences;
  return { name, type: input.type, enabled: input.enabled, settings, events };
}

/** "https://x/hook///" -> "https://x/hook", in linear time (no backtracking regex). */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

// ---------------------------------------------------------------- storage

export async function listChannels(): Promise<NotificationChannel[]> {
  return (await db.all<ChannelRow>('SELECT * FROM notification_channels ORDER BY name, id')).map(publicView);
}

export async function createChannel(input: NotificationChannelRequest): Promise<NotificationChannel> {
  const parsed = parseChannel(input);
  if (typeof parsed === 'string') throw new HttpError(400, parsed);
  const e = parsed.events;
  const row = await db.transaction(async (tx) => {
    // On PostgreSQL two concurrent creations could each count one under the limit.
    if (db.dialect === 'postgres') await tx.exec('LOCK TABLE notification_channels IN SHARE ROW EXCLUSIVE MODE');
    const count = (await tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM notification_channels'))!.n;
    if (count >= CHANNEL.maxChannels) throw new HttpError(400, `At most ${CHANNEL.maxChannels} channels; remove one first`);
    return tx.get<ChannelRow>(
      `INSERT INTO notification_channels
         (name, type, enabled, settings, on_started, on_finished, on_failed, on_paused, on_hms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      parsed.name,
      parsed.type,
      parsed.enabled ? 1 : 0,
      encrypt(JSON.stringify(parsed.settings)),
      ...PUSH_EVENTS_IN_COLUMN_ORDER.map((k) => (e[k] ? 1 : 0)),
      Date.now(),
    );
  });
  return publicView(row!);
}

/** Order of the on_* columns in the INSERT above. */
const PUSH_EVENTS_IN_COLUMN_ORDER: PushEventKind[] = ['started', 'finished', 'failed', 'paused', 'hms'];

/** null when there is no such channel. */
export async function updateChannel(id: number, input: NotificationChannelRequest): Promise<NotificationChannel | null> {
  const existing = await getRow(id);
  if (!existing) return null;
  const parsed = parseChannel(input, existing);
  if (typeof parsed === 'string') throw new HttpError(400, parsed);
  const e = parsed.events;
  // New settings may have fixed the last failure: forget it until the next delivery.
  const reconfigured = parsed.type !== existing.type || JSON.stringify(parsed.settings) !== JSON.stringify(settingsOf(existing));
  const row = await db.get<ChannelRow>(
    `UPDATE notification_channels SET name = ?, type = ?, enabled = ?, settings = ?,
       on_started = ?, on_finished = ?, on_failed = ?, on_paused = ?, on_hms = ?,
       last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END, last_error_at = CASE WHEN ? = 1 THEN NULL ELSE last_error_at END
     WHERE id = ? RETURNING *`,
    parsed.name,
    parsed.type,
    parsed.enabled ? 1 : 0,
    encrypt(JSON.stringify(parsed.settings)),
    ...PUSH_EVENTS_IN_COLUMN_ORDER.map((k) => (e[k] ? 1 : 0)),
    reconfigured ? 1 : 0,
    reconfigured ? 1 : 0,
    id,
  );
  return row ? publicView(row) : null;
}

/** The removed channel (for the audit log), or null. */
export async function deleteChannel(id: number): Promise<NotificationChannel | null> {
  const row = await db.get<ChannelRow>('DELETE FROM notification_channels WHERE id = ? RETURNING *', id);
  return row ? publicView(row) : null;
}

// ---------------------------------------------------------------- requests

/** What is being notified, for the webhook's payload. */
export interface ChannelContext {
  printer: { id: number; name: string } | null;
  event: PrinterEvent | null;
}

/** A message to send: a printer event's, or a test. */
export type ChannelMessage = Pick<PushMessage, 'title' | 'body' | 'url' | 'urgency'> & { kind: PushEventKind | 'test' };

const DISCORD_COLORS: Record<ChannelMessage['kind'], number> = {
  finished: 0x2e9e5b,
  failed: 0xd64545,
  paused: 0xe0a030,
  hms: 0xe07030,
  started: 0x3a7bd5,
  test: 0x808080,
};
const NTFY_TAGS: Record<ChannelMessage['kind'], string> = {
  finished: 'white_check_mark',
  failed: 'x',
  paused: 'pause_button',
  hms: 'warning',
  started: 'arrow_forward',
  test: 'bell',
};

/** Link to the page in the app, when its public address is known (PUBLIC_URL). */
const absoluteUrl = (path: string) => (config.publicUrl ? `${config.publicUrl}${path}` : null);

/** The HTTP request delivering `message` to a channel (exported for tests). */
export function channelRequest(
  type: ChannelType,
  settings: Settings,
  message: ChannelMessage,
  context: ChannelContext,
  at = Date.now(),
): { url: string; headers: Record<string, string>; body: string } {
  const link = absoluteUrl(message.url);
  const high = message.urgency === 'high';
  const json = { 'Content-Type': 'application/json' };
  switch (type) {
    case 'ntfy':
      // JSON publishing goes to the server's root, the topic in the body.
      return {
        url: `${settings.server}/`,
        headers: { ...json, ...(settings.token ? { Authorization: `Bearer ${settings.token}` } : {}) },
        body: JSON.stringify({
          topic: settings.topic,
          title: message.title,
          message: message.body,
          priority: high ? 4 : 3,
          tags: [NTFY_TAGS[message.kind]],
          ...(link ? { click: link } : {}),
        }),
      };
    case 'gotify':
      return {
        url: `${settings.server}/message`,
        headers: { ...json, 'X-Gotify-Key': settings.token! },
        body: JSON.stringify({
          title: message.title,
          message: message.body,
          priority: high ? 8 : 5,
          ...(link ? { extras: { 'client::notification': { click: { url: link } } } } : {}),
        }),
      };
    case 'discord':
      return {
        url: settings.webhookUrl!,
        headers: json,
        body: JSON.stringify({
          // Printer and file names are user text: never let them ping anyone.
          allowed_mentions: { parse: [] },
          embeds: [
            {
              title: message.title.slice(0, 256),
              description: message.body.slice(0, 4000),
              color: DISCORD_COLORS[message.kind],
              timestamp: new Date(at).toISOString(),
              ...(link ? { url: link } : {}),
            },
          ],
        }),
      };
    case 'telegram':
      return {
        url: `https://api.telegram.org/bot${settings.botToken}/sendMessage`,
        headers: json,
        // Plain text (no parse_mode): file names need no escaping.
        body: JSON.stringify({
          chat_id: settings.chatId,
          text: [message.title, message.body, link].filter(Boolean).join('\n'),
          disable_web_page_preview: true,
        }),
      };
    case 'webhook': {
      const body = JSON.stringify({
        event: message.kind,
        type: context.event?.type ?? 'test',
        title: message.title,
        body: message.body,
        urgency: message.urgency,
        url: link,
        printer: context.printer ? { id: context.printer.id, name: context.printer.name } : null,
        job: context.event?.job ?? null,
        at,
      });
      const headers: Record<string, string> = { ...json, 'User-Agent': `bambu-controller/${config.version}`, 'X-Bambu-Event': message.kind };
      if (settings.signingSecret) {
        // Same scheme as GitHub's webhooks: HMAC-SHA256 of the raw body.
        headers['X-Bambu-Signature-256'] = `sha256=${crypto.createHmac('sha256', settings.signingSecret).update(body).digest('hex')}`;
      }
      return { url: settings.url!, headers, body };
    }
  }
}

/** A short reason from the service's error answer (Telegram, Discord, Gotify and ntfy all send JSON). */
async function errorDetail(res: Response): Promise<string> {
  const text = (await res.text().catch(() => '')).slice(0, 2000);
  let detail = '';
  try {
    const data = JSON.parse(text);
    const value = data?.description ?? data?.error_description ?? data?.message ?? data?.error;
    if (typeof value === 'string') detail = value;
  } catch {
    // not JSON
  }
  const redirect = res.status >= 300 && res.status < 400 ? ' (redirects are not followed: check the URL)' : '';
  return `HTTP ${res.status}${redirect}${detail ? `: ${detail}` : ''}`;
}

function failureReason(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'No answer (timed out)';
  return e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(err);
}

export type ChannelDelivery = { ok: true } | { ok: false; error: string };

/** Send one message to one channel and record the outcome. Never throws. */
async function deliver(row: ChannelRow, message: ChannelMessage, context: ChannelContext): Promise<ChannelDelivery> {
  let result: ChannelDelivery;
  try {
    const settings = settingsOf(row);
    if (!Object.keys(settings).length) throw new Error('Settings unreadable (APP_SECRET changed?): edit the channel and save it again');
    const request = channelRequest(row.type, settings, message, context);
    const res = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      // A redirect could carry the credential somewhere else.
      redirect: 'manual',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.status >= 200 && res.status < 300) {
      await res.body?.cancel().catch(() => {});
      result = { ok: true };
    } else {
      result = { ok: false, error: await errorDetail(res) };
    }
  } catch (err) {
    result = { ok: false, error: failureReason(err) };
  }
  const now = Date.now();
  if (!result.ok) {
    result = { ok: false, error: result.error.slice(0, MAX_ERROR) };
    // The channel's URL is a credential for most types: log only its id and type.
    log.warn({ channel: { id: row.id, type: row.type, error: result.error } }, 'notification channel delivery failed');
  }
  try {
    if (result.ok) {
      await db.run('UPDATE notification_channels SET last_success_at = ?, last_error = NULL, last_error_at = NULL WHERE id = ?', now, row.id);
    } else {
      await db.run('UPDATE notification_channels SET last_error = ?, last_error_at = ? WHERE id = ?', result.error, now, row.id);
    }
  } catch (err) {
    log.error({ channel: { id: row.id }, err: (err as Error).message }, 'could not record the channel delivery');
  }
  return result;
}

/** Deliver a printer event's message to every enabled channel that wants it. Never throws. */
export async function sendToChannels(message: ChannelMessage & { kind: PushEventKind }, context: ChannelContext): Promise<void> {
  // The column name comes from the fixed event list, never from input.
  let rows: ChannelRow[];
  try {
    rows = await db.all<ChannelRow>(`SELECT * FROM notification_channels WHERE enabled = 1 AND ${column(message.kind)} = 1`);
  } catch (err) {
    log.error({ err: (err as Error).message }, 'notification channels: could not read the channels');
    return;
  }
  await Promise.all(rows.map((row) => deliver(row, message, context)));
}

/** Send a test message (even to a disabled channel). null when there is no such channel. */
export async function sendChannelTest(id: number): Promise<ChannelDelivery | null> {
  const row = await getRow(id);
  if (!row) return null;
  return deliver(
    row,
    { kind: 'test', title: 'Bambu Controller', body: 'Test notification: this channel works.', url: '/#/settings/channels', urgency: 'normal' },
    { printer: null, event: null },
  );
}
