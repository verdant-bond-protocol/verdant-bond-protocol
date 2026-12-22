#!/usr/bin/env node
/**
 * Executable verification for signed governance decision receipts (#780).
 */

import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

console.log('[RUN] Executing Jest signed governance decision receipts suite...');
execSync(
  'npx jest src/compliance/services/governance-decision-receipt.service.spec.ts --no-coverage',
  {
    cwd: path.join(repoRoot, 'api'),
    stdio: 'inherit',
  },
);

console.log('[PASS] Signed governance decision receipts verification succeeded.');
