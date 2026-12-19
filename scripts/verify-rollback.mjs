#!/usr/bin/env node
/**
 * Executable verification for deployment rollback checks.
 * Covers normal, failure, retry, and authorization paths using temp fixtures.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = process.cwd();
const script = join(repo, 'scripts', 'verify-rollback.sh');

function run(args, opts = {}) {
  try {
    const out = execFileSync('bash', [script, ...args], {
      cwd: opts.cwd ?? repo,
      env: { ...process.env, ...opts.env },
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, out, err: '' };
  } catch (e) {
    return { ok: false, out: e.stdout ?? '', err: e.stderr ?? '', status: e.status };
  }
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'verdant-rollback-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'contracts/target/wasm32-unknown-unknown/release'), { recursive: true });
  writeFileSync(join(dir, 'scripts/deploy-testnet.sh'), '#!/bin/bash\necho testnet\n');
  writeFileSync(join(dir, 'scripts/deploy-mainnet.sh'), '#!/bin/bash\necho mainnet\n');
  writeFileSync(join(dir, 'contracts/target/wasm32-unknown-unknown/release/bond_issuer.wasm'), 'wasm-v1');
  writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
  writeFileSync(join(dir, 'README.md'), '# fixture\n');
  return dir;
}

function main() {
  console.log('=== Rollback verification checks ===');

  // Normal path: snapshot then verify succeeds.
  {
    const dir = makeFixture();
    const env = { SNAPSHOT_DIR: join(dir, '.snap') };
    const snap = run(['snapshot'], { cwd: dir, env });
    assert.equal(snap.ok, true, snap.err || snap.out);
    const verify = run(['verify'], { cwd: dir, env });
    assert.equal(verify.ok, true, verify.err || verify.out);
    assert.match(verify.out, /Checksum verified/);
    rmSync(dir, { recursive: true, force: true });
    console.log('[ok] normal path');
  }

  // Failure path: mutated artifact causes checksum mismatch.
  {
    const dir = makeFixture();
    const env = { SNAPSHOT_DIR: join(dir, '.snap') };
    assert.equal(run(['snapshot'], { cwd: dir, env }).ok, true);
    writeFileSync(join(dir, 'scripts/deploy-testnet.sh'), '#!/bin/bash\necho tampered\n');
    const verify = run(['verify'], { cwd: dir, env });
    assert.equal(verify.ok, false);
    assert.match(verify.out + verify.err, /Checksum mismatch/);
    rmSync(dir, { recursive: true, force: true });
    console.log('[ok] failure path');
  }

  // Retry path: missing artifact triggers retry attempts then fails deterministically.
  {
    const dir = makeFixture();
    const env = { SNAPSHOT_DIR: join(dir, '.snap'), MAX_RETRIES: '1', RETRY_DELAY_SECS: '0' };
    assert.equal(run(['snapshot'], { cwd: dir, env }).ok, true);
    rmSync(join(dir, 'scripts/deploy-testnet.sh'));
    const verify = run(['verify'], { cwd: dir, env });
    assert.equal(verify.ok, false);
    assert.match(verify.out + verify.err, /retrying/i);
    assert.match(verify.out + verify.err, /failed after/);
    rmSync(dir, { recursive: true, force: true });
    console.log('[ok] retry path');
  }

  // Authorization path: metadata requires matching authorized operator.
  {
    const dir = makeFixture();
    const metadata = join(dir, 'deploy.json');
    writeFileSync(metadata, JSON.stringify({
      version: '2.0.0',
      rollbackTo: '1.0.0',
      authorizedBy: 'GADMIN'
    }));
    const env = { SNAPSHOT_DIR: join(dir, '.snap'), DEPLOY_METADATA_FILE: metadata };
    assert.equal(run(['snapshot'], { cwd: dir, env }).ok, true);

    const missingAuth = run(['verify'], { cwd: dir, env: { ...env, ROLLBACK_AUTHORIZED_BY: '' } });
    assert.equal(missingAuth.ok, false);
    assert.match(missingAuth.out + missingAuth.err, /ROLLBACK_AUTHORIZED_BY is required/);

    const wrongAuth = run(['verify'], { cwd: dir, env: { ...env, ROLLBACK_AUTHORIZED_BY: 'GROGUE' } });
    assert.equal(wrongAuth.ok, false);
    assert.match(wrongAuth.out + wrongAuth.err, /does not match/);

    const ok = run(['verify'], { cwd: dir, env: { ...env, ROLLBACK_AUTHORIZED_BY: 'GADMIN' } });
    assert.equal(ok.ok, true, ok.err || ok.out);
    assert.match(ok.out, /metadata authorization\/rollback fields verified/);
    rmSync(dir, { recursive: true, force: true });
    console.log('[ok] authorization path');
  }

  console.log('Rollback verification checks passed.');
}

main();
