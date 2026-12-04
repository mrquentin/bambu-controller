import type { JobStatus } from '../shared/api.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { manager } from './manager.ts';
import { telemetry, type PrinterTelemetry } from './telemetry.ts';

/**
 * Prometheus metrics (text exposition format 0.0.4): live printer readings
 * and print-history counters. Served at /metrics and /api/v1/metrics to any
 * signed-in user or API token (a viewer token is enough).
 */

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

type Labels = Record<string, string | number>;
interface Sample {
  labels: Labels;
  value: number;
}
interface Family {
  name: string;
  help: string;
  type: 'gauge' | 'counter';
  samples: Sample[];
}

const escapeLabel = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

function formatValue(v: number) {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return '+Inf';
  if (v === -Infinity) return '-Inf';
  return String(v);
}

export function render(families: Family[]): string {
  const lines: string[] = [];
  for (const f of families) {
    if (!f.samples.length) continue;
    lines.push(`# HELP ${f.name} ${f.help}`, `# TYPE ${f.name} ${f.type}`);
    for (const s of f.samples) {
      const labels = Object.entries(s.labels)
        .map(([k, v]) => `${k}="${escapeLabel(String(v))}"`)
        .join(',');
      lines.push(`${f.name}${labels ? `{${labels}}` : ''} ${formatValue(s.value)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Labels identifying a printer on every series: the serial is stable, the name readable. */
const who = (p: PrinterTelemetry): Labels => ({ printer: p.name, serial: p.serial });

/** A gauge with one sample per printer that has the reading. */
function perPrinter(
  printers: PrinterTelemetry[],
  name: string,
  help: string,
  value: (p: PrinterTelemetry) => number | boolean | null,
): Family {
  const samples: Sample[] = [];
  for (const p of printers) {
    const v = value(p);
    if (v !== null) samples.push({ labels: who(p), value: Number(v) });
  }
  return { name, help, type: 'gauge', samples };
}

const GCODE_STATES = ['IDLE', 'PREPARE', 'RUNNING', 'PAUSE', 'FINISH', 'FAILED', 'SLICING'];
const COUNTED: JobStatus[] = ['finished', 'failed', 'interrupted'];

/** Ended jobs and printing time per configured printer, from the print history. */
async function historyFamilies(printers: PrinterTelemetry[]): Promise<Family[]> {
  const rows = await db.all<{ printer_id: number; status: JobStatus; n: number; ms: number }>(
    `SELECT printer_id, status, COUNT(*) AS n,
       SUM(CASE WHEN ended_at IS NOT NULL AND ended_at - started_at - paused_ms > 0 THEN ended_at - started_at - paused_ms ELSE 0 END) AS ms
     FROM print_jobs WHERE printer_id IS NOT NULL GROUP BY printer_id, status`,
  );
  const jobs: Sample[] = [];
  const seconds: Sample[] = [];
  for (const p of printers) {
    const mine = rows.filter((r) => r.printer_id === p.id);
    // Every status is always present (0 included), so rate() works from the first job.
    for (const status of COUNTED) {
      jobs.push({ labels: { ...who(p), status }, value: mine.find((r) => r.status === status)?.n ?? 0 });
    }
    seconds.push({ labels: who(p), value: Math.round(mine.reduce((sum, r) => sum + (r.ms ?? 0), 0) / 1000) });
  }
  return [
    { name: 'bambu_jobs_total', help: 'Ended print jobs by outcome (from the print history).', type: 'counter', samples: jobs },
    {
      name: 'bambu_print_time_seconds_total',
      help: 'Printing time of ended jobs, pauses excluded (from the print history).',
      type: 'counter',
      samples: seconds,
    },
  ];
}

export async function metricsText(now = Date.now()): Promise<string> {
  const printers = manager.all().map((m) => telemetry(m.connection, now));
  const fanSamples: Sample[] = [];
  const nozzle: Sample[] = [];
  const nozzleTarget: Sample[] = [];
  const state: Sample[] = [];
  for (const p of printers) {
    for (const [fan, value] of Object.entries(p.fans)) if (value !== null) fanSamples.push({ labels: { ...who(p), fan }, value: value / 100 });
    for (const n of p.nozzles) {
      if (n.temp !== null) nozzle.push({ labels: { ...who(p), nozzle: n.index }, value: n.temp });
      if (n.target !== null) nozzleTarget.push({ labels: { ...who(p), nozzle: n.index }, value: n.target });
    }
    if (p.gcodeState) {
      for (const s of new Set([...GCODE_STATES, p.gcodeState])) state.push({ labels: { ...who(p), state: s }, value: s === p.gcodeState ? 1 : 0 });
    }
  }
  const families: Family[] = [
    {
      name: 'bambu_controller_info',
      help: 'Bambu Controller version.',
      type: 'gauge',
      samples: [{ labels: { version: config.version }, value: 1 }],
    },
    {
      name: 'bambu_printer_info',
      help: 'Configured printers (always 1).',
      type: 'gauge',
      samples: printers.map((p) => ({ labels: { ...who(p), model: p.model, id: p.id }, value: 1 })),
    },
    perPrinter(printers, 'bambu_printer_connected', 'The printer is connected and reporting (1) or not (0).', (p) => p.online),
    perPrinter(printers, 'bambu_printer_stale', 'Connected, but the printer has been silent for a while (readings may be old).', (p) => p.stale),
    perPrinter(printers, 'bambu_printer_last_report_timestamp_seconds', 'Time of the last report from the printer.', (p) =>
      p.lastReportAt === null ? null : Math.round(p.lastReportAt / 1000),
    ),
    { name: 'bambu_printer_state', help: 'Print state reported by the printer (gcode_state): 1 for the current one.', type: 'gauge', samples: state },
    perPrinter(printers, 'bambu_printer_printing', 'A print job is open (preparing, printing or paused).', (p) => p.printing),
    perPrinter(printers, 'bambu_printer_print_progress_ratio', 'Progress of the current print (0-1).', (p) =>
      p.printing && p.percent !== null ? p.percent / 100 : null,
    ),
    perPrinter(printers, 'bambu_printer_print_remaining_seconds', 'Estimated time left for the current print.', (p) =>
      p.printing && p.remainingMinutes !== null ? p.remainingMinutes * 60 : null,
    ),
    perPrinter(printers, 'bambu_printer_print_layer', 'Current layer of the print.', (p) => (p.printing ? p.layer : null)),
    perPrinter(printers, 'bambu_printer_print_layers', 'Total layers of the print.', (p) => (p.printing ? p.totalLayers : null)),
    { name: 'bambu_printer_nozzle_temperature_celsius', help: 'Nozzle temperature.', type: 'gauge', samples: nozzle },
    { name: 'bambu_printer_nozzle_target_temperature_celsius', help: 'Nozzle target temperature.', type: 'gauge', samples: nozzleTarget },
    perPrinter(printers, 'bambu_printer_bed_temperature_celsius', 'Bed temperature.', (p) => p.bedTemp),
    perPrinter(printers, 'bambu_printer_bed_target_temperature_celsius', 'Bed target temperature.', (p) => p.bedTarget),
    perPrinter(printers, 'bambu_printer_chamber_temperature_celsius', 'Chamber temperature.', (p) => p.chamberTemp),
    { name: 'bambu_printer_fan_speed_ratio', help: 'Fan speed (0-1).', type: 'gauge', samples: fanSamples },
    perPrinter(printers, 'bambu_printer_speed_level', 'Print speed level: 1 silent, 2 standard, 3 sport, 4 ludicrous.', (p) => p.speedLevel),
    perPrinter(printers, 'bambu_printer_light_on', 'Chamber light on (1) or off (0).', (p) => p.light),
    perPrinter(printers, 'bambu_printer_hms_alerts', 'Active HMS (health) alerts.', (p) => p.hmsCount),
    perPrinter(printers, 'bambu_printer_print_error', 'The printer reports a print error (1) or not (0).', (p) => p.printError !== 0),
    perPrinter(printers, 'bambu_printer_wifi_signal_dbm', 'Wi-Fi signal strength.', (p) => p.wifiSignalDbm),
    ...(await historyFamilies(printers)),
  ];
  return render(families);
}
