import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type tls from 'node:tls';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import selfsigned from 'selfsigned';
import { buildApp } from '../server/app.ts';
import { config } from '../server/config.ts';
import { db } from '../server/db.ts';
import { manager, type ManagedPrinter } from '../server/manager.ts';
import { PrinterConnection } from '../server/bambu/printer.ts';
import { startFakeFtps } from '../scripts/fake-ftps.ts';
import { buildSample3mf } from '../scripts/sample-3mf.ts';

/** The library: moving printer files to this server, browsing, playing, printing from it, against a fake printer. */
let app: FastifyInstance;
let ftpServer: tls.Server;
let printer: ManagedPrinter;
const cookies: Record<string, string> = {};
const sample = buildSample3mf();
const video = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
const files = new Map<string, Buffer>([
  ['/Benchy.gcode.3mf', sample],
  ['/cache/Cube.gcode.3mf', sample],
  ['/timelapse/video_2026-03-01_10-00-00.mp4', video],
  ['/timelapse/thumbnail/video_2026-03-01_10-00-00.jpg', Buffer.from('jpeg')],
  ['/log/system.log', Buffer.from('log')],
]);
const sent: Record<string, any>[] = [];

const call = (as: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: method as 'GET',
    url,
    headers: { cookie: cookies[as], 'x-requested-with': 'test', ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const q = encodeURIComponent;
const base = () => `/api/printers/${printer.connection.row.id}`;
const onDisk = (p: string) => path.join(config.libraryDir, ...p.split('/').filter(Boolean));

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
    assert.equal((await call('admin', 'POST', '/api/users', { username: role, password: 'Sup3r-Secret!', role })).statusCode, 200);
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'test' },
      payload: { username: role, password: 'Sup3r-Secret!' },
    });
    cookies[role] = String(res.headers['set-cookie']).split(';')[0];
  }

  const pems = await selfsigned.generate([{ name: 'commonName', value: '01P00A000000003' }], { keySize: 2048 });
  ftpServer = await startFakeFtps({ host: '127.0.0.1', port: 0, password: '12345678', tlsOptions: { key: pems.private, cert: pems.cert }, files });
  const start = PrinterConnection.prototype.start;
  PrinterConnection.prototype.start = () => {};
  const row = await manager.create({ name: 'Garage X1C', model: 'X1C', serial: '01P00A000000003', ip: '127.0.0.1', access_code: '12345678', camera: 'none', tls_verify: 0 });
  PrinterConnection.prototype.start = start;
  printer = manager.get(row.id)!;
  printer.connection.send = async (payload) => void sent.push(payload as Record<string, any>);
  printer.ftps.port = (ftpServer.address() as AddressInfo).port;
  printer.connection.status = 'online';
  printer.connection.state = { nozzle_diameter: '0.4' };
});

after(async () => {
  await manager.remove(printer);
  ftpServer.close();
  await app.close();
});

describe('library', () => {
  it('starts with its two folders', async () => {
    const res = await call('viewer', 'GET', '/api/library?path=/');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().map((f: { name: string }) => f.name), ['prints', 'timelapses']);
    assert.deepEqual((await call('viewer', 'GET', `/api/library?path=${q('/prints')}`)).json(), []);
  });

  it('moves a print file off the printer (operators only)', async () => {
    assert.equal((await call('viewer', 'POST', `${base()}/files/move`, { path: '/Benchy.gcode.3mf' })).statusCode, 403);
    const res = await call('operator', 'POST', `${base()}/files/move`, { path: '/Benchy.gcode.3mf' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { path: '/prints/Benchy.gcode.3mf' });
    assert.equal(files.has('/Benchy.gcode.3mf'), false);
    assert.deepEqual(fs.readFileSync(onDisk('/prints/Benchy.gcode.3mf')), sample);

    const list = (await call('viewer', 'GET', `/api/library?path=${q('/prints')}`)).json();
    assert.deepEqual(list.map((f: { name: string; size: number }) => [f.name, f.size]), [['Benchy.gcode.3mf', sample.length]]);
  });

  it('keeps both files when the name is taken', async () => {
    files.set('/Benchy.gcode.3mf', sample);
    const res = await call('operator', 'POST', `${base()}/files/move`, { path: '/Benchy.gcode.3mf' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { path: '/prints/Benchy (2).gcode.3mf' });
    await call('operator', 'DELETE', `/api/library?path=${q('/prints/Benchy (2).gcode.3mf')}`);
  });

  it('only moves print files and timelapses, and not the one being printed', async () => {
    const res = await call('operator', 'POST', `${base()}/files/move`, { path: '/log/system.log' });
    assert.equal(res.statusCode, 400);
    assert.equal(files.has('/log/system.log'), true);
    assert.equal((await call('operator', 'POST', `${base()}/files/move`, { path: '/nope.3mf' })).statusCode, 404);

    printer.connection.state = { nozzle_diameter: '0.4', gcode_state: 'RUNNING', gcode_file: '/cache/Cube.gcode.3mf' };
    try {
      assert.equal((await call('operator', 'POST', `${base()}/files/move`, { path: '/cache/Cube.gcode.3mf' })).statusCode, 409);
      assert.equal(files.has('/cache/Cube.gcode.3mf'), true);
    } finally {
      printer.connection.state = { nozzle_diameter: '0.4' };
    }
  });

  it('moves a timelapse with its thumbnail and keeps it linked to its print', async () => {
    const { id } = (await db.get<{ id: number }>(
      `INSERT INTO print_jobs (printer_id, printer_name, task, status, started_at, ended_at, updated_at, timelapse)
       VALUES (?, 'Garage X1C', 'Benchy', 'finished', 1000, 2000, 2000, '/timelapse/video_2026-03-01_10-00-00.mp4') RETURNING id`,
      printer.connection.row.id,
    ))!;
    const res = await call('operator', 'POST', `${base()}/files/move`, { path: '/timelapse/video_2026-03-01_10-00-00.mp4' });
    assert.equal(res.statusCode, 200, res.body);
    const saved = '/timelapses/Garage X1C/video_2026-03-01_10-00-00.mp4';
    assert.equal(res.json().path, saved);
    assert.equal(files.has('/timelapse/video_2026-03-01_10-00-00.mp4'), false);
    assert.equal(files.has('/timelapse/thumbnail/video_2026-03-01_10-00-00.jpg'), false);

    const gallery = (await call('viewer', 'GET', '/api/library/timelapses')).json();
    assert.deepEqual(gallery, [
      {
        name: 'video_2026-03-01_10-00-00.mp4',
        path: saved,
        size: video.length,
        modifiedAt: gallery[0].modifiedAt,
        thumbnail: `${saved}.jpg`,
        job: { id, task: 'Benchy', status: 'finished', startedAt: 1000 },
        printerId: printer.connection.row.id,
        folder: 'Garage X1C',
      },
    ]);
    // Not on the printer any more.
    assert.deepEqual((await call('viewer', 'GET', `${base()}/timelapses?refresh=1`)).json(), []);

    const history = (await call('viewer', 'GET', '/api/history')).json();
    const job = history.jobs.find((j: { id: number }) => j.id === id);
    assert.equal(job.timelapse, null);
    assert.equal(job.libraryTimelapse, saved);

    const thumb = await call('viewer', 'GET', `/api/library/thumbnail?path=${q(`${saved}.jpg`)}`);
    assert.equal(thumb.statusCode, 200);
    assert.equal(thumb.body, 'jpeg');
  });

  it('streams videos with byte ranges', async () => {
    const url = `/api/library/stream?path=${q('/timelapses/Garage X1C/video_2026-03-01_10-00-00.mp4')}`;
    const whole = await call('viewer', 'GET', url);
    assert.equal(whole.statusCode, 200);
    assert.equal(whole.headers['content-type'], 'video/mp4');
    assert.deepEqual(whole.rawPayload, video);
    const part = await call('viewer', 'GET', url, undefined, { range: 'bytes=10-19' });
    assert.equal(part.statusCode, 206);
    assert.equal(part.headers['content-range'], `bytes 10-19/${video.length}`);
    assert.deepEqual(part.rawPayload, video.subarray(10, 20));
    assert.equal((await call('viewer', 'GET', url, undefined, { range: 'bytes=500-' })).statusCode, 416);
    const download = await call('viewer', 'GET', `/api/library/download?path=${q('/prints/Benchy.gcode.3mf')}`);
    assert.equal(download.statusCode, 200);
    assert.match(String(download.headers['content-disposition']), /attachment; filename="Benchy.gcode.3mf"/);
  });

  it('refuses paths outside the library', async () => {
    assert.equal((await call('viewer', 'GET', `/api/library?path=${q('/prints/../../etc')}`)).statusCode, 400);
    assert.equal((await call('viewer', 'GET', `/api/library?path=${q('/etc')}`)).statusCode, 404);
    assert.equal((await call('viewer', 'GET', `/api/library/download?path=${q('/bambu-controller.db')}`)).statusCode, 404);
    fs.symlinkSync(config.dataDir, onDisk('/prints/escape'));
    try {
      assert.equal((await call('viewer', 'GET', `/api/library?path=${q('/prints/escape')}`)).statusCode, 404);
      assert.equal((await call('viewer', 'GET', `/api/library/download?path=${q('/prints/escape/secret.key')}`)).statusCode, 404);
    } finally {
      fs.unlinkSync(onDisk('/prints/escape'));
    }
  });

  it('previews and prints a library file by sending it to the printer first', async () => {
    const preview = await call('operator', 'GET', `${base()}/files/project?path=${q('/prints/Benchy.gcode.3mf')}&source=library`);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().path, '/prints/Benchy.gcode.3mf');
    assert.ok(preview.json().plates.length > 0);

    sent.length = 0;
    const res = await call('operator', 'POST', `${base()}/print`, { path: '/prints/Benchy.gcode.3mf', source: 'library', plate: 1 });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(files.get('/Benchy.gcode.3mf'), sample);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].print.command, 'project_file');
    assert.match(sent[0].print.url, /Benchy\.gcode\.3mf$/);
    // Still in the library.
    assert.ok(fs.existsSync(onDisk('/prints/Benchy.gcode.3mf')));
  });

  it('adds uploaded print files under /prints only', async () => {
    const boundary = '----library';
    const body = (name: string) =>
      Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        sample,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
    const upload = (dir: string, name: string) =>
      app.inject({
        method: 'POST',
        url: `/api/library/upload?path=${q(dir)}`,
        headers: { cookie: cookies.operator, 'x-requested-with': 'test', 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: body(name),
      });
    const ok = await upload('/prints', 'Cube.3mf');
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(fs.readFileSync(onDisk('/prints/Cube.3mf')), sample);
    assert.equal((await upload('/prints', 'notes.txt')).statusCode, 400);
    assert.equal((await upload('/timelapses', 'Cube.3mf')).statusCode, 400);
  });

  it('deletes library files (operators only) and unlinks deleted timelapses', async () => {
    const saved = '/timelapses/Garage X1C/video_2026-03-01_10-00-00.mp4';
    assert.equal((await call('viewer', 'DELETE', `/api/library?path=${q(saved)}`)).statusCode, 403);
    assert.equal((await call('operator', 'DELETE', `/api/library?path=${q(saved)}`)).statusCode, 200);
    assert.equal(fs.existsSync(onDisk(saved)), false);
    assert.equal(fs.existsSync(onDisk(`${saved}.jpg`)), false);
    assert.deepEqual((await call('viewer', 'GET', '/api/library/timelapses')).json(), []);
    const rows = await db.all<{ timelapse: string | null }>('SELECT timelapse FROM print_jobs');
    assert.ok(rows.every((r) => r.timelapse === null));
    assert.equal((await call('operator', 'DELETE', `/api/library?path=${q('/prints')}`)).statusCode, 400);
  });
});
