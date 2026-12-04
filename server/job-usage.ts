import type { JobStatus, RemoteFile } from '../shared/api.ts';
import { PRINTER_TIMELAPSES, mediaOf, projectName } from '../shared/files.ts';
import { matchTrays } from '../shared/filament.ts';
import { EXTERNAL_TRAY, NO_TRAY, jobActive } from '../shared/printer.ts';
import { candidatePaths, plateFromGcodeFile, type JobFileStore, type SlicedPlate } from './bambu/job-objects.ts';
import { openProject } from './bambu/project.ts';
import { db } from './db.ts';
import type { HistoryRecorder } from './history.ts';
import { log } from './log.ts';
import { getSetting } from './settings.ts';
import { followSpool, pricePerGram, reportedTrays, spoolsInTrays, type ReportedTray, type SpoolRow } from './spools.ts';

/**
 * What jobs use and cost, and their timelapses. Follows the print history:
 *
 * - When a job's row opens, its project file is read from the printer's
 *   storage: plate, slicer estimate and the filament each slicer slot needs
 *   (job_filaments.planned_g). The /timelapse folder is listed too.
 * - While it prints, the trays the printer feeds from (`tray_now`) are noted.
 * - When it ends, each slot is matched to a tray: the mapping this app sent
 *   when it started the print, else the trays seen feeding, else the loaded
 *   filament of the same material and nearest color. The spool in that tray
 *   loses what was used (all of it for a finished job, the share printed so
 *   far otherwise), and the job gets its filament and energy costs.
 * - A little later, /timelapse is listed again: a new video is the job's.
 */

/** What this module needs of a printer (the manager's, or a fake in tests). */
export interface UsagePrinter {
  row: { id: number };
  state: Record<string, any>;
  files: JobFileStore & { list(dir: string): Promise<RemoteFile[]> };
}

/** A print this app started: its file, plate and filament mapping. */
interface ExpectedStart {
  path: string;
  plate: number;
  amsMapping: number[] | null;
  useAms: boolean;
  at: number;
}

interface Tracked {
  printerId: number;
  /** Video names in /timelapse when the job started (null: couldn't list). */
  timelapses: Set<string> | null;
  /** Trays seen feeding the printer, in order. */
  trays: number[];
  /** Reading the project; the end waits for it. */
  ready: Promise<void>;
  /** Tray per slot from this app's own print command. */
  mapping: Map<number, number> | null;
}

export const TIMELAPSE_DIR = PRINTER_TIMELAPSES;
const EXPECT_FOR_MS = 15 * 60_000;

export class JobUsage {
  private printer: (id: number) => UsagePrinter | undefined;
  private expected = new Map<number, ExpectedStart>();
  private tracked = new Map<number, Tracked>();
  private timers = new Set<NodeJS.Timeout>();
  private clock: () => number;
  /** Delays before looking for a job's timelapse (the printer writes it after the end). */
  timelapseDelays = [45_000, 180_000];
  /** Bumped by stop(): work started before must not write any more (the database may have been replaced). */
  private generation = 0;
  /** Background work in flight (tests wait for it). */
  private work = new Set<Promise<unknown>>();

  constructor(printer: (id: number) => UsagePrinter | undefined, clock: () => number = Date.now) {
    this.printer = printer;
    this.clock = clock;
  }

  follow(history: HistoryRecorder) {
    history.events.on('opened', (e) => this.track(this.opened(e.jobId, e.printerId, e.task)));
    history.events.on('closed', (e) => this.track(this.closed(e.jobId, e.printerId, e.status)));
  }

  private track(p: Promise<unknown>) {
    const done = p.catch((err) => log.warn({ err: (err as Error).message }, 'job usage: could not record'));
    this.work.add(done);
    done.finally(() => this.work.delete(done));
  }

  /** Resolves once the work started so far is done (tests). */
  async idle() {
    while (this.work.size) await Promise.all([...this.work]);
  }

  /** The app is about to start this print on the printer. */
  expectStart(printerId: number, start: Omit<ExpectedStart, 'at'>) {
    this.expected.set(printerId, { ...start, at: this.clock() });
  }

  /** Every report: note the tray the printer feeds from while a job runs. */
  observe(printerId: number, state: Record<string, any>) {
    const tray = Number(state.ams?.tray_now);
    if (!jobActive(state.gcode_state) || !Number.isInteger(tray) || tray === NO_TRAY) return;
    for (const t of this.tracked.values()) {
      if (t.printerId === printerId && !t.trays.includes(tray)) t.trays.push(tray);
    }
  }

  stop() {
    this.generation++;
    this.expected.clear();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.tracked.clear();
  }

  private async opened(jobId: number, printerId: number, task: string | null) {
    const printer = this.printer(printerId);
    if (!printer) return;
    const expected = this.expected.get(printerId);
    this.expected.delete(printerId);
    const ours =
      expected && this.clock() - expected.at < EXPECT_FOR_MS && (!task || projectName(expected.path.split('/').pop()!) === projectName(task))
        ? expected
        : null;
    let release!: () => void;
    const tracked: Tracked = {
      printerId,
      timelapses: null,
      trays: [],
      ready: new Promise<void>((resolve) => (release = resolve)),
      mapping: ours?.amsMapping ? new Map(ours.amsMapping.map((tray, i) => [i + 1, tray] as const).filter(([, tray]) => tray >= 0)) : null,
    };
    if (ours && !ours.useAms) tracked.mapping = new Map([[1, EXTERNAL_TRAY]]);
    this.tracked.set(jobId, tracked);
    try {
      tracked.timelapses = await videoNames(printer).catch(() => null);
      await this.readProject(jobId, printer, ours);
    } finally {
      release();
    }
  }

  private async readProject(jobId: number, printer: UsagePrinter, ours: ExpectedStart | null) {
    const generation = this.generation;
    const state = printer.state;
    const paths = ours ? [ours.path] : candidatePaths(state);
    if (!paths.length) return;
    const found = await printer.files.firstExisting(paths);
    if (!found) return;
    const project = await openProject(printer.files, found.path, found.size);
    const wanted = ours?.plate ?? plateFromGcodeFile(state.gcode_file);
    const plate: SlicedPlate | undefined =
      project.plates.find((p) => p.index === wanted) ?? (project.plates.length === 1 || wanted === null ? project.plates[0] : undefined);
    if (!plate || generation !== this.generation) return;
    await db.transaction(async (tx) => {
      await tx.run('UPDATE print_jobs SET file_path = ?, plate = ?, estimated_s = ? WHERE id = ?', found.path, plate.index, plate.predictionS, jobId);
      for (const f of plate.filaments) {
        if (f.usedG <= 0) continue;
        await tx.run(
          'INSERT INTO job_filaments (job_id, slot, material, color, planned_g) VALUES (?, ?, ?, ?, ?) ON CONFLICT (job_id, slot) DO NOTHING',
          jobId,
          f.slot,
          f.material,
          f.color,
          f.usedG,
        );
      }
    });
  }

  private async closed(jobId: number, printerId: number, status: JobStatus) {
    const tracked = this.tracked.get(jobId);
    this.tracked.delete(jobId);
    await tracked?.ready;
    const printer = this.printer(printerId);
    await this.settle(jobId, printerId, status, printer?.state ?? null, tracked ?? null);
    if (printer && tracked?.timelapses) this.findTimelapse(jobId, printer, tracked.timelapses, 0);
  }

  /** Match slots to trays and spools, subtract what was used, and write the costs. */
  private async settle(jobId: number, printerId: number, status: JobStatus, state: Record<string, any> | null, tracked: Tracked | null) {
    const job = await db.get<{ started_at: number; ended_at: number | null; paused_ms: number; last_percent: number | null }>(
      'SELECT started_at, ended_at, paused_ms, last_percent FROM print_jobs WHERE id = ?',
      jobId,
    );
    if (!job) return;
    const share = status === 'finished' ? 1 : Math.min(1, Math.max(0, (job.last_percent ?? 0) / 100));
    const costs = await getSetting('costs');
    const now = this.clock();
    const printerRow = await db.get<{ power_w: number | null }>('SELECT power_w FROM printers WHERE id = ?', printerId);

    await db.transaction(async (tx) => {
      const slots = await tx.all<{ id: number; slot: number; material: string | null; color: string | null; planned_g: number; tray: number | null }>(
        'SELECT id, slot, material, color, planned_g, tray FROM job_filaments WHERE job_id = ? AND used_g IS NULL ORDER BY slot',
        jobId,
      );
      const trays = state ? reportedTrays(state) : [];
      const seen = [...(tracked?.trays ?? [])];
      const now_ = Number(state?.ams?.tray_now);
      if (!seen.length && Number.isInteger(now_) && now_ !== NO_TRAY) seen.push(now_);
      const assigned = assignTrays(slots, trays, seen, tracked?.mapping ?? null);
      const spools = state ? await spoolsInTrays(printerId, trays, tx) : new Map<number, SpoolRow>();
      let usedTotal = 0;
      let costTotal: number | null = null;
      for (const s of slots) {
        const tray = s.tray ?? assigned.get(s.slot) ?? null;
        const spool = tray === null ? undefined : spools.get(tray);
        const used = round(s.planned_g * share, 2);
        const perGram = spool ? pricePerGram(spool) : null;
        const price = perGram ?? (costs.filamentPerKg === null ? null : costs.filamentPerKg / 1000);
        const cost = price === null ? null : round(used * price, 4);
        await tx.run('UPDATE job_filaments SET tray = ?, spool_id = ?, used_g = ?, cost = ? WHERE id = ?', tray, spool?.id ?? null, used, cost, s.id);
        if (spool) {
          await tx.run(
            'UPDATE spools SET remaining_g = CASE WHEN remaining_g - ? < 0 THEN 0 ELSE remaining_g - ? END, last_used_at = ? WHERE id = ?',
            used,
            used,
            now,
            spool.id,
          );
          if (tray !== null && (spool.printer_id !== printerId || spool.tray !== tray)) await followSpool(tx, spool.id, printerId, tray);
        }
        usedTotal += used;
        if (cost !== null) costTotal = (costTotal ?? 0) + cost;
      }
      const end = job.ended_at ?? now;
      const hours = Math.max(0, end - job.started_at - job.paused_ms) / 3_600_000;
      const kwh = printerRow?.power_w ? round((printerRow.power_w * hours) / 1000, 4) : null;
      const energyCost = kwh !== null && costs.energyPerKwh !== null ? round(kwh * costs.energyPerKwh, 4) : null;
      await tx.run(
        `UPDATE print_jobs SET used_g = ?, filament_cost = ?, energy_kwh = ?, energy_cost = ? WHERE id = ?`,
        slots.length ? round(usedTotal, 2) : null,
        costTotal === null ? null : round(costTotal, 4),
        kwh,
        energyCost,
        jobId,
      );
    });
  }

  private findTimelapse(jobId: number, printer: UsagePrinter, before: Set<string>, attempt: number) {
    const delay = this.timelapseDelays[attempt];
    if (delay === undefined) return;
    const generation = this.generation;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (generation !== this.generation) return;
      this.track(
        (async () => {
          const names = await videoNames(printer);
          if (generation !== this.generation) return;
          const fresh = [...names].filter((n) => !before.has(n)).sort().reverse();
          for (const name of fresh) {
            const path = `${TIMELAPSE_DIR}/${name}`;
            const taken = await db.get('SELECT 1 FROM print_jobs WHERE printer_id = ? AND timelapse = ?', printer.row.id, path);
            if (taken) continue;
            await db.run('UPDATE print_jobs SET timelapse = ? WHERE id = ? AND timelapse IS NULL', path, jobId);
            return;
          }
          this.findTimelapse(jobId, printer, before, attempt + 1);
        })(),
      );
    }, delay);
    timer.unref?.();
    this.timers.add(timer);
  }
}

const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

async function videoNames(printer: UsagePrinter): Promise<Set<string>> {
  const files = await printer.files.list(TIMELAPSE_DIR);
  return new Set(files.filter((f) => !f.isDirectory && mediaOf(f.name)?.kind === 'video').map((f) => f.name));
}

/**
 * The tray each slicer slot printed from. In order of trust: the mapping the
 * print was started with; a single slot and a single tray seen feeding; the
 * trays seen (or, failing that, all loaded ones) with the same material and
 * the nearest color, each tray used once while others remain.
 */
export function assignTrays(
  slots: { slot: number; material: string | null; color: string | null; tray: number | null }[],
  trays: ReportedTray[],
  seen: number[],
  mapping: Map<number, number> | null,
): Map<number, number> {
  const out = new Map<number, number>();
  const open = slots.filter((s) => s.tray === null);
  for (const s of open) {
    const mapped = mapping?.get(s.slot);
    if (mapped !== undefined) out.set(s.slot, mapped);
  }
  const rest = open.filter((s) => !out.has(s.slot));
  if (!rest.length) return out;
  if (open.length === 1 && rest.length === 1 && seen.length === 1) {
    out.set(rest[0].slot, seen[0]);
    return out;
  }
  const pool = seen.length ? trays.filter((t) => seen.includes(t.tray)) : trays;
  for (const [slot, tray] of matchTrays(rest, pool, out.values())) out.set(slot, tray);
  // One slot left and one tray seen feeding, of an unreported material: that's it.
  const left = rest.filter((s) => !out.has(s.slot));
  if (left.length === 1 && rest.length === 1 && seen.length === 1) out.set(left[0].slot, seen[0]);
  return out;
}
