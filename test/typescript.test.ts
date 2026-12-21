import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadTypescript,
  resolveTypescript,
  withCompiler,
  type TypeScript,
} from '../src/checks/typescript.js';
import { typescriptInstalled } from '../src/config.js';
import { ConfigError } from '../src/types.js';

/** The `typescript` skill-be itself is installed with. */
const OWN = createRequire(import.meta.url).resolve('typescript');
const ownVersion = (createRequire(import.meta.url)('typescript') as { version: string }).version;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'skill-be-typescript-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * A project whose node_modules has its own `typescript`, a stand-in that reports its version.
 * Like TypeScript 7.1, it exports `sync`, `ast` and `fs`, each a module that names itself.
 */
async function projectWithTypescript(version: string): Promise<string> {
  const pkg = path.join(dir, 'node_modules', 'typescript');
  await mkdir(path.join(pkg, 'lib'), { recursive: true });
  const exports = { '.': './lib/version.cjs', './package.json': './package.json' };
  for (const name of ['sync', 'ast', 'fs']) {
    Object.assign(exports, { [`./${name}`]: `./lib/${name}.mjs` });
    await writeFile(path.join(pkg, 'lib', `${name}.mjs`), `export const module = '${name}';\n`);
  }
  await writeFile(
    path.join(pkg, 'package.json'),
    JSON.stringify({ name: 'typescript', version, main: './lib/version.cjs', exports }),
  );
  await writeFile(
    path.join(pkg, 'lib', 'version.cjs'),
    `module.exports = { version: ${JSON.stringify(version)} };\n`,
  );
  return path.join(pkg, 'lib', 'version.cjs');
}

describe('resolveTypescript', () => {
  it("prefers the project's own typescript", async () => {
    const file = await projectWithTypescript('7.1.0-project');

    expect(resolveTypescript(dir)).toBe(file);
  });

  it("falls back to skill-be's own typescript for a project without one", () => {
    expect(resolveTypescript(dir)).toBe(OWN);
  });
});

describe('loadTypescript', () => {
  it("loads the project's own typescript, the one the default typecheck was turned on for", async () => {
    await projectWithTypescript('7.1.0-project');

    const ts = await loadTypescript('typecheck', dir, {});

    expect(ts.version).toBe('7.1.0-project');
    expect(ts.sync).toEqual(expect.objectContaining({ module: 'sync' }));
    expect(ts.ast).toEqual(expect.objectContaining({ module: 'ast' }));
    expect(ts.fs).toEqual(expect.objectContaining({ module: 'fs' }));
    expect(typescriptInstalled(dir)).toBe(true);
  });

  it("loads skill-be's own typescript for a project without one", async () => {
    const ts = await loadTypescript('typecheck', dir, {});

    expect(ts.version).toBe(ownVersion);
  });

  it.each(['5.9.3', '6.0.3', '7.0.0'])(
    'stops with a ConfigError that names the version and the ways out for typescript %s',
    async (version) => {
      await projectWithTypescript(version);

      const error = await loadTypescript('typecheck', dir, {}).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as Error).message;
      expect(message).toContain('the typecheck preset needs TypeScript 7.1 or later');
      expect(message).toContain(`is ${version}.`);
      expect(message).toContain('npm install --save-dev typescript@latest');
      expect(message).toContain('"checks.typecheck.command"');
      expect(message).toContain('skill-be 2');
      // The default typecheck is still on: an older typescript does not turn it off quietly.
      expect(typescriptInstalled(dir)).toBe(true);
    },
  );

  it('names the way out of each check, and none for code tests', async () => {
    await projectWithTypescript('6.0.3');
    const messageOf = (check: string): Promise<string> =>
      loadTypescript(check, dir, {}).then(
        () => '',
        (error: unknown) => (error as Error).message,
      );

    expect(await messageOf('coverage')).toContain('"checks.coverage.command"');
    expect(await messageOf('code tests')).not.toContain('command');
  });
});

describe('withCompiler', () => {
  /** A stand-in for the package whose compiler process records when it ends. */
  function fakeTypescript(closed: string[]): TypeScript {
    class API {
      close(): void {
        closed.push('closed');
      }
    }
    return { version: '7.1.0', sync: { API }, ast: {}, fs: {} } as unknown as TypeScript;
  }

  it('ends the compiler process after the work returns', async () => {
    const closed: string[] = [];

    const result = await withCompiler(
      'typecheck',
      dir,
      { loadTypescript: async () => fakeTypescript(closed) },
      () => 'done',
    );

    expect(result).toBe('done');
    expect(closed).toEqual(['closed']);
  });

  it('ends the compiler process when the work throws', async () => {
    const closed: string[] = [];

    const error = await withCompiler(
      'typecheck',
      dir,
      { loadTypescript: async () => fakeTypescript(closed) },
      () => {
        throw new ConfigError('the library does not load');
      },
    ).catch((caught: unknown) => caught);

    expect((error as Error).message).toBe('the library does not load');
    expect(closed).toEqual(['closed']);
  });
});
