/**
 * Security log entries as sentences: "admin changed claude's role from Viewer
 * to Administrator". The server records an action code (`user.role_change`),
 * an outcome and a free-form detail object (see server/audit.ts and its
 * callers); this module turns them into an `audit.*` message, and keeps the
 * detail fields the sentence doesn't already say for a "Details" disclosure.
 *
 * Message keys: `audit.<action>` (or a variant such as `audit.auth.login.passkey`),
 * then `<that key>.failure` / `.blocked`, or `audit.<action>.failure` / `.blocked`,
 * when the outcome isn't a success. Unknown actions fall back to a prettified code.
 * Plain TypeScript (no runes) so the node tests can use it.
 */
import type { AuditRecord } from '../../../../shared/api.ts';
import { en } from '../../locales/en.ts';
import { t, type MessageKey } from '../../lib/i18n.ts';

type Detail = Record<string, unknown>;
type Params = Record<string, string | number>;

/** What a builder says: a message key, its parameters, and which detail fields it used. */
type Sentence = { key: string; params?: Params; used?: string[] };

export interface AuditContext {
  /** Printer names by id, to say "MrPrinter" instead of "printer 1". */
  printerName?: (id: number) => string | undefined;
}

export interface DescribedAudit {
  text: string;
  /** Detail fields not already in the sentence (empty ones dropped), for the "Details" disclosure. */
  details: [string, unknown][];
  /** The request was made with this API token (name and id). */
  token: string | null;
}

const has = (key: string): key is MessageKey => key in en;
const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
/** The last part of a path: "/models/benchy.3mf" → "benchy.3mf". */
const fileName = (v: unknown) => str(v).split('/').filter(Boolean).pop() ?? str(v);
const role = (v: unknown) => (v === 'viewer' || v === 'operator' || v === 'admin' ? t(`role.${v}`) : str(v));
const policy = (v: unknown) => (v === 'none' || v === 'admin' || v === 'operator' ? t(`policy.require.${v}`) : str(v));
const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);

/** "auth.proxy_login" → "Proxy login (auth)". */
export function prettyAction(action: string): string {
  const [group, ...rest] = action.split('.');
  const words = (rest.length ? rest.join(' ') : group).replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const name = words.charAt(0).toUpperCase() + words.slice(1);
  return rest.length ? `${name} (${group})` : name;
}

type Builder = (d: Detail, printer: (v: unknown) => string) => Sentence;

/** A printer action: "{actor} … {file} … {printer}". */
const onPrinter =
  (key: string): Builder =>
  (d, printer) => ({ key, params: { printer: printer(d.printer), file: fileName(d.path) }, used: ['printer', 'path'] });
const inLibrary =
  (key: string): Builder =>
  (d) => ({ key, params: { file: fileName(d.path) }, used: ['path'] });
const withTarget =
  (key: string, ...more: string[]): Builder =>
  (d) => ({ key, params: { target: str(d.target) }, used: ['target', ...more] });
const plain =
  (key: string, ...used: string[]): Builder =>
  () => ({ key, used });

const COMMANDS = new Set(['pause', 'resume', 'stop', 'speed', 'fan', 'light', 'home', 'jog', 'extrude', 'gcode', 'refresh', 'loadFilament', 'unloadFilament', 'skipObjects']);

const BUILDERS: Record<string, Builder> = {
  // Sign-in and the account's own security
  'auth.setup': plain('audit.auth.setup'),
  'auth.login': (d) => ({
    key: d.method === 'passkey' || d.method === 'oidc' || d.method === 'recovery' ? `audit.auth.login.${d.method}` : 'audit.auth.login',
    used: ['method', 'passkey'],
  }),
  'auth.login_password': plain('audit.auth.login_password', 'next'),
  'auth.login_oidc': plain('audit.auth.login_oidc', 'next'),
  'auth.login_2fa': plain('audit.auth.login_2fa'),
  'auth.logout': plain('audit.auth.logout'),
  'auth.token': plain('audit.auth.token'),
  'auth.forbidden': (d) => ({ key: 'audit.auth.forbidden', params: { route: str(d.route) }, used: ['route'] }),
  'auth.proxy_login': plain('audit.auth.proxy_login', 'via'),
  'auth.proxy_create': (d) => ({ key: 'audit.auth.proxy_create', params: { role: role(d.role) }, used: ['role'] }),
  'auth.oidc_create': (d) => ({ key: 'audit.auth.oidc_create', params: { role: role(d.role) }, used: ['role'] }),
  'auth.password_change': plain('audit.auth.password_change'),
  'auth.password_reset': plain('audit.auth.password_reset', 'next'),
  'auth.forgot': plain('audit.auth.forgot', 'link'),
  'auth.link_accept': plain('audit.auth.link_accept'),
  'auth.session_revoke': plain('audit.auth.session_revoke'),
  'auth.session_revoke_others': plain('audit.auth.session_revoke_others'),
  'auth.email_change': plain('audit.auth.email_change'),
  'auth.2fa_setup': plain('audit.auth.2fa_setup'),
  'auth.2fa_enable': plain('audit.auth.2fa_enable'),
  'auth.2fa_disable': plain('audit.auth.2fa_disable'),
  'auth.2fa_recovery_codes': plain('audit.auth.2fa_recovery_codes'),
  'auth.passkey_add': (d) => ({ key: 'audit.auth.passkey_add', params: { passkey: str(d.passkey) }, used: ['passkey'] }),
  'auth.passkey_remove': (d) => ({ key: 'audit.auth.passkey_remove', params: { passkey: str(d.passkey) }, used: ['passkey'] }),
  'auth.oidc': plain('audit.auth.oidc'),
  'auth.oidc_link': plain('audit.auth.oidc_link'),
  'auth.oidc_unlink': plain('audit.auth.oidc_unlink'),

  // Users and links
  'user.create': (d) => ({ key: 'audit.user.create', params: { target: str(d.target), role: role(d.role) }, used: ['target', 'role'] }),
  'user.delete': withTarget('audit.user.delete'),
  'user.role_change': (d) => ({
    key: d.source ? 'audit.user.role_change.groups' : 'audit.user.role_change',
    params: { target: str(d.target), from: role(d.from), to: role(d.to) },
    used: ['target', 'from', 'to', 'source'],
  }),
  'user.email_change': withTarget('audit.user.email_change'),
  'user.invite': (d) => ({
    key: d.email ? 'audit.user.invite.email' : 'audit.user.invite',
    params: { role: role(d.role), email: str(d.email) },
    used: ['role', 'email', 'link'],
  }),
  'user.invite_accept': (d) => ({ key: 'audit.user.invite_accept', params: { role: role(d.role) }, used: ['role', 'link'] }),
  'user.reset_link': (d) => ({
    key: d.emailed ? 'audit.user.reset_link.email' : 'audit.user.reset_link',
    params: { target: str(d.target) },
    used: ['target', 'emailed', 'link'],
  }),
  'user.link_revoke': (d) => ({
    key: d.kind === 'reset' ? 'audit.user.link_revoke.reset' : 'audit.user.link_revoke',
    params: { target: str(d.target) },
    used: ['kind', 'target', 'link'],
  }),
  'user.2fa_reset': withTarget('audit.user.2fa_reset'),
  'user.access_revoked': withTarget('audit.user.access_revoked', 'source'),
  'user.access_restored': (d) => ({
    key: d.source ? 'audit.user.access_restored.groups' : 'audit.user.access_restored',
    params: { target: str(d.target) },
    used: ['target', 'source'],
  }),

  // Server settings
  'settings.2fa_policy': (d) => ({ key: 'audit.settings.2fa_policy', params: { from: policy(d.from), to: policy(d.to) }, used: ['from', 'to'] }),
  'mail.test': (d) => ({ key: 'audit.mail.test', params: { to: str(d.to) }, used: ['to'] }),
  'backup.export': plain('audit.backup.export'),
  'backup.import': plain('audit.backup.import'),
  'channel.create': (d) => ({ key: 'audit.channel.create', params: { name: str(d.name) }, used: ['channel', 'name'] }),
  'channel.update': (d) => ({ key: 'audit.channel.update', params: { name: str(d.name) }, used: ['channel', 'name'] }),
  'channel.delete': (d) => ({ key: 'audit.channel.delete', params: { name: str(d.name) }, used: ['channel', 'name'] }),
  'costs.update': plain('audit.costs.update'),
  'token.create': (d) => ({ key: 'audit.token.create', params: { name: str(d.name), role: role(d.role) }, used: ['id', 'name', 'role'] }),
  'token.revoke': (d) => ({
    key: d.target ? 'audit.token.revoke.other' : 'audit.token.revoke',
    params: { name: str(d.name), target: str(d.target) },
    used: ['id', 'name', 'target'],
  }),
  'push.subscribe': plain('audit.push.subscribe', 'device', 'renewed'),
  'push.unsubscribe': plain('audit.push.unsubscribe', 'device'),

  // Printers, files and filament
  'printer.add': (d) => ({ key: 'audit.printer.add', params: { name: str(d.name), ip: str(d.ip) }, used: ['id', 'name'] }),
  'printer.update': (d) => ({ key: 'audit.printer.update', params: { name: str(d.name) }, used: ['id', 'name'] }),
  'printer.delete': (d) => ({ key: 'audit.printer.delete', params: { name: str(d.name) }, used: ['id', 'name'] }),
  'printer.command': (d, printer) => {
    const command = str(d.command);
    // skipObjects: `objects` lists the skipped ones ({ id, name }).
    const params = { printer: printer(d.printer), command, count: count(d.objects) };
    const used = ['printer', 'command'];
    return { key: COMMANDS.has(command) ? `audit.cmd.${command}` : 'audit.cmd.other', params, used };
  },
  'printer.print_start': onPrinter('audit.printer.print_start'),
  'file.upload': onPrinter('audit.file.upload'),
  'file.download': onPrinter('audit.file.download'),
  'file.delete': onPrinter('audit.file.delete'),
  'file.move_to_library': (d, printer): Sentence =>
    Array.isArray(d.moved)
      ? { key: 'audit.file.move_to_library.many', params: { printer: printer(d.printer), count: d.moved.length }, used: ['printer', 'moved'] }
      : { key: 'audit.file.move_to_library', params: { printer: printer(d.printer), file: fileName(d.path) }, used: ['printer', 'path', 'to'] },
  'library.upload': inLibrary('audit.library.upload'),
  'library.download': inLibrary('audit.library.download'),
  'library.delete': inLibrary('audit.library.delete'),
  'library.folder_create': inLibrary('audit.library.folder_create'),
  'library.rename': (d) => ({ key: 'audit.library.rename', params: { file: fileName(d.from), name: fileName(d.to) }, used: ['from', 'to'] }),
  'history.delete': (d, printer) => ({ key: 'audit.history.delete', params: { task: str(d.task), printer: printer(d.printer) }, used: ['id', 'task', 'printer', 'printerId'] }),
  'spool.create': (d) => ({ key: 'audit.spool.create', params: { material: str(d.material) }, used: ['spool', 'material'] }),
  'spool.update': (d) => ({ key: 'audit.spool.update', params: { spool: str(d.spool) }, used: ['spool'] }),
  'spool.delete': (d) => ({ key: 'audit.spool.delete', params: { material: str(d.material) }, used: ['spool', 'material'] }),
  'spool.import': (d) => ({ key: 'audit.spool.import', params: { count: count(d.spools) }, used: ['spools'] }),
  'spool.location': (d) => ({ key: 'audit.spool.location', params: { spool: str(d.spool) }, used: ['spool', 'printer', 'tray'] }),
};

export function describeAudit(a: AuditRecord, ctx: AuditContext = {}): DescribedAudit {
  const d: Detail = a.detail ?? {};
  const printer = (v: unknown) => {
    if (typeof v === 'number') return ctx.printerName?.(v) ?? t('audit.printerId', { id: v });
    return str(v) || t('audit.aPrinter');
  };
  const built: Sentence = BUILDERS[a.action]?.(d, printer) ?? { key: 'audit.unknown', params: { action: prettyAction(a.action) } };

  let key = built.key;
  if (a.outcome !== 'success') {
    const group = `audit.${a.action}.${a.outcome}`;
    key = has(`${key}.${a.outcome}`) ? `${key}.${a.outcome}` : has(group) ? group : key;
  }
  if (!has(key)) key = 'audit.unknown';

  const actor = a.username ?? t('audit.someone');
  const text = t(key as MessageKey, { action: prettyAction(a.action), ...built.params, actor });

  const used = new Set([...(built.used ?? []), 'token']);
  const empty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
  const details = Object.entries(d).filter(([k, v]) => !empty(v) && !used.has(k));
  return { text, details, token: typeof d.token === 'string' ? d.token : null };
}

/** A detail value as text: lists one item per line, objects as compact JSON. */
export function detailValue(v: unknown): string {
  if (Array.isArray(v)) return v.map((item) => (item && typeof item === 'object' ? itemText(item as Detail) : String(item))).join('\n');
  if (v && typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** {"from":"/a.mp4","to":"/b/a.mp4"} → "/a.mp4 → /b/a.mp4", {"id":3,"name":"Cube"} → "Cube (#3)"; anything else as key: value pairs. */
function itemText(item: Detail): string {
  if ('from' in item && 'to' in item) return `${str(item.from)} → ${str(item.to)}`;
  if ('id' in item && 'name' in item) return item.name ? `${str(item.name)} (#${str(item.id)})` : `#${str(item.id)}`;
  return Object.entries(item)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ');
}
