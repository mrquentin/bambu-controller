import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.ts';
import { PrinterConnection } from '../server/bambu/printer.ts';
import { db } from '../server/db.ts';
import { manager, type ManagedPrinter } from '../server/manager.ts';
import { render } from '../server/metrics.ts';

/** Prometheus metrics: authentication, exposition format and values from a printer's state and history. */
let app: FastifyInstance;
let printer: ManagedPrinter;
let cookie = '';
let token = '';
const json = { 'content-type': 'application/json', 'x-requested-with': 'test' };

before(async () => {
  app = await buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', headers: json, payload: { username: 'admin', password: 'Sup3r-Secret!' } });
  cookie = String(setup.headers['set-cookie']).split(';')[0];
  const created = await app.inject({ method: 'POST', url: '/api/tokens', headers: { ...json, cookie }, payload: { name: 'prometheus', role: 'viewer', days: null } });
  token = created.json().token;

  // No MQTT in tests: keep the connection from dialing the fake address.
  const start = PrinterConnection.prototype.start;
  PrinterConnection.prototype.start = () => {};
  const row = await manager.create({ name: 'Lab "X1C"', model: 'X1C', serial: '00M09A350100001', ip: '127.0.0.1', access_code: '12345678', camera: 'none', tls_verify: 0 });
  PrinterConnection.prototype.start = start;
  printer = manager.get(row.id)!;
  printer.connection.status = 'online';
  printer.connection.lastReportAt = 1_700_000_000_000;
  printer.connection.state = {
    gcode_state: 'RUNNING',
    mc_percent: 42,
    mc_remaining_time: 30,
    layer_num: 10,
    total_layer_num: 200,
    nozzle_temper: 219.84,
    nozzle_target_temper: 220,
    bed_temper: 55,
    bed_target_temper: 55,
    chamber_temper: 31,
    cooling_fan_speed: '15',
    big_fan1_speed: '0',
    wifi_signal: '-48dBm',
    lights_report: [{ node: 'chamber_light', mode: 'on' }],
    hms: [{ attr: 1, code: 2 }],
  };
  const insert = 'INSERT INTO print_jobs (printer_id, printer_name, status, started_at, ended_at, updated_at, paused_ms) VALUES (?, ?, ?, ?, ?, ?, ?)';
  await db.run(insert, row.id, row.name, 'finished', 0, 3_600_000, 0, 600_000);
  await db.run(insert, row.id, row.name, 'finished', 0, 1_000_000, 0, 0);
  await db.run(insert, row.id, row.name, 'failed', 0, 500_000, 0, 0);
});

after(async () => {
  await manager.remove(printer);
  await app.close();
});

describe('Prometheus metrics', () => {
  it('needs a session or an API token', async () => {
    assert.equal((await app.inject({ method: 'GET', url: '/metrics' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer bc_nope' } })).statusCode, 401);
  });

  it('serves the same text at /metrics, /api/metrics and /api/v1/metrics', async () => {
    const bodies: string[] = [];
    for (const url of ['/metrics', '/api/metrics', '/api/v1/metrics']) {
      const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.headers['content-type'], 'text/plain; version=0.0.4; charset=utf-8');
      bodies.push(res.body.replace(/^bambu_printer_print_remaining.*$/m, ''));
    }
    assert.equal(new Set(bodies).size, 1);
    assert.equal((await app.inject({ method: 'GET', url: '/metrics', headers: { cookie } })).statusCode, 200);
  });

  it("reports the printer's readings and history", async () => {
    const body = (await app.inject({ method: 'GET', url: '/metrics', headers: { cookie } })).body;
    const who = 'printer="Lab \\"X1C\\"",serial="00M09A350100001"';
    for (const line of [
      `bambu_printer_connected{${who}} 1`,
      `bambu_printer_state{${who},state="RUNNING"} 1`,
      `bambu_printer_state{${who},state="IDLE"} 0`,
      `bambu_printer_printing{${who}} 1`,
      `bambu_printer_print_progress_ratio{${who}} 0.42`,
      `bambu_printer_print_remaining_seconds{${who}} 1800`,
      `bambu_printer_print_layer{${who}} 10`,
      `bambu_printer_nozzle_temperature_celsius{${who},nozzle="0"} 219.8`,
      `bambu_printer_bed_target_temperature_celsius{${who}} 55`,
      `bambu_printer_chamber_temperature_celsius{${who}} 31`,
      `bambu_printer_fan_speed_ratio{${who},fan="part"} 1`,
      `bambu_printer_fan_speed_ratio{${who},fan="aux"} 0`,
      `bambu_printer_light_on{${who}} 1`,
      `bambu_printer_hms_alerts{${who}} 1`,
      `bambu_printer_wifi_signal_dbm{${who}} -48`,
      `bambu_printer_last_report_timestamp_seconds{${who}} 1700000000`,
      `bambu_jobs_total{${who},status="finished"} 2`,
      `bambu_jobs_total{${who},status="failed"} 1`,
      `bambu_jobs_total{${who},status="interrupted"} 0`,
      `bambu_print_time_seconds_total{${who}} 4500`,
      '# TYPE bambu_jobs_total counter',
    ]) {
      assert.ok(body.split('\n').includes(line), `missing: ${line}`);
    }
    assert.match(body, /^bambu_controller_info\{version="[^"]+"\} 1$/m);
  });

  it('escapes label values and leaves out empty families', () => {
    const text = render([
      { name: 'a', help: 'A.', type: 'gauge', samples: [{ labels: { l: 'back\\slash "q"\nnl' }, value: 1 }] },
      { name: 'b', help: 'B.', type: 'gauge', samples: [] },
    ]);
    assert.equal(text, '# HELP a A.\n# TYPE a gauge\na{l="back\\\\slash \\"q\\"\\nnl"} 1\n');
  });
});
