import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Builds `dist/` once per test run: the code tests run in a child process on the compiled
 * `dist/code-tests/child.js`: Node strips TypeScript types by default only from 22.18, and
 * engines.node is >=22, so the oldest supported Node cannot run the TypeScript source.
 */
export default function setup(): void {
  const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { cwd: ROOT, stdio: 'inherit' });
}
