import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { NotificationChannel, NotificationChannelRequest, PushPreferences } from '../shared/api.ts';
import type { JobSnapshot, PrinterEvent } from '../server/bambu/job-events.ts';
import { buildApp } from '../server/app.ts';
import { channelRequest } from '../server/channels.ts';
import { db } from '../server/db.ts';
import { notifyPrinterEvent } from '../server/notify.ts';

/** Notification channels: admin API, secrets kept out of answers, delivery requests per service (stubbed fetch). */
let app: FastifyInstance;
const json = { 'content-type': 'application/json', 'x-requested-with': 'test' };
const cookies: Record<string, string> = {};
const PASSWORD = 'Sup3r-Secret!';
const realFetch = globalThis.fetch;

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}
let sent: Sent[] = [];
let answer: () => Response = () => new Response(null, { status: 200 });

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

function call(as: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const headers: Record<string, string> = { 'x-requested-with': 'test', cookie: cookies[as]! };
  if (payload) headers['content-type'] = 'application/json';
  return app.inject({ method, url, headers, payload });
}

const ALL: PushPreferences = { finished: true, failed: true, paused: true, hms: true, started: true };
const BOT_TOKEN = '123456789:AAHfiqksKZ8WmR2zSjiQ7_v4TMAKdiHm9T0';

function request(overrides: Partial<NotificationChannelRequest> = {}): NotificationChannelRequest {
  return { name: 'Phone', type: 'ntfy', enabled: true, settings: { server: 'https://ntfy.example', topic: 'printers', token: 'tk_secret' }, events: ALL, ...overrides };
}

async function create(body: NotificationChannelRequest): Promise<NotificationChannel> {
  const res = await call('admin', 'POST', '/api/notification-channels', body);
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

const job: JobSnapshot = {
  gcodeState: 'FINISH',
  task: 'Benchy @everyone',
  gcodeFile: 'benchy.gcode',
  percent: 100,
  layer: 250,
  totalLayers: 250,
  remainingMinutes: 0,
  printError: 0,
  hms: [],
};
const finished: PrinterEvent = { type: 'job_finished', job, at: 1_700_000_000_000 };

before(async () => {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), headers: init.headers as Record<string, string>, body: String(init.body) });
    return answer();
  }) as typeof fetch;
  app = await buildApp();
  await app.ready();
  const res = await app.inject({ method: 'POST', url: '/api/auth/setup', headers: json, payload: { username: 'admin', password: PASSWORD } });
  cookies.admin = cookieOf(res);
  await call('admin', 'POST', '/api/users', { username: 'operator', password: PASSWORD, role: 'operator' });
  const op = await app.inject({ method: 'POST', url: '/api/auth/login', headers: json, payload: { username: 'operator', password: PASSWORD } });
  cookies.operator = cookieOf(op);
});

after(async () => {
  globalThis.fetch = realFetch;
  await app.close();
});

beforeEach(async () => {
  sent = [];
  answer = () => new Response(null, { status: 200 });
  await db.exec('DELETE FROM notification_channels');
});

describe('notification channels API', () => {
  it('is for admins only', async () => {
    assert.equal((await app.inject({ method: 'GET', url: '/api/notification-channels' })).statusCode, 401);
    assert.equal((await call('operator', 'GET', '/api/notification-channels')).statusCode, 403);
    assert.equal((await call('operator', 'POST', '/api/notification-channels', request())).statusCode, 403);
  });

  it('creates a channel without ever sending its secrets back, and stores them encrypted', async () => {
    const created = await create(request());
    assert.deepEqual(created.settings, { server: 'https://ntfy.example', topic: 'printers' });
    assert.deepEqual(created.secretsSet, ['token']);
    assert.deepEqual(created.events, ALL);
    const listed = (await call('admin', 'GET', '/api/notification-channels')).json() as NotificationChannel[];
    assert.equal(listed.length, 1);
    assert.ok(!JSON.stringify(listed).includes('tk_secret'));
    const stored = (await db.get('SELECT settings FROM notification_channels')) as { settings: string };
    assert.ok(!stored.settings.includes('tk_secret'));
    assert.ok(!stored.settings.includes('ntfy.example'));
  });

  it('keeps a secret left blank on edit, and drops secrets when the type changes', async () => {
    const created = await create(request());
    let res = await call('admin', 'PUT', `/api/notification-channels/${created.id}`, request({ name: 'Renamed', settings: { server: 'https://ntfy.example', topic: 'other', token: '' } }));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().name, 'Renamed');
    assert.deepEqual(res.json().secretsSet, ['token']);
    await call('admin', 'POST', `/api/notification-channels/${created.id}/test`);
    assert.equal(sent.at(-1)!.headers.Authorization, 'Bearer tk_secret');
    assert.equal(JSON.parse(sent.at(-1)!.body).topic, 'other');

    res = await call('admin', 'PUT', `/api/notification-channels/${created.id}`, request({ type: 'gotify', settings: { server: 'https://gotify.example', token: '' } }));
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /Token is required/);
  });

  it('checks the settings of each type', async () => {
    const bad: [Partial<NotificationChannelRequest>, RegExp][] = [
      [{ name: '  ' }, /Name is required/],
      [{ settings: { server: 'ftp://ntfy.example', topic: 'x' } }, /https:\/\/ or http:\/\//],
      [{ settings: { server: 'https://ntfy.example', topic: 'bad topic' } }, /ntfy topic/],
      [{ settings: { server: 'https://ntfy.example', topic: 'x', extra: 'y' } }, /Unknown setting/],
      [{ type: 'discord', settings: { webhookUrl: 'https://evil.example/api/webhooks/1/x' } }, /Discord webhook URL/],
      [{ type: 'telegram', settings: { botToken: 'nope', chatId: '1' } }, /bot token/],
      [{ type: 'telegram', settings: { botToken: BOT_TOKEN, chatId: 'abc def' } }, /chat ID/],
      [{ type: 'webhook', settings: { url: 'not a url' } }, /not a valid URL/],
    ];
    for (const [overrides, error] of bad) {
      const res = await call('admin', 'POST', '/api/notification-channels', request(overrides));
      assert.equal(res.statusCode, 400, JSON.stringify(overrides));
      assert.match(res.json().error, error);
    }
  });

  it('reports a failed test with the service reason and records it', async () => {
    const created = await create(request({ type: 'telegram', settings: { botToken: BOT_TOKEN, chatId: '-100123' } }));
    answer = () => Response.json({ ok: false, description: 'Bad Request: chat not found' }, { status: 400 });
    const res = await call('admin', 'POST', `/api/notification-channels/${created.id}/test`);
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error, 'HTTP 400: Bad Request: chat not found');
    const [listed] = (await call('admin', 'GET', '/api/notification-channels')).json() as NotificationChannel[];
    assert.equal(listed!.lastError, 'HTTP 400: Bad Request: chat not found');

    answer = () => new Response(null, { status: 200 });
    assert.equal((await call('admin', 'POST', `/api/notification-channels/${created.id}/test`)).statusCode, 200);
    const [fixed] = (await call('admin', 'GET', '/api/notification-channels')).json() as NotificationChannel[];
    assert.equal(fixed!.lastError, null);
    assert.ok(fixed!.lastSuccessAt);
  });

  it('deletes a channel', async () => {
    const created = await create(request());
    assert.equal((await call('admin', 'DELETE', `/api/notification-channels/${created.id}`)).statusCode, 200);
    assert.equal((await call('admin', 'DELETE', `/api/notification-channels/${created.id}`)).statusCode, 404);
  });
});

describe('printer events to channels', () => {
  it('sends an event to the enabled channels that want it, and to no others', async () => {
    await create(request({ name: 'wants finished' }));
    await create(request({ name: 'disabled', enabled: false }));
    await create(request({ name: 'no finished', events: { ...ALL, finished: false } }));
    await notifyPrinterEvent({ id: 1, name: 'X1C' }, finished);
    assert.equal(sent.length, 1);
    const body = JSON.parse(sent[0]!.body);
    assert.equal(body.title, 'X1C: print finished');
    assert.equal(body.message, 'Benchy @everyone');
  });

  it('signs webhook bodies with HMAC-SHA256 when a signing secret is set', async () => {
    await create(request({ type: 'webhook', settings: { url: 'http://192.168.1.20:8123/api/webhook/abc', signingSecret: 's3cret' } }));
    await notifyPrinterEvent({ id: 1, name: 'X1C' }, finished);
    assert.equal(sent.length, 1, 'LAN destinations are allowed (admin-chosen)');
    const { body, headers } = sent[0]!;
    assert.equal(headers['X-Bambu-Signature-256'], `sha256=${crypto.createHmac('sha256', 's3cret').update(body).digest('hex')}`);
    const payload = JSON.parse(body);
    assert.equal(payload.event, 'finished');
    assert.equal(payload.type, 'job_finished');
    assert.deepEqual(payload.printer, { id: 1, name: 'X1C' });
    assert.equal(payload.job.task, 'Benchy @everyone');
  });
});

describe('channel requests', () => {
  const message = { kind: 'failed' as const, title: 'P1S: print failed', body: 'Benchy', url: '/#/printer/2', urgency: 'high' as const };
  const context = { printer: { id: 2, name: 'P1S' }, event: finished };

  it('builds a Discord embed that never pings', () => {
    const r = channelRequest('discord', { webhookUrl: 'https://discord.com/api/webhooks/1/abc' }, message, context, 0);
    assert.equal(r.url, 'https://discord.com/api/webhooks/1/abc');
    const body = JSON.parse(r.body);
    assert.deepEqual(body.allowed_mentions, { parse: [] });
    assert.equal(body.embeds[0].title, 'P1S: print failed');
  });

  it('sends Telegram plain text to the bot API', () => {
    const r = channelRequest('telegram', { botToken: BOT_TOKEN, chatId: '@printers' }, message, context);
    assert.equal(r.url, `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
    assert.deepEqual(JSON.parse(r.body), { chat_id: '@printers', text: 'P1S: print failed\nBenchy', disable_web_page_preview: true });
  });

  it('gives Gotify its key header and a higher priority for urgent events', () => {
    const r = channelRequest('gotify', { server: 'http://gotify.lan', token: 'Axyz' }, message, context);
    assert.equal(r.url, 'http://gotify.lan/message');
    assert.equal(r.headers['X-Gotify-Key'], 'Axyz');
    assert.equal(JSON.parse(r.body).priority, 8);
  });

  it('publishes ntfy JSON to the server root with the topic in the body', () => {
    const r = channelRequest('ntfy', { server: 'https://ntfy.sh', topic: 'printers' }, message, context);
    assert.equal(r.url, 'https://ntfy.sh/');
    assert.equal(r.headers.Authorization, undefined);
    const body = JSON.parse(r.body);
    assert.equal(body.topic, 'printers');
    assert.equal(body.priority, 4);
    assert.deepEqual(body.tags, ['x']);
  });
});
