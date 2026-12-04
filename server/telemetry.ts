import type { ConnectionStatus } from '../shared/printer.ts';
import { jobActive } from '../shared/printer.ts';
import { jobSnapshot } from './bambu/job-events.ts';
import type { PrinterConnection } from './bambu/printer.ts';

/**
 * A printer's live state in plain units, for the integrations that republish
 * it (Prometheus metrics, the MQTT / Home Assistant bridge). Missing readings
 * are null: models report different fields, P1/A1 only send what changed.
 */
export interface PrinterTelemetry {
  id: number;
  name: string;
  serial: string;
  model: string;
  connection: ConnectionStatus;
  /** Connected and reporting. */
  online: boolean;
  /** Connected, but silent for a while: the readings may be old. */
  stale: boolean;
  /** Epoch ms of the last report, null before the first one. */
  lastReportAt: number | null;
  gcodeState: string | null;
  /** A job is open (preparing, printing, paused). */
  printing: boolean;
  task: string | null;
  percent: number | null;
  remainingMinutes: number | null;
  /** Estimated end (epoch ms), while a job is open. */
  endsAt: number | null;
  layer: number | null;
  totalLayers: number | null;
  /** One per nozzle (two on H2D), index 0 first. */
  nozzles: { index: number; temp: number | null; target: number | null }[];
  bedTemp: number | null;
  bedTarget: number | null;
  chamberTemp: number | null;
  /** Fan speeds in percent. */
  fans: { part: number | null; aux: number | null; chamber: number | null; heatbreak: number | null };
  /** 1 silent, 2 standard, 3 sport, 4 ludicrous. */
  speedLevel: number | null;
  /** Chamber light, null when not reported. */
  light: boolean | null;
  hmsCount: number;
  /** print_error, 0 when none. */
  printError: number;
  wifiSignalDbm: number | null;
}

type Json = Record<string, any>;

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

const round1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);

/** Packed temperature (H2D): low 16 bits = current, high 16 bits = target. */
const packed = (v: number) => ({ temp: v & 0xffff, target: (v >>> 16) & 0xffff });

/** Fan speeds are reported as "0".."15". */
function fanPercent(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : Math.round((Math.min(Math.max(n, 0), 15) / 15) * 100);
}

function nozzlesOf(s: Json): PrinterTelemetry['nozzles'] {
  const info = s.device?.extruder?.info;
  if (Array.isArray(info) && info.length > 1) {
    return info
      .filter((e: Json) => typeof e?.temp === 'number')
      .map((e: Json, i: number) => ({ index: typeof e.id === 'number' ? e.id : i, ...packed(e.temp) }))
      .sort((a, b) => a.index - b.index);
  }
  return [{ index: 0, temp: round1(num(s.nozzle_temper)), target: round1(num(s.nozzle_target_temper)) }];
}

function chamberOf(s: Json): number | null {
  const ctc = s.device?.ctc?.info?.temp;
  if (typeof ctc === 'number') return packed(ctc).temp;
  return round1(num(s.chamber_temper));
}

function lightOf(s: Json): boolean | null {
  if (!Array.isArray(s.lights_report)) return null;
  const light = s.lights_report.find((l: Json) => l?.node === 'chamber_light');
  return light ? light.mode === 'on' || light.mode === 'flashing' : null;
}

export function telemetry(connection: PrinterConnection, now = Date.now()): PrinterTelemetry {
  const s = connection.state;
  const job = jobSnapshot(s);
  const printing = jobActive(job.gcodeState);
  const { row } = connection;
  return {
    id: row.id,
    name: row.name,
    serial: row.serial,
    model: row.model,
    connection: connection.status,
    online: connection.status === 'online',
    stale: connection.stale,
    lastReportAt: connection.lastReportAt || null,
    gcodeState: job.gcodeState,
    printing,
    task: job.task,
    percent: job.percent,
    remainingMinutes: job.remainingMinutes,
    endsAt: printing && job.remainingMinutes !== null ? now + job.remainingMinutes * 60_000 : null,
    layer: job.layer,
    totalLayers: job.totalLayers,
    nozzles: nozzlesOf(s),
    bedTemp: round1(num(s.bed_temper)),
    bedTarget: round1(num(s.bed_target_temper)),
    chamberTemp: chamberOf(s),
    fans: {
      part: fanPercent(s.cooling_fan_speed),
      aux: fanPercent(s.big_fan1_speed),
      chamber: fanPercent(s.big_fan2_speed),
      heatbreak: fanPercent(s.heatbreak_fan_speed),
    },
    speedLevel: num(s.spd_lvl),
    light: lightOf(s),
    hmsCount: Array.isArray(s.hms) ? s.hms.length : 0,
    printError: job.printError,
    wifiSignalDbm: typeof s.wifi_signal === 'string' ? num(s.wifi_signal.replace(/dBm$/i, '')) : num(s.wifi_signal),
  };
}
