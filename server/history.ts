import { EventEmitter } from 'node:events';
import type { HistoryStats, JobFilament, JobPage, JobStats, JobStatus, PrintJob } from '../shared/api.ts';
import { LIBRARY_LINK } from '../shared/files.ts';
import { jobActive, jobEnded } from '../shared/printer.ts';
import { jobSnapshot, type JobSnapshot, type PrinterEvent } from './bambu/job-events.ts';
import { db, type PrinterRow } from './db.ts';
import { log } from './log.ts';

/**
 * Print history: turns the job lifecycle events of every printer into rows of
 * `print_jobs`.
 *
 * - `job_started` opens a row. A job seen "midway" (app restart, reconnect)
 *   with the same task as the printer's open row adopts it instead of
 *   creating a duplicate; any other open row is closed as `interrupted`.
 * - `job_finished` / `job_failed` close it; pause time is accumulated.
 * - Progress (layer, percent) is written on lifecycle events and at most once
 *   a minute in between, not on every report.
 * - The printer state is also checked on every report: a row still open
 *   while the printer is IDLE / FINISH / FAILED was missed (the job ended
 *   while the app was down, or the printer went straight to IDLE) and is
 *   closed from what the printer reports.
 */

export interface PrintJobRow {
  id: number;
  printer_id: number | null;
  printer_name: string;
  task: string | null;
  gcode_file: string | null;
  status: JobStatus;
  started_at: number;
  ended_at: number | null;
  updated_at: number;
  observed_midway: number;
  total_layers: number | null;
  last_layer: number | null;
  last_percent: number | null;
  remaining_minutes: number | null;
  print_error: number | null;
  paused_ms: number;
  paused_at: number | null;
  file_path: string | null;
  plate: number | null;
  estimated_s: number | null;
  used_g: number | null;
  filament_cost: number | null;
  energy_kwh: number | null;
  energy_cost: number | null;
  timelapse: string | null;
}

/** A row was opened for a new job, or an open one was closed (job-usage.ts follows these). */
export interface HistoryEvents {
  opened: [{ jobId: number; printerId: number; observedMidway: boolean; task: string | null }];
  closed: [{ jobId: number; printerId: number; status: JobStatus }];
}

/** Minimal view of a `PrinterConnection` (keeps the recorder testable). */
export interface WatchedPrinter extends Pick<EventEmitter, 'on' | 'off'> {
  row: Pick<PrinterRow, 'id' | 'name'>;
  state: Record<string, any>;
}

const PROGRESS_INTERVAL_MS = 60_000;

/** In-memory companion of an open (running / paused) row. */
interface OpenJob {
  id: number;
  task: string | null;
  status: 'running' | 'paused';
  pausedAt: number | null;
  /** When progress was last written to the row. */
  writtenAt: number;
  layer: number | null;
  percent: number | null;
  /** The job was seen active since the app started, so an end seen now happened now. */
  seenActive: boolean;
}

/** Close an open row whose end the app lost track of, as of its last update. */
async function interruptLost(jobId: number) {
  await db.run("UPDATE print_jobs SET status = 'interrupted', ended_at = updated_at, paused_at = NULL WHERE id = ?", jobId);
}

/**
 * Handlers run one at a time, in the order the printers reported, through a
 * queue: each reads and writes the in-memory open job and its row, and the
 * database calls in between are asynchronous.
 */
export class HistoryRecorder {
  private open = new Map<number, OpenJob>();
  private listeners = new Map<number, { target: WatchedPrinter; onEvent: (e: PrinterEvent) => void; onUpdate: () => void }>();
  private queue: Promise<void> = Promise.resolve();

  /** Emitted once the row is written. */
  readonly events = new EventEmitter<HistoryEvents>();

  /** `clock` is injectable so tests can replay reports at chosen times. */
  private clock: () => number;

  constructor(clock: () => number = Date.now) {
    this.clock = clock;
  }

  /** Runs `task` after the ones before it. A failure is logged and doesn't stop the queue. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task).catch((err) => log.error({ err: (err as Error).message }, 'print history: could not record'));
    this.queue = run;
    return run;
  }

  /** Resolves once everything queued so far is written. */
  idle(): Promise<void> {
    return this.queue;
  }

  /** Close rows left open for printers that were removed while the app was down. */
  closeOrphans(): Promise<void> {
    return this.enqueue(async () => {
      const orphans = await db.all<{ id: number }>("SELECT id FROM print_jobs WHERE printer_id IS NULL AND status IN ('running', 'paused')");
      for (const { id } of orphans) await interruptLost(id);
    });
  }

  watch(printer: WatchedPrinter): Promise<void> {
    const id = printer.row.id;
    this.detach(id);
    const onEvent = (event: PrinterEvent) => void this.handleEvent(printer.row, event);
    const onUpdate = () => {
      // The snapshot is taken now, not when the queue gets to it.
      void this.handleState(id, jobSnapshot(printer.state), this.clock());
    };
    printer.on('event', onEvent);
    printer.on('update', onUpdate);
    this.listeners.set(id, { target: printer, onEvent, onUpdate });
    return this.enqueue(async () => {
      await this.flush(id, {}, this.clock());
      await this.loadOpen(id);
    });
  }

  private detach(printerId: number) {
    const l = this.listeners.get(printerId);
    if (!l) return;
    l.target.off('event', l.onEvent);
    l.target.off('update', l.onUpdate);
    this.listeners.delete(printerId);
  }

  /**
   * Stop recording a printer. Progress is flushed so a restart resumes from
   * it; `removed` (printer deleted) closes its open job as interrupted.
   */
  unwatch(printerId: number, options: { removed?: boolean } = {}, now = this.clock()): Promise<void> {
    this.detach(printerId);
    return this.enqueue(() => this.flush(printerId, options, now));
  }

  private async flush(printerId: number, options: { removed?: boolean }, now: number) {
    const job = this.open.get(printerId);
    if (!job) return;
    if (options.removed) await this.close(printerId, 'interrupted', null, now);
    else await this.writeProgress(job, null, now);
    this.open.delete(printerId);
  }

  handleEvent(printer: Pick<PrinterRow, 'id' | 'name'>, event: PrinterEvent): Promise<void> {
    const who = { id: printer.id, name: printer.name };
    return this.enqueue(() => this.applyEvent(who, event));
  }

  private async applyEvent(printer: Pick<PrinterRow, 'id' | 'name'>, event: PrinterEvent) {
    const current = this.open.get(printer.id);
    const { job, at } = event;
    switch (event.type) {
      case 'job_started': {
        if (current && event.observedMidway && current.task === job.task) {
          current.seenActive = true;
          await this.applyPauseState(current, job, at);
          await this.writeProgress(current, job, at);
          return;
        }
        if (current) await this.close(printer.id, 'interrupted', job, at, { sameJob: false, estimateEnd: !current.seenActive });
        await this.start(printer, job, at, event.observedMidway);
        return;
      }
      case 'job_paused':
      case 'job_resumed':
        if (current) {
          await this.applyPauseState(current, job, at);
          await this.writeProgress(current, job, at);
        }
        return;
      case 'job_finished':
        if (current) await this.close(printer.id, 'finished', job, at);
        return;
      case 'job_failed':
        if (current) await this.close(printer.id, 'failed', job, at);
        return;
    }
  }

  /** Called on every report: throttled progress, and closing jobs whose end was missed. */
  handleState(printerId: number, job: JobSnapshot, now = this.clock()): Promise<void> {
    // Queued even when nothing seems open: a job_started ahead in the queue may open one.
    return this.enqueue(() => this.applyState(printerId, job, now));
  }

  private async applyState(printerId: number, job: JobSnapshot, now: number) {
    const current = this.open.get(printerId);
    if (!current || !job.gcodeState) return;
    if (jobActive(job.gcodeState)) {
      current.seenActive = true;
      const changed = job.layer !== current.layer || job.percent !== current.percent;
      if (changed && now - current.writtenAt >= PROGRESS_INTERVAL_MS) await this.writeProgress(current, job, now);
      return;
    }
    if (!jobEnded(job.gcodeState)) return;
    const sameJob = job.task === current.task;
    const status: JobStatus =
      sameJob && job.gcodeState === 'FINISH' ? 'finished' : sameJob && job.gcodeState === 'FAILED' ? 'failed' : 'interrupted';
    await this.close(printerId, status, sameJob ? job : null, now, { estimateEnd: !current.seenActive });
  }

  private async loadOpen(printerId: number) {
    const rows = await db.all<PrintJobRow>(
      "SELECT * FROM print_jobs WHERE printer_id = ? AND status IN ('running', 'paused') ORDER BY id DESC",
      printerId,
    );
    const [latest, ...stale] = rows;
    // Only one job can be open per printer; anything older lost track of its end.
    for (const row of stale) await interruptLost(row.id);
    if (!latest) return;
    this.open.set(printerId, {
      id: latest.id,
      task: latest.task,
      status: latest.status as 'running' | 'paused',
      pausedAt: latest.paused_at,
      writtenAt: latest.updated_at,
      layer: latest.last_layer,
      percent: latest.last_percent,
      seenActive: false,
    });
  }

  private async start(printer: Pick<PrinterRow, 'id' | 'name'>, job: JobSnapshot, at: number, observedMidway: boolean) {
    const paused = job.gcodeState === 'PAUSE';
    const created = await db.get<{ id: number }>(
      `INSERT INTO print_jobs (printer_id, printer_name, task, gcode_file, status, started_at, updated_at, observed_midway,
         total_layers, last_layer, last_percent, remaining_minutes, paused_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      printer.id,
      printer.name,
      job.task,
      job.gcodeFile,
      paused ? 'paused' : 'running',
      at,
      at,
      observedMidway ? 1 : 0,
      job.totalLayers,
      job.layer,
      job.percent,
      job.remainingMinutes,
      paused ? at : null,
    );
    this.open.set(printer.id, {
      id: created!.id,
      task: job.task,
      status: paused ? 'paused' : 'running',
      pausedAt: paused ? at : null,
      writtenAt: at,
      layer: job.layer,
      percent: job.percent,
      seenActive: true,
    });
    this.events.emit('opened', { jobId: created!.id, printerId: printer.id, observedMidway, task: job.task });
  }

  /** Track pause/resume from the reported state; pause time is folded into paused_ms on resume. */
  private async applyPauseState(job: OpenJob, snapshot: JobSnapshot, at: number) {
    if (snapshot.gcodeState === 'PAUSE' && job.status !== 'paused') {
      job.status = 'paused';
      job.pausedAt = at;
    } else if (snapshot.gcodeState !== 'PAUSE' && job.status === 'paused') {
      await this.endPause(job, at);
    }
  }

  private async endPause(job: OpenJob, at: number) {
    const pausedAt = job.pausedAt;
    job.status = 'running';
    job.pausedAt = null;
    if (pausedAt !== null) await db.run('UPDATE print_jobs SET paused_ms = paused_ms + ? WHERE id = ?', Math.max(0, at - pausedAt), job.id);
  }

  private async writeProgress(job: OpenJob, snapshot: JobSnapshot | null, at: number) {
    if (snapshot) {
      job.layer = snapshot.layer ?? job.layer;
      job.percent = snapshot.percent ?? job.percent;
    }
    job.writtenAt = at;
    await db.run(
      `UPDATE print_jobs SET status = ?, paused_at = ?, updated_at = ?,
         last_layer = COALESCE(?, last_layer), last_percent = COALESCE(?, last_percent),
         total_layers = COALESCE(?, total_layers), remaining_minutes = COALESCE(?, remaining_minutes),
         print_error = COALESCE(?, print_error)
       WHERE id = ?`,
      job.status,
      job.pausedAt,
      at,
      job.layer,
      job.percent,
      snapshot?.totalLayers ?? null,
      snapshot?.remainingMinutes ?? null,
      snapshot?.printError || null,
      job.id,
    );
  }

  /**
   * Close the printer's open job. `estimateEnd`: the end happened while the
   * app wasn't watching, so use the last observation (plus the remaining time
   * it predicted, for a finished job) rather than now.
   */
  private async close(
    printerId: number,
    status: JobStatus,
    snapshot: JobSnapshot | null,
    at: number,
    options: { sameJob?: boolean; estimateEnd?: boolean } = {},
  ) {
    const job = this.open.get(printerId);
    if (!job) return;
    this.open.delete(printerId);
    const row = await db.get<{ updated_at: number; remaining_minutes: number | null }>(
      'SELECT updated_at, remaining_minutes FROM print_jobs WHERE id = ?',
      job.id,
    );
    if (!row) return;
    let endedAt = at;
    if (options.estimateEnd) {
      endedAt = status === 'finished' ? Math.min(at, row.updated_at + (row.remaining_minutes ?? 0) * 60_000) : row.updated_at;
    }
    if (job.status === 'paused') await this.endPause(job, endedAt);
    // A snapshot of the *next* job (interrupted by a new one) must not overwrite this one's progress.
    const own = options.sameJob === false ? null : snapshot;
    await this.writeProgress(job, own, endedAt);
    if (status === 'finished') {
      // The final report doesn't always reach 100% / the last layer before FINISH.
      await db.run('UPDATE print_jobs SET last_percent = 100, last_layer = COALESCE(total_layers, last_layer) WHERE id = ?', job.id);
    }
    await db.run('UPDATE print_jobs SET status = ?, ended_at = ?, paused_at = NULL WHERE id = ?', status, endedAt, job.id);
    this.events.emit('closed', { jobId: job.id, printerId, status });
  }
}

export const history = new HistoryRecorder();

// ---------------------------------------------------------------- queries

function toJob(r: PrintJobRow & { current_name: string | null }, now: number): PrintJob {
  const end = r.ended_at ?? now;
  const pausedMs = r.paused_ms + (r.paused_at !== null && r.ended_at === null ? Math.max(0, now - r.paused_at) : 0);
  return {
    id: r.id,
    printerId: r.printer_id,
    // Follow renames while the printer exists.
    printerName: r.current_name ?? r.printer_name,
    task: r.task,
    gcodeFile: r.gcode_file,
    status: r.status,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    observedMidway: Boolean(r.observed_midway),
    totalLayers: r.total_layers,
    lastLayer: r.last_layer,
    lastPercent: r.last_percent,
    printError: r.print_error,
    pausedMs,
    durationMs: Math.max(0, end - r.started_at - pausedMs),
    plate: r.plate,
    estimatedS: r.estimated_s,
    usedG: r.used_g,
    filamentCost: r.filament_cost,
    energyKwh: r.energy_kwh,
    energyCost: r.energy_cost,
    timelapse: r.timelapse?.startsWith(LIBRARY_LINK) ? null : r.timelapse,
    libraryTimelapse: r.timelapse?.startsWith(LIBRARY_LINK) ? r.timelapse.slice(LIBRARY_LINK.length) : null,
    filaments: [],
  };
}

/** Filaments of these jobs, by job id. */
async function jobFilaments(ids: number[]): Promise<Map<number, JobFilament[]>> {
  const out = new Map<number, JobFilament[]>();
  if (!ids.length) return out;
  const rows = await db.all<{
    job_id: number; slot: number; material: string | null; color: string | null; planned_g: number; used_g: number | null;
    tray: number | null; spool_id: number | null; spool_name: string | null; brand: string | null; cost: number | null;
  }>(
    `SELECT f.job_id, f.slot, f.material, f.color, f.planned_g, f.used_g, f.tray, f.spool_id, s.name AS spool_name, s.brand, f.cost
     FROM job_filaments f LEFT JOIN spools s ON s.id = f.spool_id
     WHERE f.job_id IN (${ids.map(() => '?').join(', ')}) ORDER BY f.job_id, f.slot`,
    ...ids,
  );
  for (const r of rows) {
    let list = out.get(r.job_id);
    if (!list) out.set(r.job_id, (list = []));
    list.push({
      slot: r.slot,
      material: r.material,
      color: r.color,
      plannedG: r.planned_g,
      usedG: r.used_g,
      tray: r.tray,
      spoolId: r.spool_id,
      spoolName: r.spool_id === null ? null : (r.spool_name ?? r.brand),
      cost: r.cost,
    });
  }
  return out;
}

export async function listJobs(options: { printerId?: number; limit: number; offset: number }, now = Date.now()): Promise<JobPage> {
  const where = options.printerId === undefined ? '' : 'WHERE j.printer_id = ?';
  const params = options.printerId === undefined ? [] : [options.printerId];
  const rows = await db.all<PrintJobRow & { current_name: string | null }>(
    `SELECT j.*, p.name AS current_name FROM print_jobs j LEFT JOIN printers p ON p.id = j.printer_id
     ${where} ORDER BY j.started_at DESC, j.id DESC LIMIT ? OFFSET ?`,
    ...params,
    options.limit,
    options.offset,
  );
  const { total } = (await db.get<{ total: number }>(`SELECT COUNT(*) AS total FROM print_jobs j ${where}`, ...params))!;
  const filaments = await jobFilaments(rows.map((r) => r.id));
  return { jobs: rows.map((r) => ({ ...toJob(r, now), filaments: filaments.get(r.id) ?? [] })), total };
}

/** Jobs outlive their printer, so this asks the table rather than the live printers. */
export async function printerKnown(id: number): Promise<boolean> {
  return Boolean(await db.get('SELECT 1 FROM printers WHERE id = ?', id));
}

export function getJob(id: number) {
  return db.get<PrintJobRow>('SELECT * FROM print_jobs WHERE id = ?', id);
}

export async function deleteJob(id: number): Promise<boolean> {
  return (await db.run('DELETE FROM print_jobs WHERE id = ?', id)) > 0;
}

function emptyStats(): JobStats {
  return {
    total: 0,
    byStatus: { running: 0, paused: 0, finished: 0, failed: 0, interrupted: 0 },
    successRate: null,
    printTimeMs: 0,
    usedG: 0,
    filamentCost: 0,
    energyKwh: 0,
    energyCost: 0,
  };
}

interface StatusRow {
  status: JobStatus;
  n: number;
  ms: number | null;
  used_g: number | null;
  filament_cost: number | null;
  energy_kwh: number | null;
  energy_cost: number | null;
}

function addStatusRow(stats: JobStats, r: StatusRow) {
  if (r.status in stats.byStatus) stats.byStatus[r.status] += r.n;
  stats.total += r.n;
  stats.printTimeMs += r.ms ?? 0;
  stats.usedG += r.used_g ?? 0;
  stats.filamentCost += r.filament_cost ?? 0;
  stats.energyKwh += r.energy_kwh ?? 0;
  stats.energyCost += r.energy_cost ?? 0;
  const decided = stats.byStatus.finished + stats.byStatus.failed;
  stats.successRate = decided ? stats.byStatus.finished / decided : null;
}

/** Totals, plus a breakdown per printer (jobs of removed printers are grouped by their name). */
export async function jobStats(printerId?: number): Promise<HistoryStats> {
  const where = printerId === undefined ? '' : 'WHERE j.printer_id = ?';
  const rows = await db.all<StatusRow & { printer_id: number | null; name: string }>(
    `SELECT j.printer_id, COALESCE(p.name, j.printer_name) AS name, j.status, COUNT(*) AS n,
       SUM(CASE WHEN j.ended_at IS NOT NULL AND j.ended_at - j.started_at - j.paused_ms > 0
                THEN j.ended_at - j.started_at - j.paused_ms ELSE 0 END) AS ms,
       SUM(j.used_g) AS used_g, SUM(j.filament_cost) AS filament_cost,
       SUM(j.energy_kwh) AS energy_kwh, SUM(j.energy_cost) AS energy_cost
     FROM print_jobs j LEFT JOIN printers p ON p.id = j.printer_id
     ${where} GROUP BY j.printer_id, COALESCE(p.name, j.printer_name), j.status`,
    ...(printerId === undefined ? [] : [printerId]),
  );
  const overall = emptyStats();
  const perPrinter = new Map<string, JobStats & { printerId: number | null; printerName: string }>();
  for (const r of rows) {
    addStatusRow(overall, r);
    const key = r.printer_id === null ? `name:${r.name}` : `id:${r.printer_id}`;
    let entry = perPrinter.get(key);
    if (!entry) perPrinter.set(key, (entry = { printerId: r.printer_id, printerName: r.name, ...emptyStats() }));
    addStatusRow(entry, r);
  }
  return {
    ...overall,
    printers: [...perPrinter.values()].sort((a, b) => a.printerName.localeCompare(b.printerName)),
  };
}
