#!/usr/bin/env node
/**
 * Regression Suite: Executes TypeScript V2 patch diff unit tests (`v2-patch-diff.test.ts`)
 * through the repository's esbuild TypeScript loader without requiring `tsx`.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTsModule } from './ts-loader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

await loadTsModule(ROOT, 'scripts/patches_and_tests/v2-patch-diff.test.ts');
