#!/usr/bin/env node
/**
 * Unified contributor diagnostics (#686).
 *
 * Aggregates environment, tooling, and workspace checks across the monorepo
 * (api, frontend, contracts, scripts) into a single command:
 *
 *   node scripts/contributor-diagnostics.mjs
 *   node scripts/contributor-diagnostics.mjs --json
 *   node scripts/contributor-diagnostics.mjs --no-retry
 *   node scripts/contributor-diagnostics.mjs --section api
 *
 * Each section can be run in isolation with --section <name>.
 * Exit code 0 = all blocking checks pass; 1 = remediation required.
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const jsonOutput = args.has('--json');
const noRetry = args.has('--no-retry');

function getSection() {
  const idx = process.argv.indexOf('--section');
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

const sectionFilter = getSection();

function run(cmd) {
  try {
    return { ok: true, out: execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() };
  } catch (e) {
    return { ok: false, out: (e.stderr || e.message || String(e)).toString().trim() };
  }
}

function check(section, name, fn) {
  try {
    const r = fn();
    return { section, name, ...r };
  } catch (e) {
    return { section, name, ok: false, detail: String(e), remediation: 'Inspect the error and rerun diagnostics.' };
  }
}

const checks = [];

// ── Global tooling ──────────────────────────────────────────────────────
checks.push(
  check('global', 'node-version', () => {
    const major = Number(process.versions.node.split('.')[0]);
    return major >= 18
      ? { ok: true, detail: `node ${process.version}` }
      : { ok: false, detail: `node ${process.version}`, remediation: 'Install Node.js 18+ (CI uses v20).' };
  }),
  check('global', 'npm', () => {
    const r = run('npm --version');
    return r.ok ? { ok: true, detail: `npm ${r.out}` } : { ok: false, detail: r.out, remediation: 'Install npm and ensure it is on PATH.' };
  }),
  check('global', 'git', () => {
    const r = run('git --version');
    return r.ok ? { ok: true, detail: r.out } : { ok: false, detail: r.out, remediation: 'Install Git and ensure it is on PATH.' };
  }),
  check('global', 'repo-root', () => {
    const needed = ['api/package.json', 'frontend/package.json', 'contracts', 'scripts'];
    const missing = needed.filter((p) => !fs.existsSync(p));
    return missing.length === 0
      ? { ok: true, detail: 'all workspace markers present' }
      : { ok: false, detail: `missing: ${missing.join(', ')}`, remediation: 'Run from the repository root of a complete checkout.' };
  }),
);

// ── API workspace ───────────────────────────────────────────────────────
checks.push(
  check('api', 'api-deps', () => {
    const has = fs.existsSync('api/node_modules');
    return has
      ? { ok: true, detail: 'api/node_modules present' }
      : { ok: false, detail: 'api/node_modules missing', remediation: 'Run `npm ci` in the api directory.' };
  }),
  check('api', 'api-tsconfig', () => {
    const has = fs.existsSync('api/tsconfig.json');
    return has
      ? { ok: true, detail: 'tsconfig.json found' }
      : { ok: false, detail: 'tsconfig.json missing', remediation: 'Ensure the api workspace is intact.' };
  }),
  check('api', 'api-env-template', () => {
    const has = fs.existsSync('api/.env.example') || fs.existsSync('.env.example');
    return has
      ? { ok: true, detail: 'env template found' }
      : { ok: false, detail: 'no .env.example found', remediation: 'Copy the env template before running the API.' };
  }),
  check('api', 'api-feature-flags-module', () => {
    const has = fs.existsSync('api/src/config/feature-flags.service.ts');
    return has
      ? { ok: true, detail: 'feature-flags module present' }
      : { ok: false, detail: 'feature-flags module missing', remediation: 'Restore api/src/config/feature-flags.service.ts.' };
  }),
  check('api', 'api-risk-module', () => {
    const has = fs.existsSync('api/src/common/risk/risk.service.ts');
    return has
      ? { ok: true, detail: 'risk module present' }
      : { ok: false, detail: 'risk module missing', remediation: 'Restore api/src/common/risk/.' };
  }),
);

// ── Frontend workspace ──────────────────────────────────────────────────
checks.push(
  check('frontend', 'frontend-deps', () => {
    const has = fs.existsSync('frontend/node_modules');
    return has
      ? { ok: true, detail: 'frontend/node_modules present' }
      : { ok: false, detail: 'frontend/node_modules missing', remediation: 'Run `npm ci` in the frontend directory.' };
  }),
  check('frontend', 'frontend-angular-json', () => {
    const has = fs.existsSync('frontend/angular.json');
    return has
      ? { ok: true, detail: 'angular.json found' }
      : { ok: false, detail: 'angular.json missing', remediation: 'Ensure the frontend workspace is intact.' };
  }),
  check('frontend', 'frontend-a11y-services', () => {
    const kb = fs.existsSync('frontend/src/app/shared/services/keyboard-navigation.service.ts');
    const async = fs.existsSync('frontend/src/app/shared/services/async-status-announcer.service.ts');
    return kb && async
      ? { ok: true, detail: 'keyboard + async status services present' }
      : { ok: false, detail: `missing: ${[!kb && 'keyboard-navigation', !async && 'async-status'].filter(Boolean).join(', ')}`, remediation: 'Restore the accessibility service files.' };
  }),
);

// ── Contracts workspace ─────────────────────────────────────────────────
checks.push(
  check('contracts', 'contracts-cargo', () => {
    const has = fs.existsSync('contracts/Cargo.toml');
    return has
      ? { ok: true, detail: 'Cargo.toml found' }
      : { ok: false, detail: 'Cargo.toml missing', remediation: 'Ensure the contracts workspace is intact.' };
  }),
  check('contracts', 'rust-toolchain', () => {
    const r = run('rustc --version');
    return r.ok
      ? { ok: true, detail: r.out }
      : { ok: false, detail: r.out, remediation: 'Install Rust via rustup (see rust-toolchain.toml).', optional: true };
  }),
);

// ── Scripts workspace ───────────────────────────────────────────────────
checks.push(
  check('scripts', 'diagnostics-scripts', () => {
    const rootDiag = fs.existsSync('scripts/diagnostics.mjs');
    const apiDiag = fs.existsSync('api/scripts/diagnostics.ts');
    return rootDiag && apiDiag
      ? { ok: true, detail: 'root + api diagnostics scripts present' }
      : { ok: false, detail: `missing: ${[!rootDiag && 'scripts/diagnostics.mjs', !apiDiag && 'api/scripts/diagnostics.ts'].filter(Boolean).join(', ')}`, remediation: 'Restore the diagnostics scripts.' };
  }),
  check('scripts', 'verification-scripts', () => {
    const essential = [
      'scripts/verify-contract-map.mjs',
      'scripts/verify-status-model.mjs',
      'scripts/verify-resource-budgets.mjs',
    ];
    const missing = essential.filter((p) => !fs.existsSync(p));
    return missing.length === 0
      ? { ok: true, detail: 'all verification scripts present' }
      : { ok: false, detail: `missing: ${missing.join(', ')}`, remediation: 'Restore the missing verification scripts.' };
  }),
);

// ── Docker (optional) ───────────────────────────────────────────────────
checks.push(
  check('global', 'docker-optional', () => {
    const r = run('docker --version');
    return r.ok
      ? { ok: true, detail: r.out }
      : { ok: false, detail: 'docker not available (optional)', remediation: 'Install Docker only if you need containerized dependencies.' };
  }),
);

// ── Filter and report ───────────────────────────────────────────────────
const filtered = sectionFilter
  ? checks.filter((c) => c.section === sectionFilter)
  : checks;

const blockingFailures = filtered.filter((c) => !c.ok && c.name !== 'docker-optional' && !c.optional);
const warnings = filtered.filter((c) => !c.ok && (c.name === 'docker-optional' || c.optional));

const summary = {
  ok: blockingFailures.length === 0,
  failed: blockingFailures.length,
  warnings: warnings.length,
  checked: filtered.length,
  sections: [...new Set(filtered.map((c) => c.section))],
  retry: noRetry ? 'disabled' : 'rerun `node scripts/contributor-diagnostics.mjs` after applying remediations',
  checks: filtered,
};

if (jsonOutput) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log('Verdant Bond Protocol — contributor diagnostics\n');
  let lastSection = '';
  for (const c of filtered) {
    if (c.section !== lastSection) {
      if (lastSection) console.log('');
      console.log(`[${c.section}]`);
      lastSection = c.section;
    }
    const mark = c.ok ? 'PASS' : (c.name.includes('optional') || c.optional ? 'WARN' : 'FAIL');
    console.log(`  [${mark}] ${c.name}: ${c.detail}`);
    if (!c.ok && c.remediation) console.log(`         remediation: ${c.remediation}`);
  }
  console.log('');
  if (warnings.length > 0) {
    console.log(`${warnings.length} warning(s) (non-blocking).`);
  }
  console.log(`Summary: ${summary.ok ? 'ok' : 'action required'} (${blockingFailures.length} blocking failure(s))`);
  if (!noRetry) console.log('Retry: rerun this command after fixes.');
}

process.exit(summary.ok ? 0 : 1);
