import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type tls from 'node:tls';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import selfsigned from 'selfsigned';
import { buildApp } from '../server/app.ts';
import { db } from '../server/db.ts';
import { jobUsage, manager, type ManagedPrinter } from '../server/manager.ts';
import { PrinterConnection } from '../server/bambu/printer.ts';
import { startFakeFtps } from '../scripts/fake-ftps.ts';
import { SAMPLE_OBJECTS, buildSample3mf } from '../scripts/sample-3mf.ts';

/** Spools, trays, cost settings, the print preview and timelapses, through the API against a fake printer. */
let app: FastifyInstance;
let ftpServer: tls.Server;
let printer: ManagedPrinter;
const cookies: Record<string, string> = {};
const files = new Map([
  ['/model/Sample.gcode.3mf', buildSample3mf()],
  ['/timelapse/video_2026-02-01_08-00-00.mp4', Buffer.alloc(64)],
  ['/timelapse/thumbnail/video_2026-02-01_08-00-00.jpg', Buffer.alloc(16)],
]);
const sent: Record<string, any>[] = [];

const call = (as: string, method: string, url: string, payload?: unknown) =>
  app.inject({
    method: method as 'GET',
    url,
    headers: { cookie: cookies[as], 'x-requested-with': 'test', ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

async function signIn(username: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'test' },
    payload: { username, password: 'Sup3r-Secret!' },
  });
  cookies[username] = String(res.headers['set-cookie']).split(';')[0];
}

const spoolBody = { name: 'Basic Black', brand: 'Bambu Lab', material: 'pla', color: '#101010', weightG: 1000, remainingG: 800, price: 24.99, notes: null };

before(async () => {
  app = await buildApp();
  await app.ready();
  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'test' },
    payload: { username: 'admin', password: 'Sup3r-Secret!' },
  });
  cookies.admin = String(setup.headers['set-cookie']).split(';')[0];
  for (const role of ['operator', 'viewer']) {
    const res = await call('admin', 'POST', '/api/users', { username: role, password: 'Sup3r-Secret!', role });
    assert.equal(res.statusCode, 200, res.body);
    await signIn(role);
  }

  const pems = await selfsigned.generate([{ name: 'commonName', value: '01P00A000000002' }], { keySize: 2048 });
  ftpServer = await startFakeFtps({ host: '127.0.0.1', port: 0, password: '12345678', tlsOptions: { key: pems.private, cert: pems.cert }, files });
  const start = PrinterConnection.prototype.start;
  PrinterConnection.prototype.start = () => {};
  const row = await manager.create({ name: 'Fake X1C', model: 'X1C', serial: '01P00A000000002', ip: '127.0.0.1', access_code: '12345678', camera: 'none', tls_verify: 0 });
  PrinterConnection.prototype.start = start;
  printer = manager.get(row.id)!;
  printer.connection.send = async (payload) => void sent.push(payload as Record<string, any>);
  printer.ftps.port = (ftpServer.address() as AddressInfo).port;
  printer.connection.status = 'online';
  printer.connection.state = {
    nozzle_diameter: '0.4',
    ams: {
      tray_now: '255',
      ams: [
        {
          id: '0',
          tray: [
            { id: '0', tray_type: 'PLA', tray_color: '000000FF', remain: 70 },
            { id: '1', tray_type: 'PETG', tray_color: 'C02020FF', remain: 30 },
          ],
        },
      ],
    },
    vt_tray: { id: '254', tray_type: '' },
  };
});

after(async () => {
  await manager.remove(printer);
  ftpServer.close();
  await app.close();
});

const base = () => `/api/printers/${printer.connection.row.id}`;

describe('spools API', () => {
  let id = 0;

  it('lets operators add, edit and delete spools; viewers only read', async () => {
    assert.equal((await call('viewer', 'POST', '/api/spools', spoolBody)).statusCode, 403);
    const created = await call('operator', 'POST', '/api/spools', spoolBody);
    assert.equal(created.statusCode, 200, created.body);
    id = created.json().id;
    assert.equal(created.json().material, 'PLA');
    assert.equal(created.json().color, '#101010');
    assert.equal(created.json().archivedAt, null);

    const list = await call('viewer', 'GET', '/api/spools');
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json().map((s: { id: number }) => s.id), [id]);

    const edited = await call('operator', 'PUT', `/api/spools/${id}`, { ...spoolBody, remainingG: 500 });
    assert.equal(edited.json().remainingG, 500);
    assert.equal((await call('operator', 'PUT', '/api/spools/9999', spoolBody)).statusCode, 404);
  });

  it('validates spools', async () => {
    for (const bad of [
      { ...spoolBody, color: 'red' },
      { ...spoolBody, weightG: 0 },
      { ...spoolBody, remainingG: 1200 },
      { ...spoolBody, material: '' },
      { ...spoolBody, price: -1 },
      { ...spoolBody, extra: true },
    ]) {
      const res = await call('operator', 'POST', '/api/spools', bad);
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
    }
  });

  it('puts a spool in a tray, one spool per tray, and lists the trays', async () => {
    const other = (await call('operator', 'POST', '/api/spools', { ...spoolBody, name: 'Other' })).json().id;
    const printerId = printer.connection.row.id;
    assert.equal((await call('operator', 'PUT', `/api/spools/${id}/location`, { printerId, tray: 0 })).json().tray, 0);
    const moved = await call('operator', 'PUT', `/api/spools/${other}/location`, { printerId, tray: 0 });
    assert.equal(moved.json().printerName, 'Fake X1C');
    const first = (await call('viewer', 'GET', '/api/spools')).json().find((s: { id: number }) => s.id === id);
    assert.equal(first.tray, null);
    assert.equal((await call('operator', 'PUT', `/api/spools/${id}/location`, { printerId, tray: 9 })).statusCode, 400);
    assert.equal((await call('operator', 'PUT', `/api/spools/${id}/location`, { printerId: 999, tray: 0 })).statusCode, 404);

    const trays = (await call('viewer', 'GET', '/api/filament/trays')).json();
    assert.equal(trays.length, 1);
    assert.deepEqual(
      trays[0].trays.map((t: { label: string; material: string | null; spool: { id: number } | null }) => [t.label, t.material, t.spool?.id ?? null]),
      [
        ['A1', 'PLA', other],
        ['A2', 'PETG', null],
        ['Ext', null, null],
      ],
    );
    assert.ok(Math.abs(trays[0].trays[0].spool.pricePerG - 0.02499) < 1e-9);

    // Archiving takes it out of the printer.
    const archived = await call('operator', 'PUT', `/api/spools/${other}`, { ...spoolBody, archived: true });
    assert.equal(archived.statusCode, 200, archived.body);
    assert.notEqual(archived.json().archivedAt, null);
    assert.equal(archived.json().tray, null);
    assert.equal((await call('operator', 'DELETE', `/api/spools/${other}`)).statusCode, 200);
    assert.equal((await call('operator', 'DELETE', `/api/spools/${other}`)).statusCode, 404);
  });
});

describe('importing from the AMS', () => {
  it('adds the loaded trays without a spool, for operators', async () => {
    const printerId = printer.connection.row.id;
    assert.equal((await call('viewer', 'POST', '/api/filament/import', { trays: [{ printerId, tray: 1 }] })).statusCode, 403);
    assert.equal((await call('operator', 'POST', '/api/filament/import', { trays: [] })).statusCode, 400);
    const res = await call('operator', 'POST', '/api/filament/import', { trays: [{ printerId, tray: 1 }, { printerId, tray: 254 }, { printerId: 999, tray: 0 }] });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().map((s: { material: string; tray: number; remainingG: number }) => [s.material, s.tray, s.remainingG]), [['PETG', 1, 300]]);
    const trays = (await call('viewer', 'GET', '/api/filament/trays')).json()[0].trays;
    assert.equal(trays[1].spool.material, 'PETG');
  });
});

describe('cost settings API', () => {
  it('is readable by everyone and changed by admins only', async () => {
    const info = (await call('viewer', 'GET', '/api/costs')).json();
    assert.equal(info.currency, 'EUR');
    assert.equal(info.filamentPerKg, null);
    assert.deepEqual(info.printers.map((p: { name: string; powerW: number | null }) => [p.name, p.powerW]), [['Fake X1C', null]]);

    const body = { currency: 'CHF', filamentPerKg: 22.5, energyPerKwh: 0.3, printers: [{ id: printer.connection.row.id, powerW: 140 }] };
    assert.equal((await call('operator', 'PUT', '/api/costs', body)).statusCode, 403);
    const saved = await call('admin', 'PUT', '/api/costs', body);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().printers[0].powerW, 140);
    assert.equal((await call('viewer', 'GET', '/api/costs')).json().currency, 'CHF');

    assert.equal((await call('admin', 'PUT', '/api/costs', { ...body, currency: 'euro' })).statusCode, 400);
    assert.equal((await call('admin', 'PUT', '/api/costs', { ...body, printers: [{ id: 999, powerW: 1 }] })).statusCode, 400);
  });
});

describe('print preview', () => {
  it('describes the plates, the printer and its trays', async () => {
    const res = await call('viewer', 'GET', `${base()}/files/project?path=${encodeURIComponent('/model/Sample.gcode.3mf')}`);
    assert.equal(res.statusCode, 200, res.body);
    const preview = res.json();
    assert.deepEqual(preview.plates.map((p: { index: number; printerModel: string; thumbnail: boolean }) => [p.index, p.printerModel, p.thumbnail]), [
      [1, 'P1S', true],
      [2, 'P1S', false],
    ]);
    assert.equal(preview.plates[0].objects, SAMPLE_OBJECTS.length);
    assert.deepEqual(preview.printer, { model: 'X1C', nozzleDiameter: 0.4, powerW: 140 });
    assert.equal(preview.trays.length, 3);
    assert.equal(preview.costs.currency, 'CHF');

    const thumb = await call('viewer', 'GET', `${base()}/files/project/thumbnail?path=${encodeURIComponent('/model/Sample.gcode.3mf')}&plate=1`);
    assert.equal(thumb.statusCode, 200);
    assert.equal(thumb.headers['content-type'], 'image/png');
    const none = await call('viewer', 'GET', `${base()}/files/project/thumbnail?path=${encodeURIComponent('/model/Sample.gcode.3mf')}&plate=2`);
    assert.equal(none.statusCode, 404);
    assert.equal((await call('viewer', 'GET', `${base()}/files/project?path=${encodeURIComponent('/model/none.3mf')}`)).statusCode, 404);
    assert.equal((await call('viewer', 'GET', `${base()}/files/project?path=${encodeURIComponent('/../x.3mf')}`)).statusCode, 400);
  });

  it('remembers the mapping it started a print with', async () => {
    const res = await call('operator', 'POST', `${base()}/print`, { path: '/model/Sample.gcode.3mf', plate: 2, useAms: true, amsMapping: [1, -1, 0] });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(sent.at(-1)!.print.ams_mapping, [1, -1, 0]);
    assert.equal(sent.at(-1)!.print.param, 'Metadata/plate_2.gcode');
    // The usage tracker expects this file: started by another tool, it would be ignored.
    assert.ok((jobUsage as unknown as { expected: Map<number, { path: string }> }).expected.get(printer.connection.row.id)?.path === '/model/Sample.gcode.3mf');
  });
});

describe('timelapses API', () => {
  it('lists videos with their thumbnail and the job they belong to', async () => {
    const printerId = printer.connection.row.id;
    const job = await db.get<{ id: number }>(
      `INSERT INTO print_jobs (printer_id, printer_name, task, status, started_at, ended_at, updated_at, timelapse)
       VALUES (?, 'Fake X1C', 'Benchy', 'finished', 1000, 2000, 2000, '/timelapse/video_2026-02-01_08-00-00.mp4') RETURNING id`,
      printerId,
    );
    const res = await call('viewer', 'GET', `${base()}/timelapses?refresh=1`);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), [
      {
        name: 'video_2026-02-01_08-00-00.mp4',
        path: '/timelapse/video_2026-02-01_08-00-00.mp4',
        size: 64,
        modifiedAt: res.json()[0].modifiedAt,
        thumbnail: '/timelapse/thumbnail/video_2026-02-01_08-00-00.jpg',
        job: { id: job!.id, task: 'Benchy', status: 'finished', startedAt: 1000 },
      },
    ]);

    // Thumbnails load in parallel (queued, not through the single media stream).
    const thumbUrl = `${base()}/timelapses/thumbnail?path=${encodeURIComponent('/timelapse/thumbnail/video_2026-02-01_08-00-00.jpg')}`;
    const thumbs = await Promise.all([call('viewer', 'GET', thumbUrl), call('viewer', 'GET', thumbUrl)]);
    for (const thumb of thumbs) {
      assert.equal(thumb.statusCode, 200, thumb.body);
      assert.equal(thumb.headers['content-type'], 'image/jpeg');
      assert.equal(thumb.rawPayload.length, 16);
    }
    // Only thumbnails: this isn't a way around the file permissions.
    assert.equal((await call('viewer', 'GET', `${base()}/timelapses/thumbnail?path=${encodeURIComponent('/model/Sample.gcode.3mf')}`)).statusCode, 400);
    assert.equal((await call('viewer', 'GET', `${base()}/timelapses/thumbnail?path=${encodeURIComponent('/timelapse/thumbnail/../../x.jpg')}`)).statusCode, 400);

    // Deleting through the file browser shows at once.
    assert.equal((await call('operator', 'DELETE', `${base()}/files?path=${encodeURIComponent('/timelapse/video_2026-02-01_08-00-00.mp4')}`)).statusCode, 200);
    assert.deepEqual((await call('viewer', 'GET', `${base()}/timelapses`)).json(), []);

    printer.connection.status = 'offline';
    assert.equal((await call('viewer', 'GET', `${base()}/timelapses`)).statusCode, 409);
    printer.connection.status = 'online';
  });
});
