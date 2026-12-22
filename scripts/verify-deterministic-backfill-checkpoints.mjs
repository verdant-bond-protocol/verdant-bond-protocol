#!/usr/bin/env node
/**
 * Executable verification for deterministic indexer backfill checkpoints (#781).
 */

import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

console.log('[RUN] Executing Jest deterministic backfill checkpoints suite...');
execSync('npx jest src/backfill/deterministic-checkpoint.service.spec.ts --no-coverage', {
  cwd: path.join(repoRoot, 'api'),
  stdio: 'inherit',
});

console.log('[PASS] Deterministic indexer backfill checkpoints verification succeeded.');
