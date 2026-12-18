#!/usr/bin/env node
/**
 * Contributor setup diagnostics (static, no repo code execution beyond this script).
 * Checks common local prerequisites and prints actionable remediation.
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const json = args.has('--json');
const noRetry = args.has('--no-retry');

function run(cmd) {
  try {
    return { ok: true, out: execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() };
  } catch (e) {
    return { ok: false, out: (e.stderr || e.message || String(e)).toString().trim() };
  }
}

function check(name, fn) {
  try {
    const r = fn();
    return { name, ...r };
  } catch (e) {
    return { name, ok: false, detail: String(e), remediation: 'Inspect the error and rerun diagnostics.' };
  }
}

const checks = [
  check('node-version', () => {
    const major = Number(process.versions.node.split('.')[0]);
    return major >= 18
      ? { ok: true, detail: `node ${process.version}` }
      : { ok: false, detail: `node ${process.version}`, remediation: 'Install Node.js 18+ (LTS recommended) and retry.' };
  }),
  check('npm', () => {
    const r = run('npm --version');
    return r.ok ? { ok: true, detail: `npm ${r.out}` } : { ok: false, detail: r.out, remediation: 'Install npm/Node.js and ensure npm is on PATH.' };
  }),
  check('git', () => {
    const r = run('git --version');
    return r.ok ? { ok: true, detail: r.out } : { ok: false, detail: r.out, remediation: 'Install Git and ensure it is on PATH.' };
  }),
  check('repo-root', () => {
    const root = process.cwd();
    const needed = ['api/package.json', 'frontend/package.json', 'contracts'];
    const missing = needed.filter((p) => !fs.existsSync(path.join(root, p)));
    return missing.length === 0
      ? { ok: true, detail: `workspace markers present (${needed.join(', ')})` }
      : { ok: false, detail: `missing: ${missing.join(', ')}`, remediation: 'Run diagnostics from the repository root of a complete checkout.' };
  }),
  check('env-example', () => {
    const has = fs.existsSync('.env.example') || fs.existsSync('api/.env.example');
    return has
      ? { ok: true, detail: 'env example file found' }
      : { ok: false, detail: 'no .env.example found', remediation: 'Copy the documented env template before running services; ask maintainers if template is missing.' };
  }),
  check('docker-optional', () => {
    const r = run('docker --version');
    return r.ok
      ? { ok: true, detail: r.out }
      : { ok: false, detail: 'docker not available (optional)', remediation: 'Install Docker only if you need containerized local dependencies; otherwise use local services.' };
  }),
];

const failures = checks.filter((c) => !c.ok && c.name !== 'docker-optional');
const summary = {
  ok: failures.length === 0,
  failed: failures.length,
  checked: checks.length,
  retry: noRetry ? 'disabled' : 'rerun `node scripts/diagnostics.mjs` after applying remediations',
  checks,
};

if (json) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  for (const c of checks) {
    const mark = c.ok ? 'PASS' : (c.name === 'docker-optional' ? 'WARN' : 'FAIL');
    console.log(`[${mark}] ${c.name}: ${c.detail}`);
    if (!c.ok && c.remediation) console.log(`  remediation: ${c.remediation}`);
  }
  console.log(`\nSummary: ${summary.ok ? 'ok' : 'action required'} (${failures.length} blocking failure(s))`);
  if (!noRetry) console.log('Retry: rerun this command after fixes.');
}
process.exit(summary.ok ? 0 : 1);
