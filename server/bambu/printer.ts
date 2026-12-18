import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import type { CommandLogEntry, ConnectionInfo, FirmwareModule, PrinterDetail, PrinterInfo, PrinterSummary } from '../../shared/api.ts';
import type { ConnectionStatus } from '../../shared/printer.ts';
import { HttpError } from '../http-error.ts';
import { log } from '../log.ts';
import * as cmd from './commands.ts';
import { cameraKindFor } from './models.ts';
import { nextDelay } from './backoff.ts';
import { JobTracker, jobSnapshot, type PrinterEvent } from './job-events.ts';
import { describeTlsError, printerTlsOptions, type PrinterEndpoint } from './tls.ts';

/** Reconnect and silence-detection timings (ms). */
export interface ConnectionTiming {
  /** Lowest retry delay; the ceiling doubles per failed attempt. */
  retryBaseMs: number;
  /** Highest retry delay (used right away after an authentication failure). */
  retryCapMs: number;
  /** A connection that kept reporting this long resets the backoff. */
  stableAfterMs: number;
  /** Ask for a full status (`pushall`) after this much silence, then at most once per this period. */
  pushallAfterMs: number;
  /** Flag the data as stale after this much silence. */
  staleAfterMs: number;
  /** Drop and re-open the connection after this much silence. */
  reconnectAfterMs: number;
  /** How often the silence watchdog runs while connected. */
  watchdogMs: number;
}

export const DEFAULT_TIMING: ConnectionTiming = {
  retryBaseMs: 2_000,
  retryCapMs: 60_000,
  stableAfterMs: 60_000,
  pushallAfterMs: 30_000,
  staleAfterMs: 60_000,
  reconnectAfterMs: 150_000,
  watchdogMs: 5_000,
};

const AUTH_ERROR = /Not authorized|Bad username or password|Connection refused: Not/i;

const reportTopic = (serial: string) => `device/${serial}/report`;
const requestTopic = (serial: string) => `device/${serial}/request`;

/** MQTT over TLS on 8883, user "bblp", password = access code. Reconnects are left to the caller. */
function mqttOptions(target: PrinterEndpoint, clientId: string, connectTimeout: number): IClientOptions {
  return {
    protocol: 'mqtts',
    host: target.ip,
    port: 8883,
    username: 'bblp',
    password: target.access_code,
    clientId: `${clientId}-${crypto.randomBytes(4).toString('hex')}`,
    protocolVersion: 4,
    keepalive: 30,
    connectTimeout,
    reconnectPeriod: 0,
    ...printerTlsOptions(target),
  };
}

type Listener = (...args: any[]) => void;

/**
 * Tracks the listeners this app adds to an mqtt.js client, so closing it
 * removes only those: `removeAllListeners()` would also drop mqtt.js's own
 * 'close' handler, which clears its connect timer (a failed TLS handshake then
 * kept the process busy for `connectTimeout`).
 */
function listenTo(client: MqttClient) {
  const own: [string, Listener][] = [];
  return {
    on(event: string, listener: Listener) {
      own.push([event, listener]);
      client.on(event as 'connect', listener);
    },
    discard() {
      for (const [event, listener] of own) client.removeListener(event as 'connect', listener);
      client.on('error', () => {});
      client.end(true);
    },
  };
}

const unreachable = (ip: string) => `No answer from ${ip}:8883 — is the printer on and in LAN mode?`;

/** What went wrong with an MQTT connection, in the user's terms. */
function describeMqttError(err: Error, ip: string): { message: string; authFailed: boolean } {
  const msg = err.message || String(err);
  const authFailed = AUTH_ERROR.test(msg);
  const message =
    describeTlsError(err) ??
    (authFailed
      ? 'Wrong access code (it changes when LAN mode is toggled).'
      : /connack timeout|ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|ENETUNREACH/i.test(msg)
        ? unreachable(ip)
        : msg);
  return { message, authFailed };
}

/**
 * One-shot credential check used before saving a printer: connect over MQTT,
 * subscribe to the report topic and wait for the first message.
 */
export function testConnection(target: PrinterEndpoint, timeoutMs = 12_000) {
  return new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
    const client = mqtt.connect(mqttOptions(target, 'bambu-web-test', timeoutMs));
    const listeners = listenTo(client);
    let connected = false;
    limitPacketSize(client, () => finish({ ok: false, error: TOO_LARGE }));
    const finish = (result: { ok: true } | { ok: false; error: string }) => {
      clearTimeout(timer);
      listeners.discard();
      resolve(result);
    };
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          error: connected ? 'Connected, but the printer sent no data — check the serial number.' : unreachable(target.ip),
        }),
      timeoutMs,
    );
    listeners.on('connect', () => {
      connected = true;
      client.subscribe(reportTopic(target.serial), (err) => {
        if (err) return finish({ ok: false, error: `Subscribe failed: ${err.message}` });
        client.publish(requestTopic(target.serial), JSON.stringify(cmd.pushAll()));
      });
    });
    listeners.on('message', () => finish({ ok: true }));
    listeners.on('error', (err) => finish({ ok: false, error: describeMqttError(err, target.ip).message }));
  });
}

/** A configured printer, with its access code. */
type PrinterSettings = PrinterInfo & PrinterEndpoint;

type Json = Record<string, any>;

function isPlainObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Limits on what a printer (or an impostor, when TLS verification is off) can
 * make this server hold and forward to every browser. A full X1/H2 `pushall`
 * is 10-40 KB with well under 2 000 values, nested about 6 levels deep.
 */
/** Largest MQTT packet accepted from a printer; mqtt.js would otherwise buffer up to 256 MB. */
export const MAX_PACKET_BYTES = 1024 * 1024;
/** Objects and arrays nested deeper than this are dropped from reports. */
export const MAX_STATE_DEPTH = 32;
/** Values (objects, arrays and primitives) taken from one report. */
export const MAX_REPORT_ENTRIES = 10_000;
/** Values in the accumulated state; past this it restarts from the latest report. */
export const MAX_STATE_ENTRIES = 20_000;

/** How many values merging may still write (shared down the recursion). */
interface Budget {
  left: number;
}

const DROP = Symbol('drop');

/** A copy of a report value, cut at MAX_STATE_DEPTH and at the budget, without prototype keys. */
function prune(value: unknown, depth: number, budget: Budget): unknown {
  if (value === null || typeof value !== 'object') {
    budget.left--;
    return value;
  }
  if (depth >= MAX_STATE_DEPTH) return DROP;
  budget.left--;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (budget.left <= 0) break;
      const copy = prune(item, depth + 1, budget);
      out.push(copy === DROP ? null : copy); // keep indices stable
    }
    return out;
  }
  const out: Json = {};
  for (const key in value) {
    if (budget.left <= 0) break;
    if (!Object.hasOwn(value, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const copy = prune((value as Json)[key], depth + 1, budget);
    if (copy !== DROP) out[key] = copy;
  }
  return out;
}

/** Values kept from a command reply or firmware list (logged and sent to browsers). */
const MAX_LOGGED_ENTRIES = 2_000;

/** A pruned copy of a report fragment, holding at most `maxEntries` values. */
function bounded<T>(value: T, maxEntries = MAX_LOGGED_ENTRIES): T {
  const copy = prune(value, 0, { left: maxEntries });
  return (copy === DROP ? null : copy) as T;
}

/** Values in `value`, counting at most `max` + 1 of them. */
export function countEntries(value: unknown, max = Infinity): number {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length && count <= max) {
    const v = stack.pop();
    count++;
    if (v !== null && typeof v === 'object') for (const child of Object.values(v)) stack.push(child);
  }
  return count;
}

/**
 * P1/A1 printers only send fields that changed, so reports must be merged
 * into the accumulated state. Arrays are replaced wholesale, except the AMS
 * unit list which is merged per unit id (partial AMS updates are common).
 * `depth` is the depth of `target` in the state; values deeper than
 * MAX_STATE_DEPTH and past the `budget` are dropped.
 */
export function mergeState(target: Json, patch: Json, depth = 0, budget: Budget = { left: MAX_REPORT_ENTRIES }) {
  for (const key in patch) {
    if (budget.left <= 0) return;
    if (!Object.hasOwn(patch, key)) continue;
    // Reports come from the network; a printer (or an impostor, when TLS
    // verification is off) must not be able to pollute prototypes. JSON.parse
    // keeps `__proto__` as an own key. Explicit comparisons (not a Set lookup)
    // so CodeQL recognises the guard; only own properties are merged into.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const value = patch[key];
    if (isPlainObject(value) && Object.hasOwn(target, key) && isPlainObject(target[key])) {
      if (depth + 1 >= MAX_STATE_DEPTH) continue;
      budget.left--;
      mergeState(target[key], value, depth + 1, budget);
    } else if (key === 'ams' && Array.isArray(value)) {
      if (depth + 1 >= MAX_STATE_DEPTH) continue;
      target[key] = mergeAmsUnits(Array.isArray(target[key]) ? target[key] : [], value, depth + 1, budget);
    } else if (value !== undefined) {
      const copy = prune(value, depth + 1, budget);
      if (copy !== DROP) target[key] = copy;
    }
  }
}

/** The objects of `list` by their `id` (the first one wins). */
function byId(list: unknown[]): Map<unknown, Json> {
  const map = new Map<unknown, Json>();
  for (const item of list) if (isPlainObject(item) && !map.has(item.id)) map.set(item.id, item);
  return map;
}

/** The AMS unit list (at `depth`), merged per unit id and per tray id; entries that aren't objects are dropped. */
function mergeAmsUnits(previous: unknown[], units: unknown[], depth: number, budget: Budget): Json[] {
  budget.left--;
  const out: Json[] = [];
  const previousById = byId(previous);
  for (const unit of units) {
    if (budget.left <= 0) break;
    if (!isPlainObject(unit)) continue;
    const prev = previousById.get(unit.id);
    // Copying the previous unit counts too (a report could repeat its id many times).
    if (prev) budget.left -= countEntries(prev, budget.left);
    if (budget.left <= 0) break;
    const { tray, ...rest } = unit;
    // A copy: the previous unit may be shared with an older snapshot.
    const merged: Json = prev ? structuredClone(prev) : {};
    budget.left--;
    mergeState(merged, rest, depth + 1, budget);
    if (Array.isArray(tray) && depth + 2 < MAX_STATE_DEPTH) {
      const prevTrays = byId(Array.isArray(merged.tray) ? merged.tray : []);
      const trays: Json[] = [];
      budget.left--;
      for (const t of tray) {
        if (budget.left <= 0) break;
        if (!isPlainObject(t)) continue;
        const copy = prune(t, depth + 3, budget);
        if (copy === DROP) continue;
        const prevTray = prevTrays.get(t.id);
        if (prevTray) budget.left -= Object.keys(prevTray).length;
        trays.push(prevTray ? { ...prevTray, ...(copy as Json) } : (copy as Json));
      }
      merged.tray = trays;
    } else if (!Array.isArray(merged.tray)) {
      delete merged.tray;
    }
    out.push(merged);
  }
  return out;
}

/**
 * `report` merged into `state`. When the accumulated state outgrows
 * MAX_STATE_ENTRIES (a printer inventing new keys forever), it restarts from
 * the report alone, which is itself capped at MAX_REPORT_ENTRIES.
 */
export function mergeReport(state: Json, report: Json): { state: Json; reset: boolean } {
  mergeState(state, report);
  if (countEntries(state, MAX_STATE_ENTRIES) <= MAX_STATE_ENTRIES) return { state, reset: false };
  const fresh: Json = {};
  mergeState(fresh, report);
  return { state: fresh, reset: true };
}

/**
 * Follows the MQTT framing of the bytes a printer sends (fixed header byte,
 * Remaining Length, then that many bytes) and returns false as soon as a
 * packet announces more than `max` bytes, before mqtt.js buffers it whole
 * (mqtt.js only enforces a maximum packet size for MQTT 5; printers speak 3.1.1).
 */
export function mqttPacketSizeGuard(max: number): (chunk: Uint8Array) => boolean {
  let skip = 0; // bytes of the current packet still to pass
  let lengthBytes = -1; // -1: a fixed header byte comes next; else Remaining Length bytes read
  let length = 0;
  let failed = false;
  return (chunk) => {
    let i = 0;
    while (!failed && i < chunk.length) {
      if (skip > 0) {
        const n = Math.min(skip, chunk.length - i);
        skip -= n;
        i += n;
        continue;
      }
      const byte = chunk[i++];
      if (lengthBytes < 0) {
        lengthBytes = 0;
        length = 0;
        continue;
      }
      length += (byte & 0x7f) * 128 ** lengthBytes++;
      if (byte & 0x80) {
        if (lengthBytes >= 4) failed = true; // malformed: at most 4 length bytes
        continue;
      }
      lengthBytes = -1;
      if (length > max) failed = true;
      skip = length;
    }
    return !failed;
  };
}

const TOO_LARGE = `The printer sent an MQTT packet over ${MAX_PACKET_BYTES / 1024 / 1024} MB; the connection was closed.`;

/** Ends the client's connection when the printer sends a packet over MAX_PACKET_BYTES. */
function limitPacketSize(client: MqttClient, onTooLarge: () => void) {
  const stream = client.stream as (MqttClient['stream'] & { destroy?: () => void }) | undefined;
  if (typeof stream?.on !== 'function') return; // test doubles
  const fits = mqttPacketSizeGuard(MAX_PACKET_BYTES);
  const onData = (chunk: Uint8Array) => {
    if (fits(chunk)) return;
    stream.removeListener('data', onData);
    onTooLarge();
    stream.destroy?.();
  };
  stream.on('data', onData);
}

/**
 * One persistent MQTT connection per printer. Emits `update` on any change and
 * `event` (a `PrinterEvent`) when a print job starts, pauses, ends or raises an HMS alert.
 */
export class PrinterConnection extends EventEmitter {
  row: PrinterSettings;
  status: ConnectionStatus = 'offline';
  error: string | null = null;
  state: Json = {};
  modules: FirmwareModule[] = [];
  lastReportAt = 0;
  /** Connected, but the printer has not reported for `staleAfterMs`. */
  stale = false;
  /** When the next reconnect attempt is scheduled (0 = none pending). */
  nextRetryAt = 0;
  log: CommandLogEntry[] = [];
  private client: MqttClient | null = null;
  private mqttListeners: ReturnType<typeof listenTo> | null = null;
  private readonly jobs = new JobTracker();
  private readonly timing: ConnectionTiming;
  private readonly connectFn: (options: IClientOptions) => MqttClient;
  private readonly rng: () => number;
  /** Consecutive failed connections (reset once a connection proved stable). */
  private attempt = 0;
  private authFailed = false;
  private connectedAt = 0;
  private lastPushallAt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private lastProblemAt = -Infinity;
  private suppressedProblems = 0;

  constructor(
    row: PrinterSettings,
    options: {
      timing?: Partial<ConnectionTiming>;
      /** MQTT client factory (tests). */
      connect?: (options: IClientOptions) => MqttClient;
      random?: () => number;
    } = {},
  ) {
    super();
    this.row = row;
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.connectFn = options.connect ?? ((o) => mqtt.connect(o));
    this.rng = options.random ?? Math.random;
    this.setMaxListeners(100);
  }

  start() {
    this.stop();
    this.attempt = 0;
    this.authFailed = false;
    this.error = null;
    this.connect();
  }

  stop() {
    this.clearRetry();
    this.teardownClient();
    this.stale = false;
    this.setStatus('offline');
  }

  /** Open a fresh MQTT client; every attempt goes through `retryLater()` so it can back off. */
  private connect() {
    this.clearRetry();
    this.teardownClient();
    if (this.status !== 'error') this.setStatus('connecting');
    const client = this.connectFn(mqttOptions(this.row, 'bambu-web', 10_000));
    const listeners = listenTo(client);
    this.client = client;
    this.mqttListeners = listeners;
    limitPacketSize(client, () => {
      if (this.client !== client) return;
      this.error = TOO_LARGE;
      this.setStatus('error');
      this.retryLater();
    });

    listeners.on('connect', () => {
      this.error = null;
      this.authFailed = false;
      this.connectedAt = this.lastPushallAt = Date.now();
      this.setStatus('online');
      this.startWatchdog();
      client.subscribe(reportTopic(this.row.serial), { qos: 0 }, (err) => {
        if (this.client !== client) return;
        if (err) {
          this.error = `Subscribe failed: ${err.message}`;
          this.setStatus('error');
          this.retryLater();
          return;
        }
        void this.send(cmd.getVersion()).catch(() => {});
        void this.send(cmd.pushAll()).catch(() => {});
      });
    });

    listeners.on('message', (_topic, payload) => this.handleMessage(payload));

    listeners.on('error', (err) => {
      ({ message: this.error, authFailed: this.authFailed } = describeMqttError(err, this.row.ip));
      this.setStatus('error');
      // Normally followed by 'close'; don't rely on it.
      if (!client.connected) this.retryLater();
    });

    listeners.on('close', () => {
      if (this.status !== 'error') this.setStatus('offline');
      this.retryLater();
    });
  }

  private retryLater() {
    this.teardownClient();
    this.stale = false;
    if (this.status === 'online' || this.status === 'connecting') this.setStatus('offline');
    if (this.retryTimer) return;
    const delay = nextDelay(this.attempt, this.rng, {
      base: this.timing.retryBaseMs,
      cap: this.timing.retryCapMs,
      authFailed: this.authFailed,
    });
    this.attempt++;
    this.nextRetryAt = Date.now() + delay;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.nextRetryAt = 0;
      this.connect();
      this.emit('update');
    }, delay);
    this.emit('update');
  }

  private clearRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.nextRetryAt = 0;
  }

  private teardownClient() {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.mqttListeners?.discard();
    this.mqttListeners = null;
    this.client = null;
  }

  private startWatchdog() {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = setInterval(() => this.checkSilence(), this.timing.watchdogMs);
  }

  /**
   * The socket can stay open while the printer stopped reporting (Wi-Fi drop,
   * printer asleep). P1/A1 only send deltas, so first ask for a full status
   * (like Bambu Handy), then flag the data as stale, then force a reconnect.
   */
  private checkSilence(now = Date.now()) {
    if (!this.client || this.status !== 'online') return;
    const t = this.timing;
    const silentFor = now - Math.max(this.lastReportAt, this.connectedAt);
    if (silentFor >= t.reconnectAfterMs) {
      this.error = `No data from the printer for ${Math.round(silentFor / 1000)} s, reconnecting.`;
      this.retryLater();
      return;
    }
    if (silentFor >= t.staleAfterMs && !this.stale) {
      this.stale = true;
      this.emit('update');
    }
    if (silentFor >= t.pushallAfterMs && now - this.lastPushallAt >= t.pushallAfterMs) {
      this.lastPushallAt = now;
      void this.send(cmd.pushAll()).catch(() => {});
    }
  }

  /** Reconfigure after an edit (IP / access code / serial may have changed). */
  update(row: PrinterSettings) {
    const reconnect =
      row.ip !== this.row.ip ||
      row.access_code !== this.row.access_code ||
      row.serial !== this.row.serial ||
      row.tls_verify !== this.row.tls_verify;
    this.row = row;
    if (reconnect) {
      this.state = {};
      this.modules = [];
      this.jobs.reset();
      this.start();
    } else {
      this.emit('update');
    }
  }

  async send(payload: cmd.Command): Promise<void> {
    const client = this.client;
    if (!client || !client.connected) throw new HttpError(503, 'Printer is not connected');
    this.pushLog('out', payload);
    try {
      await client.publishAsync(requestTopic(this.row.serial), JSON.stringify(payload), { qos: 0 });
    } catch (err) {
      throw new HttpError(503, (err as Error).message);
    }
  }

  private handleMessage(payload: Buffer) {
    let json: unknown;
    try {
      json = JSON.parse(payload.toString('utf8'));
    } catch {
      return;
    }
    // `null`, numbers and arrays are valid JSON but no report.
    if (!isPlainObject(json)) return;
    // A malformed report must not take the server down: mqtt.js emits
    // 'message' synchronously, so an exception here would be uncaught.
    try {
      this.applyReport(json);
    } catch (err) {
      this.reportProblem('failed to process a printer report', err);
    }
  }

  private applyReport(json: Json) {
    this.lastReportAt = Date.now();
    this.stale = false;
    if (this.attempt > 0 && this.lastReportAt - this.connectedAt >= this.timing.stableAfterMs) this.attempt = 0;
    if (this.status !== 'online') this.setStatus('online');

    if (isPlainObject(json.print)) {
      const command = json.print.command;
      if (command === 'push_status' || command === undefined) {
        const merged = mergeReport(this.state, json.print);
        this.state = merged.state;
        if (merged.reset) this.reportProblem(`printer state outgrew ${MAX_STATE_ENTRIES} values, restarted from the latest report`);
        this.detectJobEvents();
      } else {
        this.pushLog('in', json);
      }
    }
    const info = isPlainObject(json.info) ? json.info : null;
    const version = info?.command === 'get_version';
    if (version && Array.isArray(info.module)) {
      this.modules = bounded(info.module.filter(isPlainObject).slice(0, 100)) as FirmwareModule[];
    }
    for (const key of ['system', 'info', 'upgrade', 'mc_print', 'xcam', 'camera']) {
      if (isPlainObject(json[key]) && !(key === 'info' && version)) {
        this.pushLog('in', json);
      }
    }
    this.emit('update');
  }

  /** Logs a problem with this printer's reports, at most once a minute (a printer can send many per second). */
  private reportProblem(message: string, err?: unknown) {
    const now = Date.now();
    if (now - this.lastProblemAt < 60_000) {
      this.suppressedProblems++;
      return;
    }
    log.warn({ err, printer: this.row.id, suppressed: this.suppressedProblems }, message);
    this.lastProblemAt = now;
    this.suppressedProblems = 0;
  }

  private detectJobEvents() {
    for (const event of this.jobs.observe(this.state).events) {
      try {
        this.emit('event', event satisfies PrinterEvent);
      } catch (err) {
        log.error({ err }, 'printer event listener failed');
      }
    }
  }

  private pushLog(direction: 'in' | 'out', payload: Json) {
    const inner = (Object.values(payload)[0] ?? {}) as Json;
    const command = String(inner.command ?? Object.keys(payload)[0]).slice(0, 100);
    this.log.push({ at: Date.now(), direction, command, payload: direction === 'in' ? bounded(payload) : payload });
    if (this.log.length > 100) this.log.splice(0, this.log.length - 100);
  }

  private setStatus(status: ConnectionStatus) {
    if (this.status === status) return;
    this.status = status;
    this.emit('update');
  }

  private connectionInfo(): ConnectionInfo {
    return {
      status: this.status,
      error: this.error,
      lastReportAt: this.lastReportAt,
      stale: this.stale,
      nextRetryAt: this.nextRetryAt || null,
    };
  }

  /** Never includes the access code. */
  private publicRow() {
    const { access_code: _code, ...printer } = this.row;
    return printer;
  }

  /** Live part of the printer view sent to the browser. */
  snapshot(): Pick<PrinterDetail, 'printer' | 'connection' | 'state' | 'modules' | 'log'> {
    return {
      printer: this.publicRow(),
      connection: this.connectionInfo(),
      state: this.state,
      modules: this.modules,
      log: this.log.slice(-50),
    };
  }

  /** Small summary for the printer list. */
  summary(): PrinterSummary {
    const s = this.state;
    const job = jobSnapshot(s);
    const temp = (v: unknown) => (typeof v === 'number' ? Math.round(v) : null);
    return {
      printer: this.publicRow(),
      connection: this.connectionInfo(),
      gcodeState: job.gcodeState,
      percent: job.percent,
      remainingMinutes: job.remainingMinutes,
      layer: job.layer,
      totalLayers: job.totalLayers,
      task: job.task,
      nozzle: temp(s.nozzle_temper),
      nozzleTarget: temp(s.nozzle_target_temper),
      bed: temp(s.bed_temper),
      bedTarget: temp(s.bed_target_temper),
      chamber: chamberTemp(s),
      camera: cameraKindFor(this.row.model, this.row.camera),
      hmsCount: Array.isArray(s.hms) ? s.hms.length : 0,
    };
  }
}

/** Chamber temperature: packed in device.ctc on recent models (low 16 bits), else chamber_temper. */
function chamberTemp(s: Record<string, any>): number | null {
  const packed = s.device?.ctc?.info?.temp;
  if (typeof packed === 'number') return packed & 0xffff;
  const v = typeof s.chamber_temper === 'string' ? Number(s.chamber_temper) : s.chamber_temper;
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
}
