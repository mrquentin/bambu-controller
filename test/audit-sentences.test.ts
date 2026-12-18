import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AuditRecord } from '../shared/api.ts';
import { describeAudit, detailValue, prettyAction } from '../web/src/components/settings/audit.ts';

const record = (action: string, detail: Record<string, unknown> | null = null, extra: Partial<AuditRecord> = {}): AuditRecord => ({
  id: 1,
  at: Date.now(),
  username: 'admin',
  ip: '192.168.1.5',
  action,
  outcome: 'success',
  detail,
  ...extra,
});

/** Every action code the server records (`action: '…'` next to an audit call). */
function serverActions(): string[] {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith('.ts')) for (const m of fs.readFileSync(file, 'utf8').matchAll(/action: '([a-z0-9_]+\.[a-z0-9_]+)'/g)) found.add(m[1]);
    }
  };
  walk(path.join(import.meta.dirname, '..', 'server'));
  return [...found].sort();
}

describe('security log sentences', () => {
  it('describes every action the server records, without falling back to the code', () => {
    const actions = serverActions();
    assert.ok(actions.length > 50, `found ${actions.length} actions`);
    for (const action of actions) {
      for (const outcome of ['success', 'failure', 'blocked'] as const) {
        const { text } = describeAudit(record(action, {}, { outcome }));
        assert.ok(!text.includes(action) && !text.includes('audit.'), `${action} (${outcome}): ${text}`);
      }
    }
  });

  it('writes human sentences with names, roles and counts', () => {
    assert.equal(describeAudit(record('auth.login', null, { username: 'claude' })).text, 'claude signed in');
    assert.equal(
      describeAudit(record('user.create', { target: 'claude', role: 'admin', email: null })).text,
      'admin created user claude (Administrator)',
    );
    assert.equal(
      describeAudit(record('user.role_change', { target: 'claude', from: 'viewer', to: 'admin' })).text,
      'admin changed claude’s role from Viewer to Administrator',
    );
    const moved = describeAudit(
      record('file.move_to_library', { printer: 1, moved: Array.from({ length: 12 }, (_, i) => ({ from: `/a${i}.mp4`, to: `/x/a${i}.mp4` })), failed: [] }),
      { printerName: (id) => (id === 1 ? 'MrPrinter' : undefined) },
    );
    assert.equal(moved.text, 'admin moved 12 files from MrPrinter to the library');
    assert.deepEqual(moved.details, []);
    assert.equal(describeAudit(record('printer.command', { printer: 3, command: 'pause' })).text, 'admin paused the print on printer 3');
    const skipped = describeAudit(record('printer.command', { printer: 3, command: 'skipObjects', objects: [{ id: 3, name: 'Cube' }, { id: 5, name: null }] }));
    assert.equal(skipped.text, 'admin skipped 2 objects of the print on printer 3');
    assert.equal(detailValue(skipped.details[0]![1]), 'Cube (#3)\n#5');
  });

  it('uses the outcome variant, and "Someone" without a user name', () => {
    assert.equal(describeAudit(record('auth.login', { lockout: true }, { outcome: 'failure', username: null })).text, 'Someone failed to sign in');
    assert.equal(describeAudit(record('auth.login', { method: 'passkey' }, { outcome: 'blocked' })).text, 'admin was blocked from signing in');
  });

  it('keeps only unsaid, non-empty details, and the API token apart', () => {
    const d = describeAudit(record('user.create', { target: 'claude', role: 'viewer', email: null, token: 'ha (#2)' }));
    assert.deepEqual(d.details, []);
    assert.equal(d.token, 'ha (#2)');
    assert.deepEqual(describeAudit(record('auth.login', { method: 'recovery', recoveryCodesLeft: 4 })).details, [['recoveryCodesLeft', 4]]);
  });

  it('falls back to a readable code for unknown actions', () => {
    assert.equal(prettyAction('auth.proxy_login'), 'Proxy login (auth)');
    assert.equal(describeAudit(record('widget.frob_nicate', { x: 1 })).text, 'admin: Frob nicate (widget)');
    assert.deepEqual(describeAudit(record('widget.frob_nicate', { x: 1 })).details, [['x', 1]]);
  });

  it('shows lists one item per line', () => {
    assert.equal(detailValue([{ from: '/a.mp4', to: '/t/a.mp4' }, { from: '/b.mp4', error: 'busy' }]), '/a.mp4 → /t/a.mp4\nfrom: /b.mp4 · error: busy');
    assert.equal(detailValue(['a', 'b']), 'a\nb');
    assert.equal(detailValue({ a: 1 }), '{"a":1}');
  });
});
