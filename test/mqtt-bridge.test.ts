import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Aedes } from 'aedes';
import mqtt, { type MqttClient } from 'mqtt';
import type { PrinterEvent } from '../server/bambu/job-events.ts';
import { PrinterConnection } from '../server/bambu/printer.ts';
import type { MqttConfig } from '../server/config.ts';
import { MqttBridge } from '../server/mqtt-bridge.ts';

/** The MQTT bridge against a real broker (aedes over TCP): state, discovery, events, removal. */
let broker: Aedes;
let server: net.Server;
let url = '';
let observer: MqttClient;
let messages: { topic: string; payload: string }[] = [];

const SERIAL = '01P00A000000001';
const row = { id: 1, name: 'Garage P1S', model: 'P1S', serial: SERIAL, ip: '127.0.0.1', access_code: '12345678', camera: 'auto' as const, tls_verify: 0, created_at: 0 };

class FakeManager extends EventEmitter {
  printers: { connection: PrinterConnection }[] = [];
  all() {
    return this.printers;
  }
}

async function waitFor(predicate: (m: { topic: string; payload: string }) => boolean, what: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = messages.findLast(predicate);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`never received ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const config = (): MqttConfig => ({
  url,
  username: null,
  password: null,
  clientId: 'bridge-test',
  topicPrefix: 'bambu-controller',
  discoveryPrefix: 'homeassistant',
  caFile: null,
});

before(async () => {
  broker = await Aedes.createBroker();
  server = net.createServer(broker.handle as (socket: net.Socket) => void);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `mqtt://127.0.0.1:${(server.address() as AddressInfo).port}`;
  observer = await mqtt.connectAsync(url, { clientId: 'observer' });
  observer.on('message', (topic, payload) => messages.push({ topic, payload: payload.toString() }));
  await observer.subscribeAsync('#');
});

after(async () => {
  await observer.endAsync();
  await new Promise<void>((resolve) => broker.close(() => resolve()));
  server.close();
});

describe('MQTT bridge', () => {
  const source = new FakeManager();
  const connection = new PrinterConnection({ ...row });
  let bridge: MqttBridge;

  it('publishes discovery, availability and state once connected, and clears printers that are gone', async () => {
    // Left over from a printer deleted while the app was not running.
    await observer.publishAsync('bambu-controller/OLD0000001/availability', 'offline', { retain: true });
    await observer.publishAsync('homeassistant/sensor/bambu_OLD0000001/progress/config', '{}', { retain: true });

    connection.status = 'online';
    connection.state = { gcode_state: 'RUNNING', mc_percent: 42, mc_remaining_time: 30, nozzle_temper: 220.04, lights_report: [{ node: 'chamber_light', mode: 'off' }] };
    source.printers = [{ connection }];
    bridge = new MqttBridge(config(), source, { throttleMs: 50 });
    bridge.start();

    await waitFor((m) => m.topic === 'bambu-controller/status' && m.payload === 'online', 'bridge status');
    await waitFor((m) => m.topic === `bambu-controller/${SERIAL}/availability` && m.payload === 'online', 'availability');
    const state = JSON.parse((await waitFor((m) => m.topic === `bambu-controller/${SERIAL}/state`, 'state')).payload);
    assert.equal(state.status, 'running');
    assert.equal(state.progress, 42);
    assert.equal(state.remaining_minutes, 30);
    assert.equal(state.nozzle_temp, 220);
    assert.equal(state.light, 'OFF');
    assert.equal(state.printing, true);

    const progress = JSON.parse(
      (await waitFor((m) => m.topic === `homeassistant/sensor/bambu_${SERIAL}/progress/config`, 'discovery')).payload,
    );
    assert.equal(progress.unique_id, `bambu_${SERIAL}_progress`);
    assert.equal(progress.state_topic, `bambu-controller/${SERIAL}/state`);
    assert.equal(progress.value_template, '{{ value_json.progress }}');
    assert.deepEqual(progress.device.identifiers, [`bambu_${SERIAL}`]);
    assert.equal(progress.device.name, 'Garage P1S');
    assert.equal(progress.availability.length, 2);
    await waitFor((m) => m.topic === `homeassistant/event/bambu_${SERIAL}/event/config`, 'event entity discovery');

    await waitFor((m) => m.topic === 'homeassistant/sensor/bambu_OLD0000001/progress/config' && m.payload === '', 'stale printer cleared');
    assert.equal(bridge.status().connected, true);
  });

  it('throttles state updates but always sends the latest', async () => {
    messages = [];
    for (const percent of [43, 44, 45]) {
      connection.state.mc_percent = percent;
      connection.emit('update');
    }
    const state = JSON.parse((await waitFor((m) => m.topic === `bambu-controller/${SERIAL}/state` && m.payload.includes('"progress":45'), 'latest state')).payload);
    assert.equal(state.progress, 45);
    // Only the states for these updates: one from the previous test may still be in flight.
    const sent = messages.filter((m) => m.topic.endsWith('/state') && [43, 44, 45].includes(JSON.parse(m.payload).progress));
    assert.ok(sent.length <= 2, `${sent.length} state messages`);
  });

  it('marks the printer unavailable when it disconnects', async () => {
    connection.status = 'offline';
    connection.emit('update');
    await waitFor((m) => m.topic === `bambu-controller/${SERIAL}/availability` && m.payload === 'offline', 'offline availability');
    connection.status = 'online';
    connection.emit('update');
  });

  it('publishes job events for the Home Assistant event entity', async () => {
    const event: PrinterEvent = {
      type: 'job_failed',
      printError: 0x0300400c,
      at: 0,
      job: { gcodeState: 'FAILED', task: 'Benchy', gcodeFile: null, percent: 50, layer: 5, totalLayers: 10, remainingMinutes: 5, printError: 0x0300400c, hms: [] },
    };
    connection.emit('event', event);
    const payload = JSON.parse((await waitFor((m) => m.topic === `bambu-controller/${SERIAL}/event`, 'event')).payload);
    assert.equal(payload.event_type, 'print_failed');
    assert.equal(payload.print_error, '0300_400C');
    assert.equal(payload.task, 'Benchy');
  });

  it("removes a deleted printer's entities, and goes offline when stopped", async () => {
    source.printers = [];
    source.emit('removed', row);
    await waitFor((m) => m.topic === `homeassistant/sensor/bambu_${SERIAL}/progress/config` && m.payload === '', 'discovery cleared');
    await waitFor((m) => m.topic === `bambu-controller/${SERIAL}/state` && m.payload === '', 'state cleared');
    await bridge.stop();
    await waitFor((m) => m.topic === 'bambu-controller/status' && m.payload === 'offline', 'bridge offline');
    assert.equal(source.listenerCount('added'), 0);
  });
});
