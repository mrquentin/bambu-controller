#!/usr/bin/env node
// Dev-tooling audit gate: fail on any high/critical advisory, except those
// explicitly accepted below. `npm audit` has no ignore flag, so we filter its
// JSON report ourselves.
//
// Each accepted entry only matches when *every* affected install path starts
// with one of its `paths`, so the same package showing up elsewhere still fails.
import { execFileSync } from 'node:child_process';

const ACCEPTED = [
  {
    // npm bundles tar ^7 (even npm@latest); fixes start at tar 8. A bundled
    // dependency cannot be overridden. Only reachable through semantic-release's
    // npm plugin, which we never use to publish (release runs in CI, not on
    // untrusted tarballs). Revisit when npm ships a release bundling tar >= 8.
    name: 'tar',
    paths: ['node_modules/npm/'],
  },
  {
    // GHSA-fc4x-77cm-c82f: no patched promzard exists yet (<= 4.0.0 affected).
    // Bundled by npm like tar above, and only used for `npm init` prompts, which
    // the release never runs. Revisit when npm bundles a fixed promzard.
    name: 'promzard',
    paths: ['node_modules/npm/'],
  },
];

const BLOCKING = new Set(['high', 'critical']);

let raw;
try {
  raw = execFileSync('npm', ['audit', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
} catch (err) {
  raw = err.stdout; // npm audit exits non-zero when it finds anything
}
const { vulnerabilities = {} } = JSON.parse(raw);

const isAccepted = (name, nodes) =>
  ACCEPTED.some((a) => a.name === name && nodes.every((n) => a.paths.some((p) => n.startsWith(p))));

// Only look at packages with their own advisories; transitive entries (whose
// `via` lists package names only) inherit severity from those leaves.
const failures = [];
for (const [name, v] of Object.entries(vulnerabilities)) {
  const advisories = v.via.filter((x) => typeof x === 'object' && BLOCKING.has(x.severity));
  if (advisories.length === 0) continue;
  const accepted = isAccepted(name, v.nodes);
  for (const a of advisories) {
    console.log(`${accepted ? 'accepted' : 'BLOCKING'}  ${a.severity.padEnd(8)} ${name}  ${a.url}  (${v.nodes.join(', ')})`);
  }
  if (!accepted) failures.push(name);
}

if (failures.length > 0) {
  console.error(`\nUnaccepted high/critical advisories in: ${[...new Set(failures)].join(', ')}`);
  process.exit(1);
}
console.log('\nNo unaccepted high/critical advisories.');
