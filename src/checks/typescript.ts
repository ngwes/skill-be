import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as Ast from 'typescript/ast';
import type * as Fs from 'typescript/fs';
import type * as Sync from 'typescript/sync';
import { Option, Try, TryAsync, repeatWhile, usingAsync } from '@ngwes/mini-fp';
import { ConfigError } from '../types.js';

/**
 * What the TypeScript presets (typecheck, coverage) and the code tests share: loading the
 * `typescript` package, starting and ending its compiler process, compiler options, and reading
 * the exports of a library given as a package name or a source entry.
 */

/** The modules of the `typescript` package skill-be uses; TypeScript 7.1 exports them. */
export type TypeScript = {
  /** The version of the package, as its `package.json` gives it. */
  version: string;
  /** The compiler API: a compiler process, its programs, checkers and transpiler. */
  sync: typeof Sync;
  /** Syntax kinds, node guards and modifier flags, read without the compiler process. */
  ast: typeof Ast;
  /** Virtual files laid over the disk for a program. */
  fs: typeof Fs;
};

export type TypescriptDeps = {
  /** Loads the `typescript` package; a fake in tests. */
  loadTypescript?: () => Promise<TypeScript>;
};

/** A compiler process and the package it comes from; `dispose` ends the process. */
export type Compiler = { ts: TypeScript; api: Sync.API; dispose(): void };

export type Program = Sync.Program;
export type Diagnostic = Sync.Diagnostic;

/** The issue that tracks projects on an older TypeScript, named in the version error. */
const OLDER_TYPESCRIPT_ISSUE = 'https://github.com/ngwes/skill-be/issues/75';

/**
 * The file `typescript` resolves to for a project: from the project `root` first, else from
 * skill-be's own install (with npx, a global install or pnpm, the two differ). `undefined` when
 * neither has it. The default typecheck is turned on, and the presets load the compiler, by
 * this one lookup, so they always agree.
 */
export function resolveTypescript(root: string): string | undefined {
  // `createRequire` needs a file; the name does not have to exist. A base it is not installed
  // under is none, and the next place is tried.
  const from = (base: string): Option<string> =>
    Try.run(() => Option.some(createRequire(base).resolve('typescript'))).onFail(
      Option.none<string>(),
    );
  return from(path.join(root, 'noop.js'))
    .bindNone(() => from(import.meta.url))
    .match<string | undefined>(
      (file) => file,
      () => undefined,
    );
}

/**
 * Loads `typescript` from where {@link resolveTypescript} finds it for `root`. `check` names the
 * preset that needs the package, for the error when it is missing or too old.
 *
 * @throws ConfigError when the package cannot be loaded, or is older than 7.1.
 */
export async function loadTypescript(
  check: string,
  root: string,
  deps: TypescriptDeps,
): Promise<TypeScript> {
  const load = deps.loadTypescript ?? (() => importTypescript(check, root));
  return TryAsync.runAsync(load).onFail((error) => {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(
      `the ${check} preset needs the "typescript" package, 7.1 or later, which could not be ` +
        `loaded (${(error as Error).message}); install it: npm install --save-dev typescript`,
    );
  });
}

async function importTypescript(check: string, root: string): Promise<TypeScript> {
  const file = resolveTypescript(root);
  if (file === undefined) {
    throw new Error(`"typescript" resolves neither from ${root} nor from skill-be's own install`);
  }
  const dir = path.dirname(nearestPackageJson(path.dirname(file)));
  const version = packageVersion(dir);
  if (!supported(version)) throw unsupported(check, version, dir);
  // The package resolves its own exports from its main file.
  const require = createRequire(file);
  const load = (specifier: string): Promise<unknown> =>
    import(pathToFileURL(require.resolve(specifier)).href);
  const [sync, ast, fs] = await Promise.all([
    load('typescript/sync'),
    load('typescript/ast'),
    load('typescript/fs'),
  ]);
  return {
    version,
    sync: sync as typeof Sync,
    ast: ast as typeof Ast,
    fs: fs as typeof Fs,
  };
}

/** The version in the `package.json` of `dir`; `unknown` when it has none. */
function packageVersion(dir: string): string {
  const file = path.join(dir, 'package.json');
  const read = (): unknown =>
    (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version;
  return Try.run(read).match(
    (version) => (typeof version === 'string' && version !== '' ? version : 'unknown'),
    () => 'unknown',
  );
}

/** Whether skill-be can drive a `typescript` of this version: 7.1 or later. */
function supported(version: string): boolean {
  const [major = Number.NaN, minor = Number.NaN] = version
    .split('.')
    .map((part) => Number.parseInt(part, 10));
  return major > 7 || (major === 7 && minor >= 1);
}

/** What a project can use instead of the preset, for the version error. */
const WAY_OUT: Record<string, string> = {
  typecheck: ', check the examples with "checks.typecheck.command" instead',
  coverage: ', list the API with "checks.coverage.command" instead',
};

/** The error for a `typescript` older than 7.1, with what to do about it. */
function unsupported(check: string, version: string, dir: string): ConfigError {
  return new ConfigError(
    `the ${check} preset needs TypeScript 7.1 or later, and the "typescript" package found ` +
      `(${dir}) is ${version}. Update it (npm install --save-dev typescript@latest)` +
      `${WAY_OUT[check] ?? ''}, or stay on skill-be 2, the last version that works with ` +
      `TypeScript 5 and 6 (see ${OLDER_TYPESCRIPT_ISSUE})`,
  );
}

/**
 * Loads `typescript` for `check`, starts a compiler process for `root`, runs `use` with it and
 * ends the process, whether `use` returns or throws.
 *
 * @throws ConfigError when `typescript` cannot be loaded, is older than 7.1, or its compiler
 * does not start.
 */
export async function withCompiler<T>(
  check: string,
  root: string,
  deps: TypescriptDeps,
  use: (compiler: Compiler) => T | Promise<T>,
): Promise<T> {
  const compiler = startCompiler(check, root, await loadTypescript(check, root, deps));
  return usingAsync(compiler, async (open) => use(open));
}

/**
 * A compiler process for `root`; the caller ends it with `dispose`.
 *
 * @throws ConfigError when the process does not start.
 */
export function startCompiler(check: string, root: string, ts: TypeScript): Compiler {
  const api = Try.run(() => new ts.sync.API({ cwd: toTsPath(path.resolve(root)) })).onFail(
    (error) => {
      throw new ConfigError(
        `the ${check} preset could not start the TypeScript compiler (${(error as Error).message})`,
      );
    },
  );
  return { ts, api, dispose: () => api.close() };
}

export type Library = {
  /** The module specifier the examples import the library by. */
  specifier: string;
  /** The library's source entry when it is given as a path; `specifier` resolves to it. */
  entry?: string;
};

/**
 * Without the DOM lib, a global such as `Option` or `fetch` cannot shadow the library. Without
 * `types`, no `@types` package adds globals either. `noImplicitAny` is off so that untyped
 * parameters pass. A file is a module only when it imports or exports, so a prelude without
 * imports declares global names, while every block (whose header always imports or exports) is
 * a module of its own.
 */
export function compilerOptions(ts: TypeScript): Sync.CompilerOptions {
  return {
    target: ts.sync.ScriptTarget.ESNext,
    module: ts.sync.ModuleKind.ESNext,
    moduleResolution: ts.sync.ModuleResolutionKind.Bundler,
    moduleDetection: ts.sync.ModuleDetectionKind.Legacy,
    lib: ['lib.esnext.d.ts'],
    types: [],
    strict: true,
    noImplicitAny: false,
    skipLibCheck: true,
    noEmit: true,
  };
}

/**
 * A source entry file, resolved against `root`; `what` names it in the error when it is missing.
 * The library is imported by the name of the nearest `package.json`, so examples that import the
 * published package compile against the source entry.
 */
export function resolveEntry(file: string, root: string, what: string): Library {
  const entry = path.resolve(root, file);
  if (!existsSync(entry)) throw new ConfigError(`${what} does not exist: ${entry}`);
  const specifier = packageName(path.dirname(entry)).orElse(() => toTsPath(entry));
  return { specifier, entry: toTsPath(entry) };
}

/** The nearest `package.json` up from `dir`, or where it would be at the top. */
function nearestPackageJson(dir: string): string {
  const nearest = repeatWhile(
    () => dir,
    (current) =>
      !existsSync(path.join(current, 'package.json')) && path.dirname(current) !== current,
    (current) => path.dirname(current),
  );
  return path.join(nearest, 'package.json');
}

/** The name in the nearest `package.json` up from `dir`; none when it has none or no such file. */
function packageName(dir: string): Option<string> {
  return Option.from(nearestPackageJson(dir), (file) => !existsSync(file)).bind((file) =>
    Try.run(() => (JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown }).name).match(
      (name) => (typeof name === 'string' && name !== '' ? Option.some(name) : Option.none()),
      Option.none<string>(),
    ),
  );
}

/** TypeScript names files with forward slashes. */
export function toTsPath(file: string): string {
  return file.replace(/\\/g, '/');
}

/**
 * A program of `rootNames`, in which the virtual `files` (name → text) lie over the disk and
 * the library's specifier resolves to its source entry when it is given as a path.
 */
export function createProgram(
  compiler: Compiler,
  files: ReadonlyMap<string, string>,
  rootNames: string[],
  library: Option<Library>,
): Program {
  const { ts, api } = compiler;
  const options = compilerOptions(ts);
  const moduleResolver = library
    .bind(({ specifier, entry }) =>
      Option.from(entry).map((resolvedFileName) => ({ specifier, resolvedFileName })),
    )
    .map(({ specifier, resolvedFileName }) =>
      api.createModuleResolver(options, {
        moduleResolutions: {
          fallback: 'resolve',
          entries: [{ moduleName: specifier, result: { resolvedFileName } }],
        },
      }),
    );
  const snapshot = api.createSnapshot({
    fileSystem: ts.fs.createFileSystemLayer([...files]),
    createPrograms: [
      {
        rootFiles: rootNames,
        compilerOptions: options,
        options: moduleResolver.match(
          (resolver) => ({ moduleResolver: resolver }),
          () => ({}),
        ),
      },
    ],
  });
  return snapshot.operation.createdPrograms[0];
}

/**
 * The symbols the library exports, read through a probe file that re-exports it; `what` names
 * the library in the error when it cannot be loaded. The checker is returned for resolving
 * aliases and reading the members of classes.
 */
export function libraryExports(
  compiler: Compiler,
  library: Library,
  virtualDir: string,
  what: string,
): { checker: Sync.Checker; symbols: readonly Sync.Symbol[] } {
  const probe = `${virtualDir}/library-probe.ts`;
  const files = new Map([[probe, `export * from ${JSON.stringify(library.specifier)};`]]);
  const program = createProgram(compiler, files, [probe], Option.some(library));
  Option.from(program.getSemanticDiagnostics(probe)[0]).onSome((error) => {
    throw new ConfigError(
      `cannot load ${what} "${library.entry ?? library.specifier}": ${format(compiler.ts, error)}`,
    );
  });
  const checker = program.getProject().checker;
  const symbols = Option.from(program.getSourceFile(probe))
    .bind((file) => Option.from(checker.getSymbolAtLocation(file)))
    .match(
      (module) => checker.getExportsOfModule(module),
      () => [],
    );
  return { checker, symbols };
}

function message(ts: TypeScript, diagnostic: Diagnostic): string {
  return ts.sync.flattenDiagnosticMessage(diagnostic, '\n').replace(/\n\s*/g, ' ');
}

export function format(ts: TypeScript, diagnostic: Diagnostic): string {
  return `error TS${diagnostic.code}: ${message(ts, diagnostic)}`;
}
