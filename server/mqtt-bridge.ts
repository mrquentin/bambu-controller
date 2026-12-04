import fs from 'node:fs';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import type { IntegrationsStatus } from '../shared/api.ts';
import { hmsCode, printErrorCode } from '../shared/printer.ts';
import type { PrinterEvent } from './bambu/job-events.ts';
import type { PrinterConnection } from './bambu/printer.ts';
import { config, type MqttConfig } from './config.ts';
import { log } from './log.ts';
import { telemetry, type PrinterTelemetry } from './telemetry.ts';

/**
 * MQTT bridge: republishes every printer's state, normalized, to the user's
 * own broker, with Home Assistant MQTT discovery so printers show up as
 * devices with sensors on their own. Read-only: nothing it subscribes to can
 * control a printer.
 *
 * Topics (prefix = MQTT_TOPIC_PREFIX):
 *   <prefix>/status                 online | offline (retained; last will)
 *   <prefix>/<serial>/availability  online | offline: the printer's connection (retained)
 *   <prefix>/<serial>/state         JSON state (retained)
 *   <prefix>/<serial>/event         JSON job event (not retained)
 */

/** At most one state message per printer per this period; the last change always goes out. */
const STATE_THROTTLE_MS = 2_000;
const RECONNECT_MS = 5_000;

const SPEEDS: Record<number, string> = { 1: 'silent', 2: 'standard', 3: 'sport', 4: 'ludicrous' };

const EVENT_TYPES: Record<PrinterEvent['type'], string> = {
  job_started: 'print_started',
  job_paused: 'print_paused',
  job_resumed: 'print_resumed',
  job_finished: 'print_finished',
  job_failed: 'print_failed',
  hms_raised: 'hms_alert',
};

/** What the bridge needs from the printer manager (replaceable in tests). */
export interface PrinterSource {
  all(): { connection: PrinterConnection }[];
  on(event: 'added', listener: (managed: { connection: PrinterConnection }) => void): unknown;
  on(event: 'updated', listener: (managed: { connection: PrinterConnection }, previous: { serial: string }) => void): unknown;
  on(event: 'removed', listener: (row: { id: number; serial: string }) => void): unknown;
  on(event: 'reloaded', listener: () => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

/** A serial as a topic level and discovery node id. */
export const nodeId = (serial: string) => serial.replace(/[^A-Za-z0-9_-]/g, '_');

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** The JSON published on <prefix>/<serial>/state (snake_case, for Home Assistant templates). */
export function statePayload(t: PrinterTelemetry) {
  const nozzle = t.nozzles[0] ?? { temp: null, target: null };
  return {
    name: t.name,
    model: t.model,
    connection: t.connection,
    online: t.online,
    stale: t.stale,
    gcode_state: t.gcodeState,
    status: t.gcodeState?.toLowerCase() ?? null,
    printing: t.printing,
    task: t.printing ? t.task : null,
    progress: t.printing ? t.percent : null,
    remaining_minutes: t.printing ? t.remainingMinutes : null,
    // Rounded to the minute: it moves with every report otherwise.
    end_time: t.endsAt === null ? null : iso(Math.round(t.endsAt / 60_000) * 60_000),
    layer: t.printing ? t.layer : null,
    total_layers: t.printing ? t.totalLayers : null,
    nozzle_temp: nozzle.temp,
    nozzle_target: nozzle.target,
    nozzles: t.nozzles,
    bed_temp: t.bedTemp,
    bed_target: t.bedTarget,
    chamber_temp: t.chamberTemp,
    part_fan: t.fans.part,
    aux_fan: t.fans.aux,
    chamber_fan: t.fans.chamber,
    heatbreak_fan: t.fans.heatbreak,
    speed: t.speedLevel === null ? null : (SPEEDS[t.speedLevel] ?? String(t.speedLevel)),
    light: t.light === null ? null : t.light ? 'ON' : 'OFF',
    hms_count: t.hmsCount,
    print_error: t.printError ? printErrorCode(t.printError) : null,
    problem: t.hmsCount > 0 || t.printError !== 0,
    wifi_signal: t.wifiSignalDbm,
  };
}

/** The JSON published on <prefix>/<serial>/event (Home Assistant event entity: `event_type`). */
export function eventPayload(event: PrinterEvent) {
  return {
    event_type: EVENT_TYPES[event.type],
    task: event.job.task,
    progress: event.job.percent,
    layer: event.job.layer,
    total_layers: event.job.totalLayers,
    print_error: 'printError' in event && event.printError ? printErrorCode(event.printError) : null,
    hms: event.type === 'hms_raised' ? event.alerts.map((a) => hmsCode(a).code) : [],
    observed_midway: event.type === 'job_started' ? event.observedMidway : false,
    at: new Date(event.at).toISOString(),
  };
}

type Entity = { component: 'sensor' | 'binary_sensor' | 'event'; key: string; config: Record<string, unknown> };

const temperature = (key: string, name: string, extra: Record<string, unknown> = {}): Entity => ({
  component: 'sensor',
  key,
  config: { name, device_class: 'temperature', unit_of_measurement: '°C', state_class: 'measurement', ...extra },
});
const fan = (key: string, name: string): Entity => ({
  component: 'sensor',
  key,
  config: { name, unit_of_measurement: '%', icon: 'mdi:fan', state_class: 'measurement', entity_category: 'diagnostic' },
});

/** The entities discovered per printer; `key` is the state field (and the entity's id suffix). */
const ENTITIES: Entity[] = [
  { component: 'sensor', key: 'status', config: { name: 'Print status', icon: 'mdi:printer-3d' } },
  { component: 'sensor', key: 'progress', config: { name: 'Progress', unit_of_measurement: '%', icon: 'mdi:progress-clock', state_class: 'measurement' } },
  { component: 'sensor', key: 'remaining_minutes', config: { name: 'Remaining time', device_class: 'duration', unit_of_measurement: 'min' } },
  { component: 'sensor', key: 'end_time', config: { name: 'End time', device_class: 'timestamp' } },
  { component: 'sensor', key: 'task', config: { name: 'Print job', icon: 'mdi:file-cad' } },
  { component: 'sensor', key: 'layer', config: { name: 'Layer', icon: 'mdi:layers' } },
  { component: 'sensor', key: 'total_layers', config: { name: 'Total layers', icon: 'mdi:layers-triple' } },
  temperature('nozzle_temp', 'Nozzle temperature'),
  temperature('nozzle_target', 'Nozzle target', { entity_category: 'diagnostic' }),
  temperature('bed_temp', 'Bed temperature'),
  temperature('bed_target', 'Bed target', { entity_category: 'diagnostic' }),
  temperature('chamber_temp', 'Chamber temperature'),
  fan('part_fan', 'Part cooling fan'),
  fan('aux_fan', 'Auxiliary fan'),
  fan('chamber_fan', 'Chamber fan'),
  { component: 'sensor', key: 'speed', config: { name: 'Speed', icon: 'mdi:speedometer' } },
  { component: 'sensor', key: 'hms_count', config: { name: 'Health alerts', icon: 'mdi:alert-circle-outline' } },
  { component: 'sensor', key: 'print_error', config: { name: 'Print error', icon: 'mdi:alert', entity_category: 'diagnostic' } },
  {
    component: 'sensor',
    key: 'wifi_signal',
    config: { name: 'Wi-Fi signal', device_class: 'signal_strength', unit_of_measurement: 'dBm', state_class: 'measurement', entity_category: 'diagnostic' },
  },
  { component: 'binary_sensor', key: 'printing', config: { name: 'Printing', device_class: 'running' } },
  { component: 'binary_sensor', key: 'problem', config: { name: 'Problem', device_class: 'problem' } },
  { component: 'binary_sensor', key: 'light', config: { name: 'Chamber light', device_class: 'light' } },
  // Not tied to the printer's availability: "disconnected" is its state, not "unavailable".
  { component: 'binary_sensor', key: 'online', config: { name: 'Connected', device_class: 'connectivity', entity_category: 'diagnostic' } },
  {
    component: 'event',
    key: 'event',
    config: { name: 'Print event', event_types: Object.values(EVENT_TYPES), icon: 'mdi:bell-ring-outline' },
  },
];

const BINARY_TEMPLATES: Record<string, string> = {
  printing: "{{ 'ON' if value_json.printing else 'OFF' }}",
  problem: "{{ 'ON' if value_json.problem else 'OFF' }}",
  online: "{{ 'ON' if value_json.online else 'OFF' }}",
  light: '{{ value_json.light }}',
};

export interface BridgeOptions {
  /** Replaces mqtt.connect (tests). */
  connect?: (url: string, options: IClientOptions) => MqttClient;
  throttleMs?: number;
}

interface Followed {
  serial: string;
  connection: PrinterConnection;
  onUpdate: () => void;
  onEvent: (event: PrinterEvent) => void;
  lastState: string | null;
  lastAvailability: string | null;
  timer: NodeJS.Timeout | null;
  lastSentAt: number;
}

export class MqttBridge {
  connected = false;
  error: string | null = null;
  private client: MqttClient | null = null;
  private followed = new Map<number, Followed>();
  private readonly throttleMs: number;
  private readonly listeners: [string, (...args: any[]) => void][] = [];
  private readonly cfg: MqttConfig;
  private readonly printers: PrinterSource;
  private readonly options: BridgeOptions;

  constructor(cfg: MqttConfig, printers: PrinterSource, options: BridgeOptions = {}) {
    this.cfg = cfg;
    this.printers = printers;
    this.options = options;
    this.throttleMs = options.throttleMs ?? STATE_THROTTLE_MS;
  }

  private topic = (...levels: string[]) => [this.cfg.topicPrefix, ...levels].join('/');
  private discoveryTopic = (component: string, serial: string, key: string) =>
    `${this.cfg.discoveryPrefix}/${component}/bambu_${nodeId(serial)}/${key}/config`;

  start() {
    const options: IClientOptions = {
      clientId: this.cfg.clientId,
      username: this.cfg.username ?? undefined,
      password: this.cfg.password ?? undefined,
      protocolVersion: 4,
      keepalive: 60,
      connectTimeout: 15_000,
      reconnectPeriod: RECONNECT_MS,
      will: { topic: this.topic('status'), payload: Buffer.from('offline'), retain: true, qos: 1 },
      ...(this.cfg.caFile ? { ca: fs.readFileSync(this.cfg.caFile) } : {}),
    };
    const client = (this.options.connect ?? mqtt.connect)(this.cfg.url, options);
    this.client = client;
    client.on('connect', () => {
      this.connected = true;
      this.error = null;
      log.info(`MQTT bridge connected to ${this.cfg.url}`);
      client.publish(this.topic('status'), 'online', { retain: true, qos: 1 });
      // Retained availability topics tell which printers were published
      // before: those removed since (e.g. while the app was down) are cleared.
      client.subscribe(this.topic('+', 'availability'));
      if (this.cfg.discoveryPrefix) client.subscribe(`${this.cfg.discoveryPrefix}/status`);
      this.publishAll();
    });
    client.on('message', (topic, payload) => this.handleMessage(topic, payload.toString()));
    client.on('close', () => {
      if (this.connected) log.warn('MQTT bridge disconnected; reconnecting');
      this.connected = false;
    });
    client.on('error', (err) => {
      // Never the URL with credentials: they aren't in it (config refuses them).
      if (this.error !== err.message) log.warn(`MQTT bridge: ${err.message}`);
      this.error = err.message;
    });

    const on = (event: string, listener: (...args: any[]) => void) => {
      this.printers.on(event as 'reloaded', listener);
      this.listeners.push([event, listener]);
    };
    on('added', (managed: { connection: PrinterConnection }) => this.follow(managed.connection));
    on('updated', (managed: { connection: PrinterConnection }, previous: { serial: string }) => {
      if (previous.serial !== managed.connection.row.serial) this.clear(previous.serial);
      this.follow(managed.connection);
    });
    on('removed', (row: { id: number; serial: string }) => {
      this.unfollow(row.id);
      this.clear(row.serial);
    });
    on('reloaded', () => this.sweep());
    for (const { connection } of this.printers.all()) this.follow(connection);
  }

  /** Mark the bridge offline (retained) and disconnect. */
  async stop() {
    for (const [event, listener] of this.listeners) this.printers.off(event, listener);
    this.listeners.length = 0;
    for (const id of [...this.followed.keys()]) this.unfollow(id);
    const client = this.client;
    this.client = null;
    if (!client) return;
    if (client.connected) {
      await new Promise<void>((resolve) => client.publish(this.topic('status'), 'offline', { retain: true, qos: 1 }, () => resolve()));
    }
    this.connected = false;
    await new Promise<void>((resolve) => client.end(false, {}, () => resolve()));
  }

  status(): IntegrationsStatus['mqtt'] {
    return {
      enabled: true,
      url: this.cfg.url,
      connected: this.connected,
      error: this.connected ? null : this.error,
      topicPrefix: this.cfg.topicPrefix,
      discoveryPrefix: this.cfg.discoveryPrefix,
    };
  }

  /** Start (or restart, after an edit or a reload) following one printer. */
  private follow(connection: PrinterConnection) {
    this.unfollow(connection.row.id);
    const entry: Followed = {
      serial: connection.row.serial,
      connection,
      onUpdate: () => this.scheduleState(entry),
      onEvent: (event) => this.publishEvent(entry, event),
      lastState: null,
      lastAvailability: null,
      timer: null,
      lastSentAt: 0,
    };
    connection.on('update', entry.onUpdate);
    connection.on('event', entry.onEvent);
    this.followed.set(connection.row.id, entry);
    if (this.client?.connected) this.publishPrinter(entry);
  }

  private unfollow(id: number) {
    const entry = this.followed.get(id);
    if (!entry) return;
    entry.connection.off('update', entry.onUpdate);
    entry.connection.off('event', entry.onEvent);
    if (entry.timer) clearTimeout(entry.timer);
    this.followed.delete(id);
  }

  /** After a restore: printers that are gone lose their entities. */
  private sweep() {
    const current = new Set(this.printers.all().map((m) => m.connection.row.id));
    for (const [id, entry] of this.followed) {
      if (!current.has(id)) {
        this.unfollow(id);
        this.clear(entry.serial);
      }
    }
  }

  private handleMessage(topic: string, payload: string) {
    if (this.cfg.discoveryPrefix && topic === `${this.cfg.discoveryPrefix}/status`) {
      // Home Assistant restarted: send discovery and state again.
      if (payload === 'online') this.publishAll();
      return;
    }
    const prefix = `${this.cfg.topicPrefix}/`;
    if (!topic.startsWith(prefix) || !topic.endsWith('/availability') || !payload) return;
    const serial = topic.slice(prefix.length, -'/availability'.length);
    if (serial.includes('/')) return;
    const known = [...this.followed.values()].some((e) => nodeId(e.serial) === serial);
    if (!known) this.clear(serial);
  }

  private publishAll() {
    for (const entry of this.followed.values()) {
      entry.lastState = null;
      entry.lastAvailability = null;
      this.publishPrinter(entry);
    }
  }

  private publishPrinter(entry: Followed) {
    this.publishDiscovery(entry);
    this.sendState(entry);
  }

  private publishDiscovery(entry: Followed) {
    const client = this.client;
    if (!client?.connected || !this.cfg.discoveryPrefix) return;
    const { row } = entry.connection;
    const node = nodeId(row.serial);
    const device = {
      identifiers: [`bambu_${node}`],
      name: row.name,
      manufacturer: 'Bambu Lab',
      model: row.model,
      serial_number: row.serial,
      ...(config.publicUrl ? { configuration_url: `${config.publicUrl}/#/printer/${row.id}` } : {}),
    };
    const origin = { name: 'Bambu Controller', sw_version: config.version, support_url: 'https://github.com/mrquentin/bambu-controller' };
    const bridgeAvailability = { topic: this.topic('status') };
    const printerAvailability = { topic: this.topic(node, 'availability') };
    for (const entity of ENTITIES) {
      const isEvent = entity.component === 'event';
      const payload = {
        ...entity.config,
        unique_id: `bambu_${node}_${entity.key}`,
        state_topic: isEvent ? this.topic(node, 'event') : this.topic(node, 'state'),
        ...(isEvent
          ? {}
          : { value_template: entity.component === 'binary_sensor' ? BINARY_TEMPLATES[entity.key] : `{{ value_json.${entity.key} }}` }),
        availability: entity.key === 'online' ? [bridgeAvailability] : [bridgeAvailability, printerAvailability],
        availability_mode: 'all',
        device,
        origin,
      };
      client.publish(this.discoveryTopic(entity.component, row.serial, entity.key), JSON.stringify(payload), { retain: true, qos: 1 });
    }
  }

  /** Throttled: at most one state message per `throttleMs`, the latest one always sent. */
  private scheduleState(entry: Followed) {
    if (entry.timer) return;
    const wait = Math.max(0, entry.lastSentAt + this.throttleMs - Date.now());
    if (wait === 0) return this.sendState(entry);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.sendState(entry);
    }, wait);
    entry.timer.unref();
  }

  private sendState(entry: Followed) {
    const client = this.client;
    if (!client?.connected) return;
    const t = telemetry(entry.connection);
    const node = nodeId(t.serial);
    const availability = t.online ? 'online' : 'offline';
    if (availability !== entry.lastAvailability) {
      client.publish(this.topic(node, 'availability'), availability, { retain: true, qos: 1 });
      entry.lastAvailability = availability;
    }
    const state = JSON.stringify(statePayload(t));
    if (state !== entry.lastState) {
      client.publish(this.topic(node, 'state'), state, { retain: true });
      entry.lastState = state;
      entry.lastSentAt = Date.now();
    }
  }

  private publishEvent(entry: Followed, event: PrinterEvent) {
    const client = this.client;
    if (!client?.connected) return;
    client.publish(this.topic(nodeId(entry.serial), 'event'), JSON.stringify(eventPayload(event)), { qos: 1 });
  }

  /** Remove a printer's retained topics: Home Assistant deletes its entities. */
  private clear(serial: string) {
    const client = this.client;
    if (!client?.connected) return;
    const node = nodeId(serial);
    const empty = { retain: true, qos: 1 as const };
    if (this.cfg.discoveryPrefix) {
      for (const entity of ENTITIES) client.publish(this.discoveryTopic(entity.component, serial, entity.key), '', empty);
    }
    client.publish(this.topic(node, 'state'), '', empty);
    client.publish(this.topic(node, 'availability'), '', empty);
  }
}

let bridge: MqttBridge | null = null;

export function startMqttBridge(printers: PrinterSource) {
  if (!config.mqtt || bridge) return;
  bridge = new MqttBridge(config.mqtt, printers);
  bridge.start();
}

export async function stopMqttBridge() {
  await bridge?.stop();
  bridge = null;
}

export function mqttStatus(): IntegrationsStatus['mqtt'] {
  return (
    bridge?.status() ?? {
      enabled: config.mqtt !== null,
      url: config.mqtt?.url ?? null,
      connected: false,
      error: null,
      topicPrefix: config.mqtt?.topicPrefix ?? null,
      discoveryPrefix: config.mqtt?.discoveryPrefix ?? null,
    }
  );
}
