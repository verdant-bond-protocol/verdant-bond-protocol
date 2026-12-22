#!/usr/bin/env node
/**
 * Executable verification for live bond position storage migration dry-run (#776).
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const fixturePath = path.join(repoRoot, 'contracts', 'tests', 'fixtures', 'bond_positions.json');

if (!fs.existsSync(fixturePath)) {
  console.error(`[FAIL] Missing live bond positions fixture: ${fixturePath}`);
  process.exit(1);
}

const positions = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
console.log(`[OK] Loaded ${positions.length} live bond position scenarios from bond_positions.json`);

console.log('[RUN] Executing Jest live bond position migration dry-run suite...');
execSync('npx jest src/migrations/bond-position-migration-dry-run.spec.ts --no-coverage', {
  cwd: path.join(repoRoot, 'api'),
  stdio: 'inherit',
});

console.log('[PASS] Live bond position storage migration dry-run verification succeeded.');
