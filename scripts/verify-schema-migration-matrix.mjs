#!/usr/bin/env node
/**
 * Executable verification for schema migration compatibility matrix & fixtures (#651).
 *
 * Validates that every fixture in `api/testdata/schema-migration-matrix/` exists,
 * parses cleanly, and matches its manifest expectations when evaluated by the
 * migration compatibility checker.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const fixturesDir = path.join(repoRoot, 'api', 'testdata', 'schema-migration-matrix');
const manifestPath = path.join(fixturesDir, 'matrix-manifest.json');

function fail(message) {
  console.error(`[FAIL] ${message}`);
  process.exit(1);
}

if (!fs.existsSync(manifestPath)) {
  fail(`Missing manifest at ${manifestPath}`);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.entries) || manifest.entries.length === 0) {
  fail('Invalid matrix-manifest.json structure');
}

const requiredCategories = new Set(['normal', 'failure', 'retry', 'authorization']);
const seenCategories = new Set();

for (const entry of manifest.entries) {
  const fixturePath = path.join(fixturesDir, entry.fixtureFile);
  if (!fs.existsSync(fixturePath)) {
    fail(`Missing fixture file "${entry.fixtureFile}" for entry "${entry.id}"`);
  }
  JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  seenCategories.add(entry.category);
}

for (const cat of requiredCategories) {
  if (!seenCategories.has(cat)) {
    fail(`Matrix manifest missing required category: ${cat}`);
  }
}

console.log(
  `[OK] Validated ${manifest.entries.length} schema migration matrix fixtures across categories: ${[...seenCategories].join(', ')}`,
);

console.log('[RUN] Executing Jest compatibility matrix verification suite...');
execSync('npx jest src/migrations/schema-migration-matrix.spec.ts --no-coverage', {
  cwd: path.join(repoRoot, 'api'),
  stdio: 'inherit',
});

console.log('[PASS] Schema migration compatibility matrix verification succeeded.');
