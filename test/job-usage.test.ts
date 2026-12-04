import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, it } from 'node:test';
import type { RemoteFile } from '../shared/api.ts';
import { matchTrays } from '../shared/filament.ts';
import { EXTERNAL_TRAY, trayLabel } from '../shared/printer.ts';
import { JobTracker } from '../server/bambu/job-events.ts';
import { hexColor, parseSliceInfo, type JobFileStore } from '../server/bambu/job-objects.ts';
import { ProjectCache, readProject } from '../server/bambu/project.ts';
import { db } from '../server/db.ts';
import { HistoryRecorder, jobStats, listJobs } from '../server/history.ts';
import { JobUsage, assignTrays } from '../server/job-usage.ts';
import { setSetting } from '../server/settings.ts';
import { TrayWatcher, importTrays, reportedTrays, setSpoolLocation, spoolsInTrays } from '../server/spools.ts';
import { buildSample3mf, sampleSliceInfo } from '../scripts/sample-3mf.ts';

/** Printer storage in memory: files by path, and what /timelapse lists. */
class MemoryFiles implements JobFileStore {
  files = new Map<string, Buffer>();
  timelapses: string[] = [];
  lists = 0;

  async firstExisting(paths: string[]) {
    const path = paths.find((p) => this.files.has(p));
    return path ? { path, size: this.files.get(path)!.length } : null;
  }
  async readRange(path: string, start: number, length: number) {
    return this.files.get(path)!.subarray(start, start + length);
  }
  async list(dir: string): Promise<RemoteFile[]> {
    this.lists++;
    if (dir !== '/timelapse') return [];
    return this.timelapses.map((name) => ({ name, isDirectory: false, size: 1000, modifiedAt: null }));
  }
}

/** Reports drive the history recorder (lifecycle events) and the usage tracker (tray_now), like PrinterConnection. */
class FakePrinter extends EventEmitter {
  row: { id: number; name: string };
  state: Record<string, any> = {};
  files = new MemoryFiles();
  private tracker = new JobTracker();
  usage: JobUsage | null = null;

  constructor(id: number, name: string) {
    super();
    this.row = { id, name };
  }

  report(patch: Record<string, unknown>, at: number) {
    now = at;
    Object.assign(this.state, patch);
    for (const event of this.tracker.observe(this.state, at).events) this.emit('event', event);
    this.emit('update');
    this.usage?.observe(this.row.id, this.state);
  }
}

let now = 0;
const clock = () => now;

const ams = (trays: { id: number; type?: string; color?: string; uuid?: string }[], trayNow = 255) => ({
  ams: {
    tray_now: String(trayNow),
    ams: [
      {
        id: '0',
        tray: trays.map((t) => ({ id: String(t.id), tray_type: t.type ?? '', tray_color: t.color ?? '', remain: 80, tray_uuid: t.uuid ?? '0'.repeat(32) })),
      },
    ],
  },
});

let nextId = 100;
async function setup(options: { power?: number } = {}) {
  const id = nextId++;
  await db.run(
    "INSERT INTO printers (id, name, model, serial, ip, access_code, camera, created_at, power_w) VALUES (?, ?, 'P1S', ?, '127.0.0.1', 'x', 'auto', 0, ?)",
    id,
    `P${id}`,
    `SERIAL${id}`,
    options.power ?? null,
  );
  const printer = new FakePrinter(id, `P${id}`);
  printer.files.files.set('/cache/Sample.gcode.3mf', buildSample3mf());
  const history = new HistoryRecorder(clock);
  const usage = new JobUsage((pid) => (pid === id ? printer : undefined), clock);
  usage.timelapseDelays = [0];
  usage.follow(history);
  printer.usage = usage;
  await history.watch(printer);
  const settle = async () => {
    await history.idle();
    await usage.idle();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await usage.idle();
  };
  return { id, printer, history, usage, settle };
}

async function addSpool(values: { material: string; color: string; weight?: number; remaining?: number; price?: number | null }) {
  const row = await db.get<{ id: number }>(
    'INSERT INTO spools (material, color, weight_g, remaining_g, price, created_at) VALUES (?, ?, ?, ?, ?, 0) RETURNING id',
    values.material,
    values.color,
    values.weight ?? 1000,
    values.remaining ?? values.weight ?? 1000,
    values.price ?? null,
  );
  return row!.id;
}

const spool = (id: number) => db.get<{ remaining_g: number; printer_id: number | null; tray: number | null; last_used_at: number | null }>('SELECT * FROM spools WHERE id = ?', id);

/** A plate 2 print (PLA black 20 g in slot 1, PETG red 10 g in slot 3) from 1 000 to 3 601 000 ms. */
async function printPlate2(p: FakePrinter, end: 'FINISH' | 'FAILED', percent = 100) {
  p.report({ gcode_state: 'IDLE' }, 0);
  p.report({ gcode_state: 'PREPARE', subtask_name: 'Sample', gcode_file: '/data/Metadata/plate_2.gcode', mc_percent: 0 }, 1_000);
  p.report({ gcode_state: 'RUNNING', mc_percent: 10 }, 60_000);
  p.report({ gcode_state: end, mc_percent: percent }, 3_601_000);
}

describe('slice_info metadata', () => {
  it('reads estimates, the target printer and the filaments of each plate', () => {
    const [one, two] = parseSliceInfo(sampleSliceInfo());
    assert.equal(one.predictionS, 5400);
    assert.equal(one.weightG, 9.6);
    assert.equal(one.printerModelId, 'C12');
    assert.equal(one.nozzleDiameter, 0.4);
    assert.deepEqual(one.filaments, [{ slot: 1, material: 'PLA', color: '#FFFFFF', usedG: 9.6, usedM: 3.2 }]);
    assert.deepEqual(two.filaments.map((f) => [f.slot, f.material, f.color, f.usedG]), [
      [1, 'PLA', '#000000', 20],
      [3, 'PETG', '#D02020', 10],
    ]);
  });

  it('tolerates missing and odd values', () => {
    const [plate] = parseSliceInfo(`<config><plate><metadata key="index" value="1"/><metadata key="prediction" value="abc"/>
      <metadata key="nozzle_diameters" value="0.6,0.4"/>
      <filament id="0" type="PLA" used_g="1"/><filament id="2" type="" color="red" used_g="-3"/></plate></config>`);
    assert.equal(plate.predictionS, null);
    assert.equal(plate.nozzleDiameter, 0.6);
    assert.equal(plate.printerModelId, null);
    assert.deepEqual(plate.filaments, [{ slot: 2, material: null, color: null, usedG: 0, usedM: null }]);
    assert.equal(hexColor('#a1b2c3ff'), '#A1B2C3');
    assert.equal(hexColor('blue'), null);
  });

  it('opens a project with its plate thumbnails, once per path while cached', async () => {
    const files = new MemoryFiles();
    files.files.set('/model/x.3mf', buildSample3mf());
    const project = await readProject(files, '/model/x.3mf');
    assert.deepEqual([...project.thumbnails], [1]);
    assert.ok((await project.thumbnail(1))!.subarray(1, 4).equals(Buffer.from('PNG')));
    assert.equal(await project.thumbnail(2), null);
    await assert.rejects(readProject(files, '/model/missing.3mf'), /not found/);
    await assert.rejects(readProject(files, '/model/x.gcode'), /Only .3mf/);

    let reads = 0;
    const counting: JobFileStore = { ...files, firstExisting: (p) => files.firstExisting(p), readRange: (...a) => (reads++, files.readRange(...a)) };
    const cache = new ProjectCache(counting);
    await cache.get('/model/x.3mf');
    const first = reads;
    await cache.get('model/x.3mf');
    assert.equal(reads, first);
    await cache.get('/model/x.3mf', { refresh: true });
    assert.ok(reads > first);
  });
});

describe('trays', () => {
  it('reads AMS, AMS HT and external trays with Bambu Studio labels', () => {
    const trays = reportedTrays({
      ams: {
        ams: [
          { id: '0', tray: [{ id: '0', tray_type: 'PLA', tray_color: 'FF0000FF', remain: 50, tray_uuid: 'A'.repeat(32) }, { id: '1', tray_type: '' }] },
          { id: '128', tray: [{ id: '0', tray_type: 'PETG', tray_color: '00FF00FF' }] },
        ],
      },
      vt_tray: { id: '254', tray_type: 'TPU', tray_color: '000000FF' },
    });
    assert.deepEqual(
      trays.map((t) => [t.tray, t.label, t.material, t.color, t.tagUid]),
      [
        [0, 'A1', 'PLA', '#FF0000', 'A'.repeat(32)],
        [1, 'A2', null, null, null],
        [128, 'HT1', 'PETG', '#00FF00', null],
        [254, 'Ext', 'TPU', '#000000', null],
      ],
    );
    assert.equal(trayLabel(7), 'B4');
    assert.equal(trayLabel(EXTERNAL_TRAY), 'Ext');
  });

  it('matches slots to trays by material, then nearest color, using each tray once', () => {
    const trays = [
      { tray: 0, material: 'PLA', color: '#FFFFFF' },
      { tray: 1, material: 'PLA', color: '#101010' },
      { tray: 2, material: 'PETG', color: '#C02020' },
    ];
    const slots = [
      { slot: 1, material: 'PLA', color: '#000000' },
      { slot: 2, material: 'PLA', color: '#000000' },
      { slot: 3, material: 'PETG-HF', color: '#FF0000' },
      { slot: 4, material: 'ABS', color: '#FF0000' },
    ];
    assert.deepEqual([...matchTrays(slots, trays)], [
      [1, 1],
      [2, 0],
      [3, 2],
    ]);
  });

  it('trusts the start mapping, then a single tray seen feeding, then matching', () => {
    const trays = reportedTrays(ams([{ id: 0, type: 'PLA', color: 'FFFFFFFF' }, { id: 1, type: 'PLA', color: '000000FF' }]));
    const one = [{ slot: 1, material: 'PLA', color: '#000000', tray: null }];
    assert.deepEqual([...assignTrays(one, trays, [], new Map([[1, 0]]))], [[1, 0]]);
    assert.deepEqual([...assignTrays(one, trays, [0], null)], [[1, 0]]);
    assert.deepEqual([...assignTrays(one, trays, [], null)], [[1, 1]]);
    // Several trays seen: matching among them only.
    assert.deepEqual([...assignTrays(one, trays, [0, 3], null)], [[1, 0]]);
  });
});

describe('job usage', () => {
  beforeEach(async () => {
    await db.exec('DELETE FROM job_filaments; DELETE FROM spools; DELETE FROM print_jobs');
    await setSetting('costs', { currency: 'EUR', filamentPerKg: 20, energyPerKwh: 0.25 });
  });

  it('subtracts what a finished job used from the spools it printed from, and costs it', async () => {
    const { id, printer, settle } = await setup({ power: 200 });
    printer.state = ams([
      { id: 0, type: 'PLA', color: '000000FF' },
      { id: 1, type: 'PETG', color: 'D02020FF' },
    ]);
    const pla = await addSpool({ material: 'PLA', color: '#000000', price: 30 }); // 0.03 / g
    const petg = await addSpool({ material: 'PETG', color: '#D02020' }); // default price: 0.02 / g
    await setSpoolLocation(pla, { printerId: id, tray: 0 }, printer.state);
    await setSpoolLocation(petg, { printerId: id, tray: 1 }, printer.state);

    await printPlate2(printer, 'FINISH');
    await settle();

    assert.equal((await spool(pla))!.remaining_g, 980);
    assert.equal((await spool(petg))!.remaining_g, 990);
    assert.equal((await spool(pla))!.last_used_at, 3_601_000);
    const [job] = (await listJobs({ printerId: id, limit: 10, offset: 0 })).jobs;
    assert.equal(job.plate, 2);
    assert.equal(job.estimatedS, 3600);
    assert.equal(job.usedG, 30);
    assert.equal(job.filamentCost, 0.8); // 20 g × 0.03 + 10 g × 0.02
    assert.equal(job.energyKwh, 0.2); // 200 W for one hour
    assert.equal(job.energyCost, 0.05);
    assert.deepEqual(job.filaments.map((f) => [f.slot, f.tray, f.spoolId, f.usedG]), [
      [1, 0, pla, 20],
      [3, 1, petg, 10],
    ]);
    const stats = await jobStats(id);
    assert.equal(stats.usedG, 30);
    assert.equal(stats.filamentCost, 0.8);
  });

  it('counts the printed share of a failed job and uses the mapping the app started it with', async () => {
    const { id, printer, usage, settle } = await setup();
    printer.state = ams([
      { id: 0, type: 'PLA', color: 'FFFFFFFF' },
      { id: 1, type: 'PLA', color: '000000FF' },
      { id: 2, type: 'PETG', color: 'D02020FF' },
    ]);
    const white = await addSpool({ material: 'PLA', color: '#FFFFFF' });
    const black = await addSpool({ material: 'PLA', color: '#000000' });
    await setSpoolLocation(white, { printerId: id, tray: 0 }, printer.state);
    await setSpoolLocation(black, { printerId: id, tray: 1 }, printer.state);
    // Started from this app with slot 1 on the white tray (a deliberate color swap), slot 3 on tray 2.
    usage.expectStart(id, { path: '/cache/Sample.gcode.3mf', plate: 2, amsMapping: [0, -1, 2], useAms: true });

    await printPlate2(printer, 'FAILED', 25);
    await settle();

    assert.equal((await spool(white))!.remaining_g, 995);
    assert.equal((await spool(black))!.remaining_g, 1000);
    const [job] = (await listJobs({ printerId: id, limit: 10, offset: 0 })).jobs;
    assert.equal(job.status, 'failed');
    assert.equal(job.usedG, 7.5);
    assert.equal(job.energyKwh, null); // no power draw set
    assert.equal(job.filamentCost, 0.15);
  });

  it('follows tagged spools to the tray they were moved to', async () => {
    const { id, printer, settle } = await setup();
    const tag = 'B'.repeat(32);
    printer.state = ams([{ id: 0, type: 'PLA', color: '000000FF', uuid: tag }]);
    const s = await addSpool({ material: 'PLA', color: '#000000' });
    await setSpoolLocation(s, { printerId: id, tray: 0 }, printer.state);
    // Moved to slot 4 (tray 3); slot 1 now holds an untracked spool.
    printer.state = ams([
      { id: 0, type: 'PLA', color: '000000FF' },
      { id: 3, type: 'PLA', color: '000000FF', uuid: tag },
    ]);
    assert.equal((await spoolsInTrays(id, reportedTrays(printer.state))).get(3)?.id, s);

    printer.report({ gcode_state: 'IDLE' }, 0);
    printer.report({ gcode_state: 'PREPARE', subtask_name: 'Sample', gcode_file: '/data/Metadata/plate_1.gcode', mc_percent: 0 }, 1_000);
    printer.report({ gcode_state: 'RUNNING', ams: { ...printer.state.ams, tray_now: '3' } }, 2_000);
    printer.report({ gcode_state: 'FINISH' }, 3_000);
    await settle();

    const after = (await spool(s))!;
    assert.equal(after.remaining_g, 990.4); // plate 1: 9.6 g of white PLA, from the tray seen feeding
    assert.equal(after.tray, 3);
  });

  it('links the timelapse that appeared during the job', async () => {
    const { id, printer, settle } = await setup();
    printer.files.timelapses = ['video_2026-01-01_10-00-00.mp4'];
    printer.report({ gcode_state: 'IDLE' }, 0);
    printer.report({ gcode_state: 'PREPARE', subtask_name: 'Sample', gcode_file: '/data/Metadata/plate_1.gcode' }, 1_000);
    await settle();
    printer.files.timelapses.push('video_2026-01-02_10-00-00.mp4', 'notes.txt');
    printer.report({ gcode_state: 'FINISH' }, 5_000);
    await settle();
    const [job] = (await listJobs({ printerId: id, limit: 10, offset: 0 })).jobs;
    assert.equal(job.timelapse, '/timelapse/video_2026-01-02_10-00-00.mp4');
  });

  it('records a job whose project file is gone without failing', async () => {
    const { id, printer, settle } = await setup({ power: 100 });
    printer.files.files.clear();
    printer.report({ gcode_state: 'IDLE' }, 0);
    printer.report({ gcode_state: 'RUNNING', subtask_name: 'Elsewhere' }, 1_000);
    printer.report({ gcode_state: 'FINISH' }, 1_801_000);
    await settle();
    const [job] = (await listJobs({ printerId: id, limit: 10, offset: 0 })).jobs;
    assert.equal(job.status, 'finished');
    assert.equal(job.usedG, null);
    assert.equal(job.filaments.length, 0);
    assert.equal(job.energyKwh, 0.05);
  });
});

describe('loaded spools', () => {
  beforeEach(async () => {
    await db.exec('DELETE FROM job_filaments; DELETE FROM spools; DELETE FROM print_jobs');
  });

  const where = async (id: number) => {
    const s = (await spool(id))!;
    return s.printer_id === null ? null : [s.printer_id, s.tray];
  };

  it('imports what the AMS holds, with what is left on Bambu spools', async () => {
    const { id, printer } = await setup();
    printer.state = ams([
      { id: 0, type: 'PLA', color: '000000FF', uuid: 'C'.repeat(32) },
      { id: 1, type: 'PETG', color: 'D02020FF' },
      { id: 2 },
    ]);
    printer.state.ams.ams[0].tray[0].tray_sub_brands = 'PLA Basic';
    printer.state.ams.ams[0].tray[0].tray_weight = '1000';
    printer.state.ams.ams[0].tray[1].remain = -1;
    const created = await importTrays([0, 1, 2, 3].map((tray) => ({ printerId: id, tray })), () => printer.state, 50);
    assert.deepEqual(
      created.sort((a, b) => a.tray! - b.tray!).map((s) => [s.tray, s.name, s.brand, s.material, s.color, s.weightG, s.remainingG, s.tagUid]),
      [
        [0, 'PLA Basic', 'Bambu Lab', 'PLA', '#000000', 1000, 800, 'C'.repeat(32)],
        [1, null, null, 'PETG', '#D02020', 1000, 1000, null],
      ],
    );
    // Already in the inventory: not added twice.
    assert.equal((await importTrays([{ printerId: id, tray: 0 }], () => printer.state)).length, 0);
  });

  it('links filament loaded in a tray to its spool, or leaves it for the user', async () => {
    const { id, printer } = await setup();
    const watcher = new TrayWatcher((err) => assert.fail(err));
    const black = await addSpool({ material: 'PLA', color: '#050505' });
    const red = await addSpool({ material: 'PETG', color: '#D02020' });
    const red2 = await addSpool({ material: 'PETG', color: '#C81818' });
    const tagged = await addSpool({ material: 'PLA', color: '#FFFFFF' });
    await db.run('UPDATE spools SET tag_uid = ? WHERE id = ?', 'D'.repeat(32), tagged);

    // Baseline: nothing linked by guess, but the tagged spool is found.
    printer.state = ams([{ id: 0, type: 'PLA', color: '000000FF' }, { id: 3, type: 'PLA', color: 'FFFFFFFF', uuid: 'D'.repeat(32) }]);
    watcher.observe(id, printer.state);
    await watcher.idle();
    assert.equal(await where(black), null);
    assert.deepEqual(await where(tagged), [id, 3]);

    // Black PLA loaded in slot 2: one close match.
    printer.state = ams([{ id: 0, type: 'PLA', color: '000000FF' }, { id: 1, type: 'PLA', color: '000000FF' }, { id: 3, type: 'PLA', color: 'FFFFFFFF', uuid: 'D'.repeat(32) }]);
    watcher.observe(id, printer.state);
    await watcher.idle();
    assert.deepEqual(await where(black), [id, 1]);

    // Red PETG replaces it: two red PETG spools match, so the user picks; black is unloaded.
    printer.state = ams([{ id: 1, type: 'PETG', color: 'D02020FF' }]);
    watcher.observe(id, printer.state);
    await watcher.idle();
    assert.equal(await where(black), null);
    assert.equal(await where(red), null);
    assert.equal(await where(red2), null);

    // Emptied then the same filament back: the spool stays.
    await setSpoolLocation(red, { printerId: id, tray: 1 }, printer.state);
    printer.state = ams([{ id: 1 }]);
    watcher.observe(id, printer.state);
    printer.state = ams([{ id: 1, type: 'PETG', color: 'D02020FF' }]);
    watcher.observe(id, printer.state);
    await watcher.idle();
    assert.deepEqual(await where(red), [id, 1]);
  });
});
