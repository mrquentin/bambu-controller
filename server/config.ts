import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ROLES, type Role } from '../shared/api.ts';

const env = process.env;

/**
 * Every environment variable is read here. Empty values count as "not set":
 * container UIs such as Unraid pass every template variable, including blank
 * ones, and Number('') would otherwise silently become 0 (random port,
 * instantly expiring sessions).
 */
function str(name: string, fallback: string): string {
  const value = env[name]?.trim();
  return value ? value : fallback;
}

function optional(name: string): string | null {
  return env[name]?.trim() || null;
}

/** Secret files are a few bytes; refuse to read anything bigger by mistake. */
const SECRET_FILE_MAX_BYTES = 64 * 1024;

/**
 * Reads `${name}_FILE` (Docker secrets / Infisical agent style). Only one
 * trailing newline is removed (most tools add one): any other whitespace is
 * part of the secret, exactly as with the plain variable.
 *
 * Every failure throws so startup stops: falling back to data/secret.key
 * would silently switch to another key. Errors name the variable and the path,
 * never the contents.
 */
function readSecretFile(fileVar: string, file: string): string {
  // Checks and read go through one descriptor (no stat-then-read race), and the
  // read itself is bounded, so a file that grows after fstat is still capped.
  let bytes: Buffer;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${fileVar}: ${file} is not a regular file`);
    const buffer = Buffer.alloc(SECRET_FILE_MAX_BYTES + 1);
    let length = 0;
    let read: number;
    while (length < buffer.length && (read = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0) {
      length += read;
    }
    if (length > SECRET_FILE_MAX_BYTES) {
      throw new Error(`${fileVar}: ${file} is larger than ${SECRET_FILE_MAX_BYTES} bytes`);
    }
    bytes = buffer.subarray(0, length);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith(`${fileVar}:`)) throw err;
    const code = (err as NodeJS.ErrnoException).code ?? 'read error';
    throw new Error(`${fileVar}: cannot read ${file} (${code})`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const raw = bytes.toString('utf8');
  const value = raw.replace(/\r?\n$/, '');
  // Unlike a blank variable (Unraid passes blank template fields), a blank file
  // is never intentional: most likely the secret agent failed to write it.
  if (!value.trim()) throw new Error(`${fileVar}: ${file} is empty`);
  return value;
}

/**
 * `${name}` or `${name}_FILE` (path to a file holding the value). Used as is
 * (not trimmed): it derives an encryption key. Blank values count as unset.
 */
function secret(name: string, minLength: number): string | null {
  const fileVar = `${name}_FILE`;
  const direct = env[name]?.trim() ? env[name]! : null;
  const file = env[fileVar]?.trim() || null;
  if (direct !== null && file !== null) throw new Error(`${name} and ${fileVar} are mutually exclusive`);
  const value = file !== null ? readSecretFile(fileVar, file) : direct;
  if (value !== null && value.length < minLength) {
    throw new Error(`${name} must be at least ${minLength} characters${file !== null ? ` (read from ${fileVar})` : ''}`);
  }
  return value;
}

function num(name: string, fallback: number, min = 0): number {
  const value = env[name]?.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`Invalid ${name}="${value}" (expected a number >= ${min})`);
  }
  return parsed;
}

function bool(name: string): boolean {
  return env[name]?.trim().toLowerCase() === 'true';
}

function packageVersion(): string {
  try {
    return String(JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8')).version);
  } catch {
    return 'dev';
  }
}

/**
 * Public address of the app (scheme, host, optional port): links in emails are
 * built from it, never from the request's Host header, which a client controls
 * (a reset email pointing to an attacker's site).
 */
function publicUrl(): string | null {
  const value = optional('PUBLIC_URL');
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid PUBLIC_URL="${value}" (expected e.g. https://printers.example.com)`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error(`Invalid PUBLIC_URL="${value}" (expected http(s)://host[:port] without path, credentials or query)`);
  }
  return url.origin;
}

export type SmtpTls = 'auto' | 'tls' | 'starttls' | 'none';

export interface SmtpConfig {
  host: string;
  port: number;
  /**
   * auto: implicit TLS on port 465, STARTTLS (required) otherwise;
   * none: plain SMTP, only for a relay on a trusted network.
   */
  tls: SmtpTls;
  user: string | null;
  password: string | null;
  /** Sender, e.g. "Bambu Controller <printers@example.com>". */
  from: string;
}

/** Email (invitations, password resets) is on when SMTP_HOST is set; the rest is then required. */
function smtp(publicUrl: string | null): SmtpConfig | null {
  const host = optional('SMTP_HOST');
  const password = secret('SMTP_PASSWORD', 1);
  const user = optional('SMTP_USER');
  const from = optional('SMTP_FROM');
  if (!host) {
    if (user || password || from) throw new Error('SMTP_USER, SMTP_PASSWORD and SMTP_FROM need SMTP_HOST');
    return null;
  }
  if (!from) throw new Error('SMTP_FROM is required with SMTP_HOST (e.g. "Bambu Controller <printers@example.com>")');
  if (!publicUrl) throw new Error('PUBLIC_URL is required with SMTP_HOST: links in emails are built from it');
  if (Boolean(user) !== Boolean(password)) throw new Error('SMTP_USER and SMTP_PASSWORD go together');
  const tls = str('SMTP_TLS', 'auto') as SmtpTls;
  if (!['auto', 'tls', 'starttls', 'none'].includes(tls)) {
    throw new Error(`Invalid SMTP_TLS="${tls}" (expected auto, tls, starttls or none)`);
  }
  return { host, port: num('SMTP_PORT', 587, 1), tls, user, password, from };
}

export interface ProxyAuthConfig {
  /** Header naming the signed-in user (lower case, as Node exposes headers), e.g. remote-user. */
  header: string;
  /** Proxy addresses or CIDR ranges allowed to set the headers, normalized ("10.0.0.0/8", "::1/128"). */
  trusted: string[];
  /** Create an account for an unknown user name (otherwise only existing accounts sign in). */
  autoCreate: boolean;
  /** Role of the accounts it creates, unless groups decide (AUTH_PROXY_GROUPS_HEADER). */
  defaultRole: Role;
  emailHeader: string | null;
  groupsHeader: string | null;
  /** Group names giving each role; with a groups header, the role follows them at every request. */
  roleGroups: Record<Role, string[]>;
}

const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
/** Headers a proxy must never be trusted for: they carry the request itself. */
const RESERVED_HEADERS = new Set(['host', 'cookie', 'authorization', 'content-type', 'content-length', 'x-requested-with']);

function headerName(name: string): string | null {
  const value = optional(name);
  if (value === null) return null;
  if (!HEADER_NAME.test(value) || RESERVED_HEADERS.has(value.toLowerCase())) {
    throw new Error(`Invalid ${name}="${value}" (expected a header name such as Remote-User)`);
  }
  return value.toLowerCase();
}

/** "10.0.0.5", "10.0.0.0/8", "fd00::/8" → normalized CIDR; throws on anything else. */
export function parseCidr(entry: string, variable = 'AUTH_PROXY_TRUSTED'): string {
  const [address = '', prefix, extra] = entry.split('/');
  const family = net.isIP(address);
  const max = family === 4 ? 32 : 128;
  const bits = prefix === undefined ? max : /^\d{1,3}$/.test(prefix) ? Number(prefix) : NaN;
  if (!family || extra !== undefined || !(bits >= 0 && bits <= max)) {
    throw new Error(`Invalid ${variable} entry "${entry}" (expected an IP address or CIDR range, e.g. 172.18.0.0/16)`);
  }
  if (bits === 0) throw new Error(`${variable} must not trust every address ("${entry}"): list your proxy's address`);
  return `${address.toLowerCase()}/${bits}`;
}

/**
 * The settings among `defaults` (name → default value) given a value other
 * than their default: those of a feature that is off. A value equal to the
 * default is harmless, and container templates (Unraid) fill fields in with it.
 */
const setWithoutFeature = (defaults: Record<string, string>) =>
  Object.entries(defaults)
    .filter(([name, fallback]) => {
      const value = optional(name);
      return value !== null && value.toLowerCase() !== fallback;
    })
    .map(([name]) => name);

const listOf = (value: string | null) => (value ?? '').split(/[\s,]+/).filter(Boolean);

/** Most reverse-proxy hops TRUST_PROXY may name (a CDN in front of a proxy is 2). */
const MAX_PROXY_HOPS = 5;

/**
 * Which X-Forwarded-For entries to believe (Fastify's trustProxy): false when
 * unset; a hop count; or the proxies' addresses / CIDR ranges. `true` means one
 * hop: the address the proxy in front of the app saw. Trusting every hop (as
 * Fastify's `true` does) would let any client choose its address by sending
 * the header itself, through a proxy that appends to it.
 */
export function parseTrustProxy(value: string | null): false | number | string[] {
  if (!value || value.toLowerCase() === 'false') return false;
  if (value.toLowerCase() === 'true') return 1;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops < 1 || hops > MAX_PROXY_HOPS) throw new Error(`Invalid TRUST_PROXY="${value}" (expected 1 to ${MAX_PROXY_HOPS} hops)`);
    return hops;
  }
  return listOf(value).map((entry) => parseCidr(entry, 'TRUST_PROXY'));
}

/**
 * Reverse-proxy forward-auth (Authelia, Authentik…): off unless
 * AUTH_PROXY_HEADER is set, and then only requests coming straight from an
 * AUTH_PROXY_TRUSTED address may name the user.
 */
function proxyAuth(): ProxyAuthConfig | null {
  const header = headerName('AUTH_PROXY_HEADER');
  if (!header) {
    const set = setWithoutFeature({
      AUTH_PROXY_TRUSTED: '', AUTH_PROXY_AUTO_CREATE: 'false', AUTH_PROXY_DEFAULT_ROLE: 'viewer', AUTH_PROXY_EMAIL_HEADER: '',
      AUTH_PROXY_GROUPS_HEADER: '', AUTH_PROXY_ADMIN_GROUPS: '', AUTH_PROXY_OPERATOR_GROUPS: '', AUTH_PROXY_VIEWER_GROUPS: '',
    });
    if (set.length) throw new Error(`${set.join(', ')} need${set.length === 1 ? 's' : ''} AUTH_PROXY_HEADER`);
    return null;
  }
  const trusted = listOf(optional('AUTH_PROXY_TRUSTED')).map((entry) => parseCidr(entry));
  if (!trusted.length) {
    throw new Error("AUTH_PROXY_TRUSTED is required with AUTH_PROXY_HEADER: the reverse proxy's IP address(es) or CIDR range(s)");
  }
  const defaultRole = str('AUTH_PROXY_DEFAULT_ROLE', 'viewer') as Role;
  if (!ROLES.includes(defaultRole)) {
    throw new Error(`Invalid AUTH_PROXY_DEFAULT_ROLE="${defaultRole}" (expected ${ROLES.join(', ')})`);
  }
  const emailHeader = headerName('AUTH_PROXY_EMAIL_HEADER');
  const groupsHeader = headerName('AUTH_PROXY_GROUPS_HEADER');
  const roleGroups = {
    admin: listOf(optional('AUTH_PROXY_ADMIN_GROUPS')),
    operator: listOf(optional('AUTH_PROXY_OPERATOR_GROUPS')),
    viewer: listOf(optional('AUTH_PROXY_VIEWER_GROUPS')),
  };
  const anyGroup = Object.values(roleGroups).some((g) => g.length);
  if (anyGroup && !groupsHeader) throw new Error('AUTH_PROXY_*_GROUPS need AUTH_PROXY_GROUPS_HEADER');
  if (groupsHeader && !anyGroup) {
    throw new Error('AUTH_PROXY_GROUPS_HEADER needs at least one of AUTH_PROXY_ADMIN_GROUPS, AUTH_PROXY_OPERATOR_GROUPS, AUTH_PROXY_VIEWER_GROUPS');
  }
  for (const [name, value] of [['AUTH_PROXY_EMAIL_HEADER', emailHeader], ['AUTH_PROXY_GROUPS_HEADER', groupsHeader]] as const) {
    if (value === header) throw new Error(`${name} must differ from AUTH_PROXY_HEADER`);
  }
  return { header, trusted, autoCreate: bool('AUTH_PROXY_AUTO_CREATE'), defaultRole, emailHeader, groupsHeader, roleGroups };
}

export interface OidcConfig {
  /** Issuer URL, exactly as the provider names itself (discovery: <issuer>/.well-known/openid-configuration). */
  issuer: string;
  clientId: string;
  /** null: a public client (PKCE only). */
  clientSecret: string | null;
  scopes: string[];
  /** Sign-in button text: "Sign in with <label>". */
  label: string;
  /** Claim giving the username of accounts it creates. */
  usernameClaim: string;
  /** Create an account for an unknown provider account (otherwise accounts are linked from Settings first). */
  autoCreate: boolean;
  defaultRole: Role;
  groupsClaim: string | null;
  /** Group names giving each role; with a groups claim, the role follows them at every sign-in. */
  roleGroups: Record<Role, string[]>;
  /** local: the app's own second factor is asked after the provider too; provider: trust the provider's sign-in. */
  twoFactor: 'local' | 'provider';
  /** PUBLIC_URL + /api/auth/oidc/callback */
  redirectUri: string;
}

const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

/** OpenID Connect sign-in (Authentik, Keycloak, Authelia, Google…): off unless OIDC_ISSUER is set. */
function oidc(publicUrl: string | null): OidcConfig | null {
  const issuer = optional('OIDC_ISSUER');
  const clientSecret = secret('OIDC_CLIENT_SECRET', 1);
  if (!issuer) {
    const set = setWithoutFeature({
      OIDC_CLIENT_ID: '', OIDC_SCOPES: 'openid profile email', OIDC_LABEL: 'sso', OIDC_USERNAME_CLAIM: 'preferred_username',
      OIDC_AUTO_CREATE: 'false', OIDC_DEFAULT_ROLE: 'viewer', OIDC_GROUPS_CLAIM: '', OIDC_ADMIN_GROUPS: '',
      OIDC_OPERATOR_GROUPS: '', OIDC_VIEWER_GROUPS: '', OIDC_2FA: 'local',
    });
    if (clientSecret !== null) set.push('OIDC_CLIENT_SECRET');
    if (set.length) throw new Error(`${set.join(', ')} need${set.length === 1 ? 's' : ''} OIDC_ISSUER`);
    return null;
  }
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new Error(`Invalid OIDC_ISSUER="${issuer}" (expected e.g. https://auth.example.com/application/o/printers/)`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new Error(`OIDC_ISSUER must use https ("${issuer}")`);
  }
  if (url.search || url.hash || url.username || url.password) throw new Error(`Invalid OIDC_ISSUER="${issuer}" (no query, fragment or credentials)`);
  const clientId = optional('OIDC_CLIENT_ID');
  if (!clientId) throw new Error('OIDC_CLIENT_ID is required with OIDC_ISSUER');
  if (!publicUrl) throw new Error('PUBLIC_URL is required with OIDC_ISSUER: the redirect URI is built from it');
  const scopes = listOf(str('OIDC_SCOPES', 'openid profile email'));
  if (!scopes.includes('openid')) scopes.unshift('openid');
  const defaultRole = str('OIDC_DEFAULT_ROLE', 'viewer') as Role;
  if (!ROLES.includes(defaultRole)) throw new Error(`Invalid OIDC_DEFAULT_ROLE="${defaultRole}" (expected ${ROLES.join(', ')})`);
  const groupsClaim = optional('OIDC_GROUPS_CLAIM');
  const roleGroups = {
    admin: listOf(optional('OIDC_ADMIN_GROUPS')),
    operator: listOf(optional('OIDC_OPERATOR_GROUPS')),
    viewer: listOf(optional('OIDC_VIEWER_GROUPS')),
  };
  const anyGroup = Object.values(roleGroups).some((g) => g.length);
  if (anyGroup && !groupsClaim) throw new Error('OIDC_*_GROUPS need OIDC_GROUPS_CLAIM');
  if (groupsClaim && !anyGroup) {
    throw new Error('OIDC_GROUPS_CLAIM needs at least one of OIDC_ADMIN_GROUPS, OIDC_OPERATOR_GROUPS, OIDC_VIEWER_GROUPS');
  }
  const twoFactor = str('OIDC_2FA', 'local');
  if (twoFactor !== 'local' && twoFactor !== 'provider') throw new Error(`Invalid OIDC_2FA="${twoFactor}" (expected local or provider)`);
  const label = str('OIDC_LABEL', 'SSO');
  if (label.length > 40) throw new Error('OIDC_LABEL is too long (max 40 characters)');
  return {
    // Kept as written: the provider's "iss" must match it exactly.
    issuer,
    clientId,
    clientSecret,
    scopes,
    label,
    usernameClaim: str('OIDC_USERNAME_CLAIM', 'preferred_username'),
    autoCreate: bool('OIDC_AUTO_CREATE'),
    defaultRole,
    groupsClaim,
    roleGroups,
    twoFactor,
    redirectUri: `${publicUrl}/api/auth/oidc/callback`,
  };
}

export interface MqttConfig {
  /** Broker address: mqtt://, mqtts://, ws:// or wss://, without credentials. */
  url: string;
  username: string | null;
  password: string | null;
  clientId: string;
  /** Root of the published topics, e.g. bambu-controller/<serial>/state. */
  topicPrefix: string;
  /** Home Assistant discovery prefix; null = no discovery messages. */
  discoveryPrefix: string | null;
  /** Extra CA certificate (PEM) for an mqtts/wss broker with a private CA. */
  caFile: string | null;
}

/** A topic level path: no wildcards, no empty levels, no leading or trailing slash. */
const TOPIC_PREFIX = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;

/** MQTT bridge (Home Assistant and other subscribers): off unless MQTT_URL is set. */
function mqtt(): MqttConfig | null {
  const value = optional('MQTT_URL');
  const password = secret('MQTT_PASSWORD', 1);
  if (!value) {
    const set = setWithoutFeature({
      MQTT_USERNAME: '', MQTT_CLIENT_ID: 'bambu-controller', MQTT_TOPIC_PREFIX: 'bambu-controller', MQTT_HA_DISCOVERY: 'true',
      MQTT_DISCOVERY_PREFIX: 'homeassistant', MQTT_CA_FILE: '',
    });
    if (password !== null) set.push('MQTT_PASSWORD');
    if (set.length) throw new Error(`${set.join(', ')} need${set.length === 1 ? 's' : ''} MQTT_URL`);
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid MQTT_URL="${value}" (expected e.g. mqtt://homeassistant.local:1883)`);
  }
  if (!['mqtt:', 'mqtts:', 'ws:', 'wss:'].includes(url.protocol)) {
    throw new Error(`Invalid MQTT_URL="${value}" (expected mqtt://, mqtts://, ws:// or wss://)`);
  }
  if (url.username || url.password) throw new Error('MQTT_URL must not contain credentials: use MQTT_USERNAME and MQTT_PASSWORD');
  const username = optional('MQTT_USERNAME');
  if (password !== null && !username) throw new Error('MQTT_PASSWORD needs MQTT_USERNAME');
  const topicPrefix = str('MQTT_TOPIC_PREFIX', 'bambu-controller');
  if (!TOPIC_PREFIX.test(topicPrefix)) {
    throw new Error(`Invalid MQTT_TOPIC_PREFIX="${topicPrefix}" (letters, digits, - and _, levels separated by /)`);
  }
  const discovery = str('MQTT_HA_DISCOVERY', 'true').toLowerCase();
  if (discovery !== 'true' && discovery !== 'false') throw new Error(`Invalid MQTT_HA_DISCOVERY="${discovery}" (expected true or false)`);
  const discoveryPrefix = str('MQTT_DISCOVERY_PREFIX', 'homeassistant');
  if (!TOPIC_PREFIX.test(discoveryPrefix)) throw new Error(`Invalid MQTT_DISCOVERY_PREFIX="${discoveryPrefix}"`);
  const clientId = str('MQTT_CLIENT_ID', 'bambu-controller');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(clientId)) throw new Error(`Invalid MQTT_CLIENT_ID="${clientId}" (letters, digits, - and _)`);
  return {
    url: url.href.replace(/\/$/, ''),
    username,
    password,
    clientId,
    topicPrefix,
    discoveryPrefix: discovery === 'true' ? discoveryPrefix : null,
    caFile: optional('MQTT_CA_FILE'),
  };
}

export interface DatabaseConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string | null;
  /**
   * null: no TLS (sslmode=disable, the default without a CA file). require:
   * encrypted, server not verified; verify-ca: certificate chain only;
   * verify-full: chain and host name (libpq's meanings).
   */
  ssl: { verify: boolean; checkHostname: boolean; caFile: string | null } | null;
  poolSize: number;
}

const SSL_MODES = ['disable', 'require', 'verify-ca', 'verify-full'];

/**
 * PostgreSQL instead of the SQLite file in DATA_DIR: off unless DATABASE_URL
 * is set. The password stays out of the URL (DATABASE_PASSWORD or its _FILE),
 * like every other secret, so it never shows up where the URL is printed.
 */
function database(): DatabaseConfig | null {
  const value = optional('DATABASE_URL');
  const password = secret('DATABASE_PASSWORD', 1);
  if (!value) {
    const set = setWithoutFeature({ DATABASE_CA_FILE: '', DATABASE_POOL_SIZE: '10' });
    if (password !== null) set.push('DATABASE_PASSWORD');
    if (set.length) throw new Error(`${set.join(', ')} need${set.length === 1 ? 's' : ''} DATABASE_URL`);
    return null;
  }
  const example = 'expected e.g. postgres://bambu@db.lan:5432/bambu';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid DATABASE_URL (${example})`);
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error(`Invalid DATABASE_URL: only PostgreSQL is supported (${example})`);
  if (url.password) throw new Error('DATABASE_URL must not contain the password: use DATABASE_PASSWORD or DATABASE_PASSWORD_FILE');
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!url.hostname || !url.username || !database || database.includes('/')) throw new Error(`Invalid DATABASE_URL: a user, host and database are needed (${example})`);
  for (const key of url.searchParams.keys()) {
    if (key !== 'sslmode') throw new Error(`Invalid DATABASE_URL: unsupported parameter "${key}" (only sslmode)`);
  }
  const caFile = optional('DATABASE_CA_FILE');
  const sslmode = url.searchParams.get('sslmode') ?? (caFile ? 'verify-full' : 'disable');
  if (!SSL_MODES.includes(sslmode)) throw new Error(`Invalid DATABASE_URL sslmode="${sslmode}" (${SSL_MODES.join(', ')})`);
  if (caFile && (sslmode === 'disable' || sslmode === 'require')) throw new Error(`DATABASE_CA_FILE needs sslmode=verify-full (or verify-ca), not ${sslmode}`);
  const port = url.port ? Number(url.port) : 5432;
  return {
    host: url.hostname.replace(/^\[(.*)\]$/, '$1'),
    port,
    database,
    user: decodeURIComponent(url.username),
    password,
    ssl: sslmode === 'disable' ? null : { verify: sslmode !== 'require', checkHostname: sslmode === 'verify-full', caFile },
    poolSize: num('DATABASE_POOL_SIZE', 10, 1),
  };
}

const tlsCertFile = optional('TLS_CERT_FILE');
const publicUrlValue = publicUrl();
const tlsKeyFile = optional('TLS_KEY_FILE');
const dataDir = path.resolve(str('DATA_DIR', './data'));

export const config = {
  port: num('PORT', 8080, 1),
  host: str('HOST', '0.0.0.0'),
  dataDir,
  /**
   * Files kept on this server (library.ts): print files in `prints/` and
   * timelapses in `timelapses/`, each a folder that can be its own volume.
   */
  libraryDir: path.resolve(str('LIBRARY_DIR', path.join(dataDir, 'library'))),
  /** Release version: CI injects APP_VERSION (from semantic-release) into the Docker image. */
  version: str('APP_VERSION', '') || packageVersion(),
  logLevel: str('LOG_LEVEL', 'info'),
  /** Encryption key material for stored secrets (APP_SECRET or APP_SECRET_FILE); null = generate data/secret.key. */
  appSecret: secret('APP_SECRET', 16),
  /** ffmpeg is only needed for RTSPS cameras (X1 / H2 / P2S series). */
  ffmpegPath: str('FFMPEG_PATH', 'ffmpeg'),
  /** Optional built-in HTTPS (otherwise terminate TLS at a reverse proxy). */
  tlsCertFile,
  tlsKeyFile,
  /** X-Forwarded-For entries to believe for the client's IP (see parseTrustProxy). */
  trustProxy: parseTrustProxy(optional('TRUST_PROXY')),
  /** Secure cookies + HSTS: on with built-in HTTPS, or set COOKIE_SECURE=true behind an HTTPS proxy. */
  cookieSecure: bool('COOKIE_SECURE') || Boolean(tlsCertFile && tlsKeyFile),
  /** Absolute session lifetime. */
  sessionTtlMs: num('SESSION_TTL_DAYS', 30, 1) * 24 * 60 * 60 * 1000,
  /** Sessions unused for this long are signed out. */
  sessionIdleMs: num('SESSION_IDLE_HOURS', 72, 1) * 60 * 60 * 1000,
  auditRetentionMs: num('AUDIT_RETENTION_DAYS', 90, 1) * 24 * 60 * 60 * 1000,
  /** Requests per minute per IP for the whole API (camera/SSE streams count once). */
  rateLimitPerMinute: num('RATE_LIMIT_PER_MINUTE', 600, 1),
  /** Lift the LAN-only restriction on printer addresses (e.g. printers reached through a routed VPN). */
  allowPublicPrinterHosts: bool('ALLOW_PUBLIC_PRINTER_HOSTS'),
  /** Extra CA trusted for printer certificates (models signed by another CA). */
  printerExtraCaFile: optional('PRINTER_EXTRA_CA_FILE'),
  /**
   * VAPID "sub" claim: a contact for browser push services (RFC 8292). Apple
   * rejects mailto:…@localhost, so default to the project's URL.
   */
  vapidSubject: str('VAPID_SUBJECT', 'https://github.com/mrquentin/bambu-controller'),
  /** Public address of the app, for links in emails (PUBLIC_URL). */
  publicUrl: publicUrlValue,
  /** Outgoing email; null = no email features (admins hand out links themselves). */
  smtp: smtp(publicUrlValue),
  /** Sign-in by a reverse proxy's header; null = off. */
  proxyAuth: proxyAuth(),
  /** OpenID Connect sign-in; null = off. */
  oidc: oidc(publicUrlValue),
  /** MQTT bridge to the user's broker (Home Assistant discovery); null = off. */
  mqtt: mqtt(),
  /** PostgreSQL server; null = the SQLite file in dataDir. */
  database: database(),
  /** Static frontend build. */
  webDist: path.resolve(import.meta.dirname, '../web/dist'),
};
