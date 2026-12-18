/**
 * Shapes of the HTTP API: what the server sends and the web UI reads.
 * Server code annotates its responses with these types, so a change on one
 * side fails the type check on the other.
 *
 * This file is the contract of the versioned REST API, `/api/v1/...` (see
 * docs/API.md). Within v1, changes must stay backward compatible: add
 * optional request fields and new response fields or endpoints, but never
 * remove or rename a field, change its type or meaning, or tighten what a
 * request accepts. A breaking change needs a new version (`/api/v2`) while v1
 * keeps working. The unversioned `/api/...` paths are the web UI's and serve
 * the same handlers.
 */
import type { CameraKind, CameraSetting, ConnectionStatus } from './printer.ts';

export interface AuthState {
  setupRequired: boolean;
  user: SessionUser | null;
  /** Email is set up (SMTP_HOST): "Forgot password?" and emailed links are available. */
  mail: boolean;
  /** Signed in by the reverse proxy (AUTH_PROXY_HEADER): signing out happens there. */
  proxy: boolean;
  /** OIDC sign-in is set up (OIDC_ISSUER): the label of its sign-in button, else null. */
  oidc: string | null;
}

/**
 * Answer to POST /api/auth/login. With two-factor authentication on, the
 * password alone doesn't sign in: the `challenge` goes back with the code to
 * POST /api/auth/login/2fa within a few minutes.
 */
export type LoginResult =
  | { ok: true }
  | {
      twoFactor: true;
      challenge: string;
      expiresAt: number;
      /**
       * Second factors the account has: a code from the authenticator app
       * (totp) and/or a passkey (POST /api/auth/login/2fa/passkey-options).
       * Recovery codes always work. Absent from older servers: totp.
       */
      methods?: SecondFactorMethod[];
    };

export type SecondFactorMethod = 'totp' | 'passkey';

/** The signed-in user's two-factor authentication (GET /api/auth/2fa). */
export interface TwoFactorStatus {
  enabled: boolean;
  enabledAt: number | null;
  /** Unused recovery codes. */
  recoveryCodesLeft: number;
  /** Registered passkeys (they count as a second factor too). */
  passkeys: number;
  /** The two-factor policy applies to this account's role: the last second factor can't be removed. */
  required: boolean;
  /** The account has a password (accounts created by OIDC or the reverse proxy may not). */
  password: boolean;
}

/** A new authenticator key, waiting for its first code (POST /api/auth/2fa/setup). */
export interface TwoFactorSetup {
  /** Base32, for typing into an authenticator app. */
  secret: string;
  /** otpauth:// URI, the content of the QR code. */
  uri: string;
  /** The URI as an SVG QR code. */
  qrSvg: string;
}

/** Recovery codes: shown once, when created. */
export interface RecoveryCodes {
  recoveryCodes: string[];
}

/**
 * Account roles, from least to most privileged; each role can do everything
 * the ones before it can.
 *  - viewer: watch printers (status, camera, files, history), manage their own account
 *  - operator: also control printers (commands, prints, uploads, deletions)
 *  - admin: also add / edit / remove printers, manage users, read the security log
 */
export const ROLES = ['viewer', 'operator', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/**
 * Which roles must use two-factor authentication (an authenticator app or a
 * passkey): none, admins only, or operators and admins.
 */
export const TWO_FACTOR_POLICIES = ['none', 'admin', 'operator'] as const;
export type TwoFactorPolicy = (typeof TWO_FACTOR_POLICIES)[number];

/** The role needs two-factor authentication under `policy`. */
export const policyCovers = (policy: TwoFactorPolicy, role: Role) => policy !== 'none' && ROLES.indexOf(role) >= ROLES.indexOf(policy);

/** Sign-in settings an admin changes in the app (GET / PUT /api/auth/policy). */
export interface LoginPolicy {
  requireTwoFactor: TwoFactorPolicy;
}

/** OIDC sign-in as configured in the environment (admins, GET /api/auth/policy). */
export interface OidcStatus {
  issuer: string;
  label: string;
  /** Unknown users get an account (OIDC_AUTO_CREATE). */
  autoCreate: boolean;
  defaultRole: Role;
  /** Roles follow the provider's groups (OIDC_GROUPS_CLAIM). */
  groups: boolean;
  /** local: the app's own second factor is asked after OIDC too; provider: the provider's sign-in is trusted. */
  twoFactor: 'local' | 'provider';
  /** To register at the provider. */
  redirectUri: string;
}

export interface LoginPolicyInfo extends LoginPolicy {
  oidc: OidcStatus | null;
}

/** A passkey of the signed-in user (GET /api/auth/passkeys). */
export interface PasskeyInfo {
  id: number;
  name: string;
  /** Host name it works on. */
  rpId: string;
  /** Synced by its provider (iCloud Keychain, Google Password Manager…) rather than bound to one device. */
  backedUp: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

/** Answer to registering a passkey; `recoveryCodes` when it is the account's first second factor (shown once). */
export interface PasskeyRegistered {
  passkey: PasskeyInfo;
  recoveryCodes: string[] | null;
}

/**
 * WebAuthn options as JSON (binary values in base64url), for
 * navigator.credentials.create() / get() after decoding.
 */
export interface PasskeyCreationOptions {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: 'public-key'; alg: number }[];
  timeout: number;
  attestation: 'none';
  excludeCredentials: { type: 'public-key'; id: string; transports?: string[] }[];
  authenticatorSelection: { residentKey: 'required'; requireResidentKey: true; userVerification: 'required' };
}

export interface PasskeyRequestOptions {
  challenge: string;
  rpId: string;
  timeout: number;
  allowCredentials: { type: 'public-key'; id: string; transports?: string[] }[];
  userVerification: 'required';
}

/** A WebAuthn credential as sent back by the browser (binary values in base64url). */
export interface PasskeyAttestation {
  id: string;
  type: 'public-key';
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
}

export interface PasskeyAssertion {
  id: string;
  type: 'public-key';
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string | null };
}

/** An account at the OIDC provider linked to the signed-in user (GET /api/auth/oidc/identities). */
export interface OidcIdentityInfo {
  id: number;
  issuer: string;
  email: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export const hasRole = (user: { role: Role } | null | undefined, needed: Role) =>
  !!user && ROLES.indexOf(user.role) >= ROLES.indexOf(needed);

export interface SessionUser {
  id: number;
  username: string;
  role: Role;
  /** Optional; signs in like the username and receives password resets. */
  email: string | null;
  /**
   * The two-factor policy applies to this account but it has no second
   * factor yet: until one is set up, the session can only do that.
   */
  twoFactorSetupRequired?: boolean;
}

export interface UserInfo {
  id: number;
  username: string;
  role: Role;
  email: string | null;
  createdAt: number;
  /** Two-factor authentication (authenticator app) is on. */
  twoFactor: boolean;
  /** Registered passkeys. */
  passkeys: number;
  /** Linked to an account at the OIDC provider. */
  sso: boolean;
  /** The two-factor policy applies to the role, but the account has no second factor yet. */
  twoFactorMissing: boolean;
  /** Most recent activity of any of the user's sessions; null when signed out everywhere. */
  lastSeenAt: number | null;
  /** The identity provider's groups refused the account: it can't sign in until they let it in or an admin restores it. */
  accessRevoked: boolean;
}

/**
 * A one-time account link: an invitation to create an account with a given
 * role, or a password reset for an existing user. Only a hash of the token is
 * stored; the link itself is shown once, when it is created.
 */
export type AccountLinkKind = 'invite' | 'reset';

export interface AccountLinkInfo {
  /** Short, non-reversible id (not the stored token hash). */
  id: string;
  kind: AccountLinkKind;
  /** Invitations: the role of the account it creates. */
  role: Role | null;
  /** Password resets: the account it applies to. */
  username: string | null;
  /** Invitations sent by email: the address, which the new account gets. */
  email: string | null;
  note: string | null;
  /** null for resets the user requested ("Forgot password?"). */
  createdBy: string | null;
  createdAt: number;
  expiresAt: number;
}

/** Answer to creating a link: the secret token, only ever sent this once. */
export interface CreatedAccountLink {
  token: string;
  link: AccountLinkInfo;
  /** The address it was emailed to, if it was. */
  emailedTo: string | null;
}

/** What an anonymous visitor holding a valid link may know about it. */
export interface AccountLinkPreview {
  kind: AccountLinkKind;
  role: Role | null;
  username: string | null;
  /** Invitations sent by email: the new account's address (fixed). */
  email: string | null;
  expiresAt: number;
}

export interface SessionInfo {
  /** Short, non-reversible id (not the stored token hash). */
  id: string;
  createdAt: number;
  lastSeenAt: number;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}

/**
 * A personal API token, for scripts and integrations (Home Assistant, …): sent
 * as `Authorization: Bearer <token>`. Only a hash of the token is stored; the
 * token itself is shown once, when it is created.
 */
export interface ApiTokenInfo {
  id: number;
  name: string;
  /** The first characters of the token, to recognize it (`bc_AbCd`). */
  hint: string;
  /**
   * The most the token may do. A request made with it gets the lesser of this
   * and its owner's current role, so demoting the owner limits the token too.
   */
  role: Role;
  /** The owner's account. */
  username: string;
  createdAt: number;
  /** null: never expires. */
  expiresAt: number | null;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
}

/** Answer to creating a token: the secret, only ever sent this once. */
export interface CreatedApiToken {
  token: string;
  info: ApiTokenInfo;
}

export interface AuditRecord {
  id: number;
  at: number;
  username: string | null;
  ip: string | null;
  action: string;
  outcome: 'success' | 'failure' | 'blocked';
  detail: Record<string, unknown> | null;
}

/** A configured printer, without its access code. */
export interface PrinterInfo {
  id: number;
  name: string;
  model: string;
  serial: string;
  ip: string;
  camera: CameraSetting;
  /** 1 = verify the printer's TLS certificate against the Bambu CA (CN = serial). */
  tls_verify: number;
  created_at: number;
}

export interface ConnectionInfo {
  status: ConnectionStatus;
  error: string | null;
  lastReportAt: number;
  /** Online, but no report for a while: shown values may be outdated. */
  stale: boolean;
  /** Epoch ms of the next reconnect attempt, if one is scheduled. */
  nextRetryAt: number | null;
}

/** One entry of a printer's list (GET /api/printers). */
export interface PrinterSummary {
  printer: PrinterInfo;
  connection: ConnectionInfo;
  gcodeState: string | null;
  percent: number | null;
  remainingMinutes: number | null;
  layer: number | null;
  totalLayers: number | null;
  task: string | null;
  nozzle: number | null;
  nozzleTarget: number | null;
  bed: number | null;
  bedTarget: number | null;
  /** Chamber temperature, when the printer reports one. */
  chamber: number | null;
  /** How the camera is reached ('none': no camera to show). */
  camera: CameraKind;
  hmsCount: number;
}

export interface FirmwareModule {
  name: string;
  project_name?: string;
  sw_ver?: string;
  hw_ver?: string;
  sn?: string;
}

export interface CommandLogEntry {
  at: number;
  direction: 'out' | 'in';
  command: string;
  payload: unknown;
}

/** Full printer view: GET /api/printers/:id and every live update. */
export interface PrinterDetail {
  printer: PrinterInfo;
  connection: ConnectionInfo;
  /** The printer's accumulated push_status report. */
  state: Record<string, any>;
  modules: FirmwareModule[];
  log: CommandLogEntry[];
  camera: { kind: CameraKind; error: string | null };
  capabilities: { chamberControl: boolean };
}

export interface DiscoveredPrinter {
  serial: string;
  ip: string;
  name: string;
  modelCode: string;
  model: string;
  connectMode: string | null;
  signal: string | null;
  alreadyAdded: boolean;
}

export interface RemoteFile {
  name: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: string | null;
}

/** Objects of the running print that can be skipped. */
export interface JobObjects {
  file: string;
  plate: number;
  objects: { id: number; name: string; skipped: boolean }[];
  hasPlateImage: boolean;
  hasPickMap: boolean;
}

export type JobStatus = 'running' | 'paused' | 'finished' | 'failed' | 'interrupted';

/** The job hasn't ended yet: the history recorder still writes to it. */
export const jobOpen = (status: JobStatus) => status === 'running' || status === 'paused';

export interface PrintJob {
  id: number;
  printerId: number | null;
  printerName: string;
  task: string | null;
  gcodeFile: string | null;
  status: JobStatus;
  startedAt: number;
  endedAt: number | null;
  /** Already running when the app first saw it: the real start is earlier. */
  observedMidway: boolean;
  totalLayers: number | null;
  lastLayer: number | null;
  lastPercent: number | null;
  printError: number | null;
  pausedMs: number;
  /** Time spent printing (excluding pauses); for open jobs, up to now. */
  durationMs: number;
  /** The project's plate, and the slicer's time estimate (seconds), when its file was read. */
  plate: number | null;
  estimatedS: number | null;
  /** Grams used, filament and energy costs: set when the job ends (null when unknown). */
  usedG: number | null;
  filamentCost: number | null;
  energyKwh: number | null;
  energyCost: number | null;
  /** Path of the job's timelapse on the printer's storage. */
  timelapse: string | null;
  /** Path of the job's timelapse in the library, once it was moved there. */
  libraryTimelapse: string | null;
  filaments: JobFilament[];
}

/** Filament of one slicer slot of a job. */
export interface JobFilament {
  slot: number;
  material: string | null;
  color: string | null;
  plannedG: number;
  /** null until the job ends. */
  usedG: number | null;
  tray: number | null;
  spoolId: number | null;
  spoolName: string | null;
  cost: number | null;
}

export interface JobPage {
  jobs: PrintJob[];
  total: number;
}

export interface JobStats {
  total: number;
  byStatus: Record<JobStatus, number>;
  /**
   * finished / (finished + failed). Interrupted jobs are left out: their
   * outcome is unknown (the app lost track of them). null without data.
   */
  successRate: number | null;
  /** Printing time of ended jobs, pauses excluded. */
  printTimeMs: number;
  /** Filament used by ended jobs (grams), and costs where known. */
  usedG: number;
  filamentCost: number;
  energyKwh: number;
  energyCost: number;
}

export interface HistoryStats extends JobStats {
  printers: (JobStats & { printerId: number | null; printerName: string })[];
}

/** Notified job events, in display order. Each has an `on_<event>` column in push_subscriptions (migrations.ts). */
export const PUSH_EVENTS = ['finished', 'failed', 'paused', 'hms', 'started'] as const;
export type PushEventKind = (typeof PUSH_EVENTS)[number];
export type PushPreferences = Record<PushEventKind, boolean>;

/** What a settings backup holds. */
export interface BackupCounts {
  users: number;
  printers: number;
  printJobs: number;
  pushSubscriptions: number;
}

/** Answer to restoring a backup. Every session was ended, the caller's included. */
export interface BackupRestoreResult {
  ok: true;
  counts: BackupCounts;
  /** When the backup was made (epoch ms). */
  createdAt: number;
}

/** A device subscribed to push notifications. */
export interface PushDevice {
  id: number;
  /** SHA-256 of the endpoint, so a browser recognizes its own subscription. */
  fingerprint: string;
  service: string;
  userAgent: string | null;
  createdAt: number;
  lastSuccessAt: number | null;
  preferences: PushPreferences;
}

/** Services an admin can send printer notifications to, besides browser push. */
export const CHANNEL_TYPES = ['ntfy', 'gotify', 'discord', 'telegram', 'webhook'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

/** A notification channel as the API shows it: secret settings are never sent back. */
export interface NotificationChannel {
  id: number;
  name: string;
  type: ChannelType;
  enabled: boolean;
  /** The channel's settings that aren't secret (see CHANNEL_FIELDS). */
  settings: Record<string, string>;
  /** Secret settings that have a value. */
  secretsSet: string[];
  events: PushPreferences;
  createdAt: number;
  lastSuccessAt: number | null;
  /** Why the last delivery failed; cleared by the next success. */
  lastError: string | null;
  lastErrorAt: number | null;
}

/**
 * Body of POST /api/notification-channels and PUT /api/notification-channels/:id.
 * On edit, a secret setting left blank keeps the stored one (same type only).
 */
export interface NotificationChannelRequest {
  name: string;
  type: ChannelType;
  enabled: boolean;
  settings: Record<string, string>;
  events: PushPreferences;
}

/** Integrations set up from the environment (Settings → Integrations, admins). */
export interface IntegrationsStatus {
  mqtt: {
    enabled: boolean;
    /** Broker address without credentials. */
    url: string | null;
    connected: boolean;
    error: string | null;
    topicPrefix: string | null;
    /** Home Assistant discovery prefix, or null when discovery is off. */
    discoveryPrefix: string | null;
  };
  metrics: {
    /** Path of the Prometheus endpoint (also under /api/v1). */
    path: string;
  };
}

// ---------------------------------------------------------------- filament, costs, projects, timelapses

/** Prices used for job costs (Settings → Costs), in `currency`. */
export interface CostSettings {
  /** ISO 4217 code, e.g. EUR. */
  currency: string;
  /** Filament price per kg for spools without a price of their own. */
  filamentPerKg: number | null;
  /** Electricity price per kWh. */
  energyPerKwh: number | null;
}

export interface PrinterPower {
  id: number;
  name: string;
  model: string;
  /** Average power draw while printing (watts). */
  powerW: number | null;
}

/** GET /api/costs. */
export interface CostsInfo extends CostSettings {
  printers: PrinterPower[];
}

/** PUT /api/costs (admins). */
export interface CostsRequest extends CostSettings {
  printers: { id: number; powerW: number | null }[];
}

export interface Spool {
  id: number;
  name: string | null;
  brand: string | null;
  material: string;
  /** #RRGGBB */
  color: string;
  /** Net filament weight of a full spool. */
  weightG: number;
  remainingG: number;
  /** What the spool cost, in the cost settings' currency. */
  price: number | null;
  /** Where it is loaded: a printer and its tray (see `trayId`), or nowhere. */
  printerId: number | null;
  printerName: string | null;
  tray: number | null;
  /** RFID tag of a Bambu spool, learned when it was assigned to a tray that reported it. */
  tagUid: string | null;
  notes: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  /** Used up or put away: hidden from the active list. */
  archivedAt: number | null;
}

/** Body of POST /api/spools and PUT /api/spools/:id. */
export interface SpoolRequest {
  name: string | null;
  brand: string | null;
  material: string;
  color: string;
  weightG: number;
  remainingG: number;
  price: number | null;
  notes: string | null;
  archived: boolean;
}

/** Body of PUT /api/spools/:id/location: null printer = unload. */
export interface SpoolLocation {
  printerId: number | null;
  tray: number | null;
}

/** A filament holder of a printer: an AMS tray or the external spool (254). */
export interface PrinterTray {
  tray: number;
  /** "AMS 1 · 2", "AMS HT 1", "External". */
  label: string;
  /** What the printer reports in it (null: empty or unknown). */
  material: string | null;
  color: string | null;
  remainPercent: number | null;
  /** Product name the printer reports (e.g. "PLA Basic"), and whether the spool has an RFID tag. */
  name: string | null;
  tagged: boolean;
  /** Net weight of a full spool as the printer reports it (Bambu spools). */
  reportedWeightG: number | null;
  /** The spool assigned to it in the inventory. */
  spool: Pick<Spool, 'id' | 'name' | 'brand' | 'material' | 'color' | 'remainingG' | 'weightG'> & { pricePerG: number | null } | null;
}

/** Body of POST /api/filament/import: trays whose filament to add to the inventory. */
export interface TrayImportRequest {
  trays: { printerId: number; tray: number }[];
}

/** GET /api/filament/trays: every printer's trays, for assigning spools. */
export interface PrinterTrays {
  printerId: number;
  printerName: string;
  online: boolean;
  trays: PrinterTray[];
}

/** One slicer filament of a plate. */
export interface ProjectFilament {
  /** Slicer filament number (1-based): the index in ams_mapping. */
  slot: number;
  material: string | null;
  color: string | null;
  usedG: number;
  usedM: number | null;
}

export interface ProjectPlate {
  index: number;
  /** Slicer estimate, seconds. */
  predictionS: number | null;
  weightG: number | null;
  /** Model the plate was sliced for (name, or the raw code when unknown). */
  printerModel: string | null;
  nozzleDiameter: number | null;
  objects: number;
  filaments: ProjectFilament[];
  thumbnail: boolean;
}

/** GET /api/printers/:id/files/project: what printing a project file involves. */
export interface ProjectPreview {
  path: string;
  plates: ProjectPlate[];
  printer: { model: string; nozzleDiameter: number | null; powerW: number | null };
  trays: PrinterTray[];
  costs: CostSettings;
}

export interface Timelapse {
  name: string;
  path: string;
  size: number;
  modifiedAt: string | null;
  /** Path of its thumbnail (X1 series), if the printer made one. */
  thumbnail: string | null;
  /** The history entry it was recorded for. */
  job: { id: number; task: string | null; status: JobStatus; startedAt: number } | null;
}

/** A timelapse moved to the library (kept on this server, see /api/library). */
export interface LibraryTimelapse extends Timelapse {
  /** The printer it was recorded on: its job's, or the printer named like its folder. */
  printerId: number | null;
  /** Its folder under /timelapses (one per printer, named after it). */
  folder: string;
}

/** How full the library is: per folder (/prints, /timelapses), with the disk it is on. */
export interface LibraryUsage {
  folders: { path: string; files: number; bytes: number; freeBytes: number | null; totalBytes: number | null }[];
}

/** Moving a file from a printer to the library (`{ path }`). */
export interface LibraryMoveResult {
  /** Where it was saved in the library. */
  path: string;
}

/** Moving several files at once (`{ paths }`): what was moved where, and what failed and why. */
export interface LibraryMoveManyResult {
  moved: { from: string; to: string }[];
  /** `status`: the HTTP status the error would have on its own (404 gone, 409 being printed…). */
  failed: { from: string; error: string; status: number }[];
}

/** A move to the library in progress on a printer (polled while it runs). */
export interface LibraryMoveProgress {
  /** Files in the batch, and how many are done (moved or failed). */
  total: number;
  done: number;
  /** The file being copied, its bytes so far and its size. */
  current: string | null;
  bytes: number;
  size: number;
}
