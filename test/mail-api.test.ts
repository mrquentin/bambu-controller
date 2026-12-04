import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { MailMessage } from '../server/mail.ts';

/** Account emails, emailed links and "Forgot password?" with SMTP configured (messages captured, nothing sent). */
process.env.SMTP_HOST = 'smtp.example.test';
process.env.SMTP_FROM = 'Printers <printers@example.test>';
process.env.PUBLIC_URL = 'https://printers.example.test';

// config.ts reads the environment when first imported: after the variables above.
const { buildApp } = await import('../server/app.ts');
const { invitationEmail, mailer, transportOptions } = await import('../server/mail.ts');

let app: FastifyInstance;
const cookies: Record<string, string> = {};
const PASSWORD = 'Sup3r-Secret!';
let sent: MailMessage[] = [];
let failNext = false;

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];
const settle = () => new Promise((resolve) => setImmediate(resolve));

function call(as: string | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const headers: Record<string, string> = { 'x-requested-with': 'test' };
  if (payload) headers['content-type'] = 'application/json';
  if (as) headers.cookie = cookies[as]!;
  return app.inject({ method, url, headers, payload });
}

async function login(as: string, username: string, password = PASSWORD) {
  const res = await call(null, 'POST', '/api/auth/login', { username, password });
  if (res.statusCode === 200) cookies[as] = cookieOf(res);
  return res.statusCode;
}

const tokenIn = (message: MailMessage) => /#\/link\/([\w-]{43})/.exec(message.text)![1]!;
const userId = async (username: string) =>
  ((await call('admin', 'GET', '/api/users')).json() as { id: number; username: string }[]).find((u) => u.username === username)!.id;

before(async () => {
  mailer.send = async (message) => {
    if (failNext) {
      failNext = false;
      throw new Error('550 mailbox unavailable');
    }
    sent.push(message);
  };
  app = await buildApp();
  await app.ready();
  const res = await call(null, 'POST', '/api/auth/setup', { username: 'admin', password: PASSWORD });
  cookies.admin = cookieOf(res);
});

after(async () => {
  await app.close();
});

describe('account emails', () => {
  it('the app reports that email is available', async () => {
    assert.equal((await call(null, 'GET', '/api/auth/state')).json().mail, true);
    const status = (await call('admin', 'GET', '/api/mail')).json();
    assert.deepEqual(status, { enabled: true, from: 'Printers <printers@example.test>', publicUrl: 'https://printers.example.test' });
  });

  it('the test email needs an address on the account', async () => {
    const res = await call('admin', 'POST', '/api/mail/test');
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /Add an email address/);
  });

  it('changing your own address needs your password and a valid address', async () => {
    assert.equal((await call('admin', 'PUT', '/api/auth/email', { email: 'admin@example.test', password: 'wrong' })).statusCode, 400);
    for (const email of ['not-an-email', 'a@b.test\r\nBcc: x@y.test', '<a@b.test>']) {
      const res = await call('admin', 'PUT', '/api/auth/email', { email, password: PASSWORD });
      assert.equal(res.statusCode, 400, email);
      assert.equal(res.json().error, 'Enter a valid email address');
    }
    assert.equal((await call('admin', 'PUT', '/api/auth/email', { email: ' Admin@Example.test ', password: PASSWORD })).statusCode, 200);
    assert.equal((await call('admin', 'GET', '/api/auth/state')).json().user.email, 'Admin@Example.test');
  });

  it('sends the test email to the admin', async () => {
    sent = [];
    const res = await call('admin', 'POST', '/api/mail/test', { locale: 'fr' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, 'Admin@Example.test');
    assert.match(sent[0]!.subject, /Test/);
  });

  it('reports a refused test email', async () => {
    failNext = true;
    const res = await call('admin', 'POST', '/api/mail/test');
    assert.equal(res.statusCode, 502);
    assert.match(res.json().error, /550 mailbox unavailable/);
  });

  it('signs in with the email, ignoring case, as well as the username', async () => {
    assert.equal(await login('admin', 'admin@example.TEST'), 200);
    assert.equal(await login('admin', 'admin'), 200);
  });

  it("a username and an email can't name two different accounts", async () => {
    const taken = await call('admin', 'POST', '/api/users', { username: 'admin@example.test', password: PASSWORD });
    assert.equal(taken.statusCode, 409);
    const dup = await call('admin', 'POST', '/api/users', { username: 'bob', password: PASSWORD, email: 'ADMIN@example.test' });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error, 'Another account already uses this email');
    const asUsername = await call('admin', 'POST', '/api/users', { username: 'bob', password: PASSWORD, email: 'admin' });
    assert.equal(asUsername.statusCode, 400); // not an address at all

    const ok = await call('admin', 'POST', '/api/users', { username: 'bob', password: PASSWORD, role: 'operator', email: 'bob@example.test' });
    assert.equal(ok.statusCode, 200, ok.body);
    const bob = await userId('bob');
    assert.equal((await call('admin', 'PUT', `/api/users/${bob}/email`, { email: 'admin@example.test' })).statusCode, 409);
    assert.equal((await call('admin', 'PUT', `/api/users/${bob}/email`, { email: 'Bob@Example.test' })).statusCode, 200); // own address
  });
});

describe('emailed links', () => {
  it('an emailed invitation links to PUBLIC_URL and gives the account that address', async () => {
    sent = [];
    const res = await call('admin', 'POST', '/api/account-links', { role: 'viewer', email: 'carol@example.test', locale: 'en' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().emailedTo, 'carol@example.test');
    assert.equal(res.json().link.email, 'carol@example.test');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, 'carol@example.test');
    assert.match(sent[0]!.text, /admin invited you to Bambu Controller \(https:\/\/printers\.example\.test\) as viewer/);
    assert.ok(sent[0]!.text.includes(`https://printers.example.test/#/link/${res.json().token}`));
    assert.ok(sent[0]!.html.includes(`https://printers.example.test/#/link/${res.json().token}`));

    const token = tokenIn(sent[0]!);
    const preview = (await call(null, 'POST', '/api/auth/link', { token })).json();
    assert.equal(preview.email, 'carol@example.test');
    // The address in the request is ignored: the invitation fixes it.
    const accept = await call(null, 'POST', '/api/auth/link/accept', { token, username: 'carol', password: PASSWORD, email: 'other@example.test' });
    assert.equal(accept.statusCode, 200, accept.body);
    cookies.carol = cookieOf(accept);
    assert.equal((await call('carol', 'GET', '/api/auth/state')).json().user.email, 'carol@example.test');
  });

  it("can't invite an address an account already uses", async () => {
    const res = await call('admin', 'POST', '/api/account-links', { role: 'viewer', email: 'CAROL@example.test' });
    assert.equal(res.statusCode, 409);
  });

  it('a refused invitation email leaves no usable link', async () => {
    failNext = true;
    const res = await call('admin', 'POST', '/api/account-links', { role: 'viewer', email: 'dave@example.test' });
    assert.equal(res.statusCode, 502);
    assert.equal((await call('admin', 'GET', '/api/account-links')).json().length, 0);
  });

  it('an invitation without email can take an optional address when accepted', async () => {
    const { token } = (await call('admin', 'POST', '/api/account-links', { role: 'viewer' })).json();
    const bad = await call(null, 'POST', '/api/auth/link/accept', { token, username: 'erin', password: PASSWORD, email: 'bob@example.test' });
    assert.equal(bad.statusCode, 409);
    const res = await call(null, 'POST', '/api/auth/link/accept', { token, username: 'erin', password: PASSWORD, email: 'erin@example.test' });
    assert.equal(res.statusCode, 200, res.body);
  });

  it('an admin can email a reset link, to accounts that have an address', async () => {
    sent = [];
    const res = await call('admin', 'POST', `/api/users/${await userId('bob')}/reset-link`, { send: true, locale: 'fr' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().emailedTo, 'Bob@Example.test');
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.subject, /Réinitialisation/);

    await call('admin', 'POST', '/api/users', { username: 'frank', password: PASSWORD });
    const none = await call('admin', 'POST', `/api/users/${await userId('frank')}/reset-link`, { send: true });
    assert.equal(none.statusCode, 400);
    assert.equal(none.json().error, 'This account has no email address');
  });
});

describe('forgot password', () => {
  it('answers the same whatever the account, and only emails accounts with an address', async () => {
    sent = [];
    for (const loginName of ['nobody', 'frank', 'carol@example.test']) {
      const res = await call(null, 'POST', '/api/auth/forgot', { login: loginName, locale: 'en' });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { ok: true });
    }
    await settle();
    assert.deepEqual(sent.map((m) => m.to), ['carol@example.test']);
    assert.match(sent[0]!.text, /for the account carol/);

    const actions = (await call('admin', 'GET', '/api/audit')).json().filter((a: { action: string }) => a.action === 'auth.forgot');
    assert.deepEqual(actions.map((a: { outcome: string }) => a.outcome).sort(), ['failure', 'failure', 'success']);
  });

  it('the emailed link sets a new password; created by nobody', async () => {
    const token = tokenIn(sent[0]!);
    const pending = (await call('admin', 'GET', '/api/account-links')).json().find((l: { username: string }) => l.username === 'carol');
    assert.equal(pending.createdBy, null);
    const res = await call(null, 'POST', '/api/auth/link/accept', { token, password: 'Brand-New-Secret-1' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await login('carol', 'carol', 'Brand-New-Secret-1'), 200);
  });

  it('sends at most one email per account every few minutes', async () => {
    sent = [];
    await call(null, 'POST', '/api/auth/forgot', { login: 'carol' });
    await call(null, 'POST', '/api/auth/forgot', { login: 'carol' });
    await settle();
    assert.equal(sent.length, 1);
  });
});

describe('mail module', () => {
  const base = { host: 'h', user: null, password: null, from: 'f@example.test' };

  it('never sends in clear text unless SMTP_TLS=none', () => {
    const at = (port: number, tls: 'auto' | 'tls' | 'starttls' | 'none') => {
      const o = transportOptions({ ...base, port, tls });
      return { secure: o.secure, requireTLS: o.requireTLS, ignoreTLS: o.ignoreTLS };
    };
    assert.deepEqual(at(465, 'auto'), { secure: true, requireTLS: false, ignoreTLS: false });
    assert.deepEqual(at(587, 'auto'), { secure: false, requireTLS: true, ignoreTLS: false });
    assert.deepEqual(at(2525, 'tls'), { secure: true, requireTLS: false, ignoreTLS: false });
    assert.deepEqual(at(25, 'starttls'), { secure: false, requireTLS: true, ignoreTLS: false });
    assert.deepEqual(at(25, 'none'), { secure: false, requireTLS: false, ignoreTLS: true });
  });

  it('escapes values in the HTML version', () => {
    const m = invitationEmail({ to: 'x@example.test', token: 't', role: 'viewer', invitedBy: '<b>eve</b>', expiresAt: 0, locale: 'en' });
    assert.ok(!m.html.includes('<b>eve</b>'));
    assert.ok(m.html.includes('&lt;b&gt;eve&lt;/b&gt;'));
  });
});
