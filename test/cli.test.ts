import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { skillFingerprint } from '../src/fingerprint.js';
import { runProcess } from '../src/process.js';
import type { RunSummary } from '../src/report.js';
import type { ResultFile } from '../src/result-file.js';
import { loadSuites } from '../src/suite.js';

const BIN = fileURLToPath(new URL('./fixtures/bin/', import.meta.url));
const TYPECHECK = fileURLToPath(new URL('./fixtures/typecheck/', import.meta.url));
const CODE_TESTS = fileURLToPath(new URL('./fixtures/code-tests/', import.meta.url));
const BUILT_CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const READY_LINE = '**READY** — No universal 0% criteria. No critical regressions.';

/** A command line for a fixture script, run with this node; YAML-quoted. */
const command = (script: string, ...args: string[]): string =>
  JSON.stringify([process.execPath, script, ...args].map((word) => `"${word}"`).join(' '));

// Every test runs real child processes through the command adapter.
const SLOW = { timeout: 60_000 };

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'skill-be-cli-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

type ProjectOptions = {
  /** What the fake grader answers to every criterion. */
  grader?: 'yes' | 'no';
  reps?: number;
  /** The `checks` mapping, as YAML lines indented by two spaces. */
  checks?: string[];
  /** The model's `run` setting, as YAML. */
  modelRun?: string;
};

function configText(opts: ProjectOptions = {}): string {
  return [
    'skills: ./skills',
    'evals: ./evals',
    'model:',
    '  adapter: command',
    '  id: fake-model',
    `  run: ${opts.modelRun ?? command(path.join(BIN, 'fake-cli.mjs'))}`,
    'grader:',
    '  adapter: command',
    '  id: fake-grader',
    `  run: ${command(path.join(BIN, 'fake-cli.mjs'), opts.grader ?? 'yes')}`,
    `reps: ${opts.reps ?? 1}`,
    'gradings: 1',
    'checks:',
    ...(opts.checks ?? ['  typecheck: false']),
    '',
  ].join('\n');
}

const EVAL = {
  scenarios: [
    {
      id: 'double-a-number',
      critical: true,
      prompt: 'Write a function that returns twice the value it is given.',
      criteria: ['Calls double()', 'Returns a number'],
    },
  ],
};

async function writeSkill(name: string, text: string, withEval = true): Promise<void> {
  await mkdir(path.join(root, 'skills', name), { recursive: true });
  await writeFile(path.join(root, 'skills', name, 'SKILL.md'), text);
  if (withEval) {
    await mkdir(path.join(root, 'evals'), { recursive: true });
    await writeFile(path.join(root, 'evals', `${name}.json`), JSON.stringify(EVAL, null, 2));
  }
}

/** Skill `a` with an eval file, skill `b` without one, and the config. */
async function makeProject(opts: ProjectOptions = {}, skillText = '# A\n\nUse `double(n)`.\n') {
  await writeSkill('a', skillText);
  await writeSkill('b', '# B\n', false);
  await writeFile(path.join(root, 'skill-be.yaml'), configText(opts));
}

async function cli(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    cwd: root,
  });
  return { code, stdout, stderr };
}

const resultsDir = (): string => path.join(root, '.skill-be', 'results');

/** The only run directory under the results. */
async function runDir(): Promise<string> {
  const names = await readdir(resultsDir());
  expect(names).toHaveLength(1);
  return path.join(resultsDir(), names[0] as string);
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

const resultFile = (): Promise<ResultFile> => readJson(path.join(root, 'skill-be.result.json'));

describe('skill-be run', SLOW, () => {
  it('exits 0 and writes the report, the summary and the result file', async () => {
    await makeProject();

    const { code, stdout, stderr } = await cli('run');

    expect(code).toBe(0);
    const dir = await runDir();
    expect(path.basename(dir)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
    const report = await readFile(path.join(dir, 'a.md'), 'utf8');
    expect(report).toContain('## Release Gate');
    expect(report).toContain(READY_LINE);
    expect(report.endsWith('\n\n')).toBe(true);
    expect(stdout).toContain(report);
    expect(stdout).toMatch(/a: READY/);
    expect(stdout).toContain(path.join('.skill-be', 'results', path.basename(dir), 'a.md'));
    expect(stdout).toContain(path.join('.skill-be', 'results', path.basename(dir), 'summary.json'));
    expect(stdout).toContain('skill-be.result.json');
    expect(stderr).toContain('skill "b" has no eval file');

    const summary = await readJson<RunSummary>(path.join(dir, 'summary.json'));
    expect(summary.skills.map((s) => [s.skill, s.ready])).toEqual([['a', true]]);

    const config = await loadConfig(path.join(root, 'skill-be.yaml'));
    const [suite] = (await loadSuites(config)).suites;
    const result = await resultFile();
    expect(result.skills).toEqual({
      a: {
        date: summary.skills[0]?.startedAt.slice(0, 10),
        fingerprint: await skillFingerprint(config, suite!),
        ready: true,
        reasons: [],
        models: ['fake-model'],
        grader: 'fake-grader',
      },
    });
  });

  it('exits 1 with a NOT READY report when the grader says NO', async () => {
    await makeProject({ grader: 'no' });

    const { code, stdout } = await cli('run');

    expect(code).toBe(1);
    const report = await readFile(path.join(await runDir(), 'a.md'), 'utf8');
    expect(report).toContain('**NOT READY**');
    expect(report).toContain('- **BLOCKED** (universal 0%): `double-a-number`');
    expect(stdout).toMatch(/a: NOT READY/);
    const entry = (await resultFile()).skills.a;
    expect(entry?.ready).toBe(false);
    expect(entry?.reasons).toHaveLength(2);
  });

  it('lets --reps override the config', async () => {
    await makeProject({ reps: 3 });

    const { code } = await cli('run', '--reps', '1');

    expect(code).toBe(0);
    const dir = await runDir();
    expect(await readFile(path.join(dir, 'a.md'), 'utf8')).toContain('Reps: 1.');
    const outputs = await readdir(path.join(dir, 'a', 'double-a-number', 'fake-model'));
    expect(outputs.filter((name) => !name.startsWith('rep-1-'))).toEqual([]);
    expect(outputs).toContain('rep-1-with-skill.md');
  });

  it('writes results.html beside summary.json with --html, answers included', async () => {
    await makeProject();

    const { code, stdout } = await cli('run', '--html');

    expect(code).toBe(0);
    const dir = await runDir();
    const html = await readFile(path.join(dir, 'results.html'), 'utf8');
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain('<strong>READY</strong>');
    expect(html).toContain('href="#skill-a"');
    // The fake model's answer, escaped.
    expect(html).toContain('const twice = (n: number): number =&gt; double(n);');
    expect(html).toContain('It calls double.');
    expect(stdout).toContain(path.join('.skill-be', 'results', path.basename(dir), 'results.html'));
  });

  it('writes no results.html without --html', async () => {
    await makeProject();

    const { code, stdout } = await cli('run');

    expect(code).toBe(0);
    expect(await readdir(await runDir())).not.toContain('results.html');
    expect(stdout).not.toContain('results.html');
  });

  it('runs every skill under one timestamp and keeps the other result entries', async () => {
    await makeProject();
    await writeSkill('c', '# C\n');
    const other = {
      date: '2026-01-01',
      fingerprint: 'abc',
      ready: true,
      reasons: [],
      models: ['m'],
      grader: 'g',
    };
    await writeFile(
      path.join(root, 'skill-be.result.json'),
      JSON.stringify({ skillBeVersion: '0.0.1', skills: { other } }),
    );

    const { code, stderr } = await cli('run', '--concurrency=2');

    expect(code).toBe(0);
    expect(stderr).toContain('concurrency 2');
    const dir = await runDir();
    expect((await readdir(dir)).sort()).toEqual(['a', 'a.md', 'c', 'c.md', 'summary.json']);
    const summary = await readJson<RunSummary>(path.join(dir, 'summary.json'));
    expect(summary.skills.map((s) => s.skill)).toEqual(['a', 'c']);
    expect(Object.keys((await resultFile()).skills)).toEqual(['a', 'c', 'other']);
    expect((await resultFile()).skills.other).toEqual(other);
  });

  it('runs only the named skills', async () => {
    await makeProject();
    await writeSkill('c', '# C\n');

    const { code } = await cli('run', 'c');

    expect(code).toBe(0);
    expect(await readdir(await runDir())).not.toContain('a.md');
    expect(Object.keys((await resultFile()).skills)).toEqual(['c']);
  });

  it('exits 1 when a blocking typecheck fails, even though every skill is READY', async () => {
    await makeProject(
      { checks: ['  typecheck:', '    preset: typescript'] },
      '# A\n\n```ts\nconst n: number = "two";\n```\n',
    );

    const { code, stdout } = await cli('run');

    expect(code).toBe(1);
    expect(stdout).toMatch(/a: READY/);
    expect(stdout).toContain('skill "a", SKILL.md line 4');
    expect((await resultFile()).skills.a?.ready).toBe(true);
  });

  it('runs coverage over every skill, not only the named ones', async () => {
    const listApi = command(path.join(TYPECHECK, 'list-api.mjs'), 'onlyInC');
    await makeProject({
      checks: [
        '  typecheck: false',
        '  coverage:',
        `    command: ${listApi}`,
        '    blocking: true',
      ],
    });
    await writeSkill('c', '# C\n\nUse `onlyInC`.\n');

    const { code, stdout } = await cli('run', 'a');

    expect(code).toBe(0);
    expect(stdout).not.toContain('not mentioned');
  });

  it('exits 2 when an adapter reports a config error', async () => {
    await makeProject({ modelRun: JSON.stringify('node "unclosed') });

    const { code, stderr } = await cli('run');

    expect(code).toBe(2);
    expect(stderr).toContain('unclosed quote');
    expect(existsSync(path.join(root, 'skill-be.result.json'))).toBe(false);
  });

  it('exits 2 in CI when an apiKeyEnv variable is unset, naming the variable', async () => {
    vi.stubEnv('CI', 'true');
    vi.stubEnv('SKILL_BE_TEST_KEY', undefined);
    await makeProject();
    const config = configText().replace(
      /model:\n {2}adapter: command\n {2}id: fake-model\n {2}run: .*\n/,
      // A bin that cannot start: outside CI the call would fail differently.
      'model:\n  adapter: claude-cli\n  id: fake-model\n  bin: skill-be-no-such-cli\n' +
        '  apiKeyEnv: SKILL_BE_TEST_KEY\n',
    );
    expect(config).toContain('apiKeyEnv');
    await writeFile(path.join(root, 'skill-be.yaml'), config);

    const { code, stderr } = await cli('run');

    expect(code).toBe(2);
    expect(stderr).toContain('$SKILL_BE_TEST_KEY');
    expect(stderr).not.toContain('skill-be-no-such-cli');
    expect(existsSync(path.join(root, 'skill-be.result.json'))).toBe(false);
  });

  it('exits 2 and leaves the result file alone when the model CLI cannot start', async () => {
    await makeProject();
    expect((await cli('run')).code).toBe(0);
    const before = await readFile(path.join(root, 'skill-be.result.json'), 'utf8');
    await writeFile(
      path.join(root, 'skill-be.yaml'),
      configText({ modelRun: 'skill-be-no-such-cli' }),
    );

    const { code, stdout, stderr } = await cli('run');

    expect(code).toBe(2);
    expect(stderr).toContain('skill-be-no-such-cli');
    expect(stdout).not.toContain('NOT READY');
    expect(await readFile(path.join(root, 'skill-be.result.json'), 'utf8')).toBe(before);
  });

  it('exits 2 on an invalid result file, before any model call', async () => {
    await makeProject();
    await writeFile(path.join(root, 'skill-be.result.json'), '<<<<<<< HEAD\n');

    const { code, stderr } = await cli('run');

    expect(code).toBe(2);
    expect(stderr).toContain('skill-be.result.json');
    expect(existsSync(resultsDir())).toBe(false);
  });

  it.each([
    [
      'a typecheck command with an unclosed quote',
      ['  typecheck:', '    command: node "x'],
      'unclosed quote',
    ],
    [
      'an unresolvable typecheck library',
      ['  typecheck:', '    library: skill-be-no-such-lib'],
      'skill-be-no-such-lib',
    ],
    [
      'a coverage preset with no entry',
      ['  typecheck: false', '  coverage:', '    preset: typescript'],
      'checks.coverage.entry',
    ],
  ])('exits 2 on %s, before any model call', async (_, checks, message) => {
    await makeProject({ checks });

    const { code, stderr } = await cli('run');

    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(existsSync(resultsDir())).toBe(false);
  });

  it('exits 2 when no skill has an eval file, with the warnings', async () => {
    await makeProject();
    await unlink(path.join(root, 'evals', 'a.json'));

    const { code, stderr } = await cli('run');

    expect(code).toBe(2);
    expect(stderr).toContain('skill "a" has no eval file');
    expect(stderr).toMatch(/no skill to run/);
  });

  it('exits 2 when the named skills have no eval file', async () => {
    await makeProject();

    const { code, stderr } = await cli('run', 'b');

    expect(code).toBe(2);
    expect(stderr).toContain('skill "b" has no eval file');
  });

  it('exits 2 for an unknown skill', async () => {
    await makeProject();

    const { code, stderr } = await cli('run', 'zzz');

    expect(code).toBe(2);
    expect(stderr).toContain('unknown skill "zzz"');
  });
});

describe('skill-be verify', SLOW, () => {
  it('exits 0 right after a passing run, and 1 once a SKILL.md changed', async () => {
    await makeProject();
    expect((await cli('run')).code).toBe(0);

    const passing = await cli('verify');
    expect(passing.code).toBe(0);
    expect(passing.stdout).toContain('result file');

    await writeFile(path.join(root, 'skills', 'a', 'SKILL.md'), '# A\n\nUse `double(n)`!\n');
    const stale = await cli('verify');
    expect(stale.code).toBe(1);
    expect(stale.stdout).toContain('skill "a": changed since its last run');
  });

  it('exits 1 when the last run was NOT READY', async () => {
    await makeProject({ grader: 'no' });
    await cli('run');

    const { code, stdout } = await cli('verify');

    expect(code).toBe(1);
    expect(stdout).toContain('skill "a": NOT READY');
  });

  it('exits 1 when there is no result file', async () => {
    await makeProject();

    const { code, stdout } = await cli('verify');

    expect(code).toBe(1);
    expect(stdout).toContain('no result file');
  });

  it('exits 1 when a typecheck problem exists, though the result file matches', async () => {
    const checkBlock = command(path.join(TYPECHECK, 'check-block.mjs'));
    await makeProject(
      { checks: ['  typecheck:', `    command: ${checkBlock}`] },
      '# A\n\n```ts\nBAD\n```\n',
    );
    await cli('run');

    const { code, stdout } = await cli('verify');

    expect(code).toBe(1);
    expect(stdout).not.toContain('skill "a": changed');
    expect(stdout).toContain('rejected (ts): BAD');
  });

  it('exits 2 on a result file with conflict markers', async () => {
    await makeProject();
    await writeFile(path.join(root, 'skill-be.result.json'), '<<<<<<< HEAD\n{}\n');

    const { code, stderr } = await cli('verify');

    expect(code).toBe(2);
    expect(stderr).toContain('invalid JSON');
  });

  it('exits 2 when no skill has an eval file', async () => {
    await makeProject();
    await unlink(path.join(root, 'evals', 'a.json'));

    expect((await cli('verify')).code).toBe(2);
  });
});

describe('skill-be check', SLOW, () => {
  it('exits 1 on a blocking typecheck problem and prints the skipped blocks', async () => {
    await makeProject(
      { checks: ['  typecheck:', '    preset: typescript'] },
      '# A\n\n```ts\nconst n: number = "two";\n```\n\n```ts\nconst f = async x => …;\n```\n',
    );

    const { code, stdout } = await cli('check');

    expect(code).toBe(1);
    expect(stdout).toContain('skill "a", SKILL.md line 4');
    expect(stdout).toContain('the block does not parse, skipped');
  });

  it('exits 0 when the typecheck problem does not block', async () => {
    await makeProject(
      { checks: ['  typecheck:', '    preset: typescript', '    blocking: false'] },
      '# A\n\n```ts\nconst n: number = "two";\n```\n',
    );

    const { code, stdout } = await cli('check');

    expect(code).toBe(0);
    expect(stdout).toContain('skill "a", SKILL.md line 4');
  });

  it('prints the missing names of coverage, which blocks only when configured to', async () => {
    const listApi = command(path.join(TYPECHECK, 'list-api.mjs'), 'double', 'triple', 'halve');
    const checks = (blocking: boolean) => [
      '  typecheck: false',
      '  coverage:',
      `    command: ${listApi}`,
      `    blocking: ${blocking}`,
    ];
    await makeProject({ checks: checks(false) });

    const warning = await cli('check');
    expect(warning.code).toBe(0);
    expect(warning.stdout).toContain('halve, triple');

    await writeFile(path.join(root, 'skill-be.yaml'), configText({ checks: checks(true) }));
    const blocking = await cli('check');
    expect(blocking.code).toBe(1);
    expect(blocking.stdout).toContain('halve, triple');
  });

  it('exits 2 when no skill has an eval file', async () => {
    await makeProject();
    await unlink(path.join(root, 'evals', 'a.json'));

    expect((await cli('check')).code).toBe(2);
  });
});

describe('skill-be triage', SLOW, () => {
  it('exits 2 when there is no run to triage', async () => {
    await makeProject();

    const { code, stderr } = await cli('triage');

    expect(code).toBe(2);
    expect(stderr).toContain('run `skill-be run` before triage');
  });

  it.each([
    ['--below', '101'],
    ['--below', '-1'],
    ['--below', 'half'],
    ['--samples', '0'],
    ['--samples', '1.5'],
  ])('exits 2 for %s %s', async (flag, value) => {
    await makeProject();

    const { code, stderr } = await cli('triage', flag, value);

    expect(code).toBe(2);
    expect(stderr).toContain(flag);
  });

  it('triages the latest run and prints the report path', async () => {
    await makeProject({ grader: 'no' });
    await cli('run');

    const { code, stdout } = await cli('triage', 'a', '--samples', '1', '--below', '50');

    expect(code).toBe(0);
    const reportName = (await readdir(await runDir())).find((name) => name.startsWith('triage-'));
    expect(reportName).toBeDefined();
    expect(stdout).toContain(reportName);
    expect(stdout).toContain('"Calls double()"');
  });
});

/** True when `npm` runs; the cases that install the fixture's package list skip otherwise. */
const hasNpm = await runProcess({
  bin: 'npm',
  args: ['--version'],
  stdin: '',
  timeoutMs: 30_000,
}).then(
  (result) => result.code === 0,
  () => false,
);

// An npm install, then a child per answer and arm.
const INSTALLS = { timeout: 120_000 };

const NOTE =
  "note: code tests run the model's code on this machine, in a separate process without your " +
  "environment's secrets. It is not a sandbox (see https://github.com/ngwes/skill-be/issues/20).";

/** The code-tests fixture, copied to the temporary root. */
const copyCodeTests = (): Promise<void> => cp(CODE_TESTS, root, { recursive: true });

const depsDir = (): string => path.join(root, '.skill-be', 'deps');

/** The install folders under `.skill-be/deps`; none when it does not exist. */
async function installFolders(): Promise<string[]> {
  return existsSync(depsDir()) ? readdir(depsDir()) : [];
}

const modelCalled = (): boolean => existsSync(path.join(root, 'fake-model.called'));

describe('code tests', () => {
  it.skipIf(!hasNpm)('run grades code tests end to end', INSTALLS, async () => {
    await copyCodeTests();

    const { code, stdout, stderr } = await cli('run');

    expect(code).toBe(0);
    expect(stdout).toMatch(/sum: READY/);
    expect(stderr.split('\n').filter((line) => line === NOTE)).toHaveLength(1);
    expect(stderr).not.toContain('warning:');
    const summary = await readJson<RunSummary>(path.join(await runDir(), 'summary.json'));
    const [scenario] = summary.skills[0]!.scenarios;
    expect(scenario?.criteria).toEqual([]);
    expect(scenario?.tests).toEqual(['adds two numbers']);
    expect(scenario?.models[0]?.criteria).toEqual([{ baselinePct: 0, withSkillPct: 100 }]);
    expect((await resultFile()).skills.sum?.ready).toBe(true);
  });

  it.skipIf(!hasNpm)('run --keep-deps keeps .skill-be/deps', INSTALLS, async () => {
    await copyCodeTests();

    const { code } = await cli('run', '--keep-deps');

    expect(code).toBe(0);
    const [folder, ...others] = await installFolders();
    expect(others).toEqual([]);
    const kept = path.join(depsDir(), folder!);
    expect(existsSync(path.join(kept, 'node_modules', 'local-lib', 'index.js'))).toBe(true);
    // The compiled tests and answers of the run are removed all the same.
    expect((await readdir(kept)).filter((name) => name.startsWith('run-'))).toEqual([]);
  });

  it.skipIf(!hasNpm)('run removes .skill-be/deps without the flag', INSTALLS, async () => {
    await copyCodeTests();

    const { code, stderr } = await cli('run');

    expect(code).toBe(0);
    expect(stderr).toContain('installed the test packages of');
    expect(await installFolders()).toEqual([]);
  });

  it(
    'run stops with exit 2 before any model call when a test file throws on load',
    INSTALLS,
    async () => {
      await copyCodeTests();
      // Nothing to install, so the case needs no npm.
      await unlink(path.join(root, 'test-packages.json'));
      const testFile = path.join(root, 'skill-tests', 'sum', 'adds.test.ts');
      await writeFile(testFile, "throw new Error('broken on purpose');\n");

      const { code, stderr } = await cli('run');

      expect(code).toBe(2);
      expect(stderr).toContain('broken on purpose');
      expect(stderr).toContain(testFile);
      expect(modelCalled()).toBe(false);
      expect(existsSync(resultsDir())).toBe(false);
      expect(await installFolders()).toEqual([]);
    },
  );

  it(
    'run stops with exit 2 before any model call when a test file registers no tests',
    INSTALLS,
    async () => {
      await copyCodeTests();
      await unlink(path.join(root, 'test-packages.json'));
      const testFile = path.join(root, 'skill-tests', 'sum', 'adds.test.ts');
      await writeFile(testFile, "import { test } from '@ngwes/skill-be/testing';\n");

      const { code, stderr } = await cli('run');

      expect(code).toBe(2);
      expect(stderr).toContain(`skill-be: ${testFile}: registers no tests`);
      expect(modelCalled()).toBe(false);
      expect(existsSync(resultsDir())).toBe(false);
      expect(await installFolders()).toEqual([]);
    },
  );

  it.skipIf(!hasNpm)(
    'triage runs fresh samples against a failing code test and cleans up',
    INSTALLS,
    async () => {
      await copyCodeTests();
      // Without its marker sentence the skill no longer helps: both arms multiply.
      await writeFile(path.join(root, 'skills', 'sum', 'SKILL.md'), '# Sum\n');
      expect((await cli('run')).code).toBe(1);

      const triaged = await cli('triage', '--samples', '1');

      expect(triaged.code).toBe(0);
      expect(triaged.stdout).toContain('sum [adds] fake-model "[test] adds two numbers"');
      expect(triaged.stderr.split('\n').filter((line) => line === NOTE)).toHaveLength(1);
      const reports = (await readdir(await runDir())).filter((name) => name.startsWith('triage-'));
      const report = await readFile(path.join(await runDir(), reports[0]!), 'utf8');
      expect(report).toContain('### Sample 1 — test: FAIL');
      expect(report).toContain('result(1, 2) returned 2, expected 3');
      expect(await installFolders()).toEqual([]);

      expect((await cli('triage', '--samples', '1', '--keep-deps')).code).toBe(0);
      const [folder, ...others] = await installFolders();
      expect(others).toEqual([]);
      const kept = path.join(depsDir(), folder!);
      expect((await readdir(kept)).filter((name) => name.startsWith('run-'))).toEqual([]);
    },
  );

  it.skipIf(!hasNpm)(
    'run removes .skill-be/deps when it is interrupted',
    INSTALLS,
    async () => {
      await copyCodeTests();
      const child = spawn(
        process.execPath,
        ['--require', path.join(BIN, 'sigint-on-file.cjs'), BUILT_CLI, 'run'],
        {
          cwd: root,
          env: {
            ...process.env,
            SKILL_BE_FIXTURE_HANG: '1',
            SKILL_BE_SIGINT_WHEN: path.join(root, 'fake-model.called'),
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));

      const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));

      expect(code).toBe(130);
      // The run got as far as installing, so the folder it removed did exist.
      expect(stderr).toContain('installed the test packages of');
      expect(modelCalled()).toBe(true);
      expect(await installFolders()).toEqual([]);
      expect(existsSync(path.join(root, 'skill-be.result.json'))).toBe(false);
    },
  );

  it('check warns about a contract that names the skill\'s vocabulary', SLOW, async () => {
    await copyCodeTests();
    const evalFile = path.join(root, 'evals', 'sum.json');
    const evals = await readJson<{ scenarios: { output: Record<string, string> }[] }>(evalFile);
    evals.scenarios[0]!.output.result = 'a function named result, (a, b) => number';
    await writeFile(evalFile, JSON.stringify(evals, null, 2));

    const { code, stdout, stderr } = await cli('check');

    expect(code).toBe(0);
    expect(stderr).toContain(
      'warning: skill "sum" / scenario "adds": output.result names "result", ' +
        'which the task prompt does not use.',
    );
    expect(stdout).toContain('code tests: 2 test file(s) parse');
    expect(modelCalled()).toBe(false);
    expect(await installFolders()).toEqual([]);
  });

  it('check passes the fixture without a warning', SLOW, async () => {
    await copyCodeTests();

    const { code, stdout, stderr } = await cli('check');

    expect(code).toBe(0);
    expect(stderr).not.toContain('warning:');
    expect(stdout).toContain('code tests: 2 test file(s) parse');
  });

  it('check exits 2 on a package list that is not valid JSON', SLOW, async () => {
    await copyCodeTests();
    const list = path.join(root, 'test-packages.json');
    await writeFile(list, '{ "npm": [');

    const { code, stdout, stderr } = await cli('check');

    expect(code).toBe(2);
    expect(stderr).toContain(`skill-be: ${list}: invalid JSON (`);
    expect(stdout).toBe('');
    expect(await installFolders()).toEqual([]);
  });

  it('check exits 2 on a package list with a section for another language', SLOW, async () => {
    await copyCodeTests();
    const list = path.join(root, 'test-packages.json');
    await writeFile(list, JSON.stringify({ npm: ['./local-lib'], pip: ['requests'] }));

    const { code, stderr } = await cli('check');

    expect(code).toBe(2);
    expect(stderr).toContain(`skill-be: ${list}: "pip" packages are not supported yet`);
  });

  it('check exits 1 when a test helper does not parse, naming its line', SLOW, async () => {
    await copyCodeTests();
    const helpers = path.join(root, 'skill-tests', 'sum', 'helpers.ts');
    await writeFile(helpers, 'export const pairs = [\n  [1, 2],\n  [3, 4\n;\n');

    const { code, stdout } = await cli('check');

    expect(code).toBe(1);
    expect(stdout).toMatch(/code tests: \d+ syntax error\(s\)/);
    expect(stdout).toContain(`  - ${path.join('skill-tests', 'sum', 'helpers.ts')}:4: error TS`);
    expect(stdout).toContain('Result: blocked by the code tests');
  });

  it('check prints no code tests line for judge-only skills', SLOW, async () => {
    await makeProject();

    const { stdout } = await cli('check');

    expect(stdout).not.toContain('code tests');
  });

  it.skipIf(!hasNpm)('verify fails after a test helper changes', INSTALLS, async () => {
    await copyCodeTests();
    expect((await cli('run')).code).toBe(0);
    expect((await cli('verify')).code).toBe(0);

    const helpers = path.join(root, 'skill-tests', 'sum', 'helpers.ts');
    await writeFile(helpers, `${await readFile(helpers, 'utf8')}\nexport const more = [[5, 6]];\n`);
    const stale = await cli('verify');

    expect(stale.code).toBe(1);
    expect(stale.stdout).toContain('skill "sum": changed since its last run');
  });
});

describe('skill-be let-me-try', () => {
  const TASK = 'Write a function that returns twice the value it is given.';
  const SKILL = '# A\n\nUse `double(n)`.\n';

  /**
   * Skill folder `skills/a` and `fake.mjs`, an adapter module that answers `ANSWER<prompt>`, and
   * fails the with-skill call of the model `fail-with-skill`.
   */
  async function makeTry(): Promise<void> {
    await writeSkill('a', SKILL, false);
    await writeFile(
      path.join(root, 'fake.mjs'),
      [
        'export default async (prompt, ctx) => {',
        "  if (ctx.settings.id === 'fail-with-skill' && prompt.includes('LIBRARY DOCS')) {",
        "    throw new Error('fake model is down');",
        '  }',
        '  return `ANSWER<${prompt}>\\n`;',
        '};',
        '',
      ].join('\n'),
    );
  }

  const base = ['--skill', 'skills/a', '--adapter', './fake.mjs', '--model', 'fake-model'];
  // The default template, filled: written out here so a change to it shows in this test.
  const withSkillPrompt = [
    'You have access to the following library. Use its APIs when writing the code.',
    '',
    '--- LIBRARY DOCS ---',
    SKILL,
    '--- END LIBRARY DOCS ---',
    '',
    `Task: ${TASK}`,
  ].join('\n');

  it('prints the baseline and the with-skill answers and writes nothing', async () => {
    await makeTry();

    const { code, stdout, stderr } = await cli('let-me-try', ...base, '--prompt', TASK);

    expect(code).toBe(0);
    const shown = path.join('skills', 'a', 'SKILL.md');
    expect(stdout).toBe(
      `skill-be let-me-try: ./fake.mjs (fake-model), skill a (${shown})\n\n` +
        `=== baseline ===\nANSWER<${TASK}>\n\n` +
        `=== with skill ===\nANSWER<${withSkillPrompt}>\n`,
    );
    expect(stderr).not.toContain('ANSWER');
    expect(existsSync(path.join(root, '.skill-be'))).toBe(false);
    expect(existsSync(path.join(root, 'skill-be.result.json'))).toBe(false);
  });

  it.each([['-h'], ['help']])('sends %s given as the prompt instead of printing the help', async (
    prompt,
  ) => {
    await makeTry();

    const { code, stdout } = await cli('try', ...base, '--prompt', prompt);

    expect(code).toBe(0);
    expect(stdout).toContain(`=== baseline ===\nANSWER<${prompt}>\n`);
  });

  it('reads no config file', async () => {
    await makeTry();
    await writeFile(path.join(root, 'skill-be.yaml'), 'not: [valid\n');

    const { code } = await cli('let-me-try', ...base, '--prompt', TASK);

    expect(code).toBe(0);
  });

  it('reads the prompt from --prompt-file', async () => {
    await makeTry();
    await mkdir(path.join(root, 'prompts'));
    await writeFile(path.join(root, 'prompts', 'task.txt'), `${TASK}\nOn two lines.`);

    const { code, stdout } = await cli('let-me-try', ...base, '--prompt-file', 'prompts/task.txt');

    expect(code).toBe(0);
    expect(stdout).toContain(`=== baseline ===\nANSWER<${TASK}\nOn two lines.>\n`);
    expect(stdout).toContain(`Task: ${TASK}\nOn two lines.>\n`);
  });

  it('takes a prompt that starts with -- as --prompt=', async () => {
    await makeTry();

    const { code, stdout } = await cli('let-me-try', ...base, '--prompt=--version of this');

    expect(code).toBe(0);
    expect(stdout).toContain('=== baseline ===\nANSWER<--version of this>\n');
  });

  it('try behaves as let-me-try', async () => {
    await makeTry();

    const long = await cli('let-me-try', ...base, '--prompt', TASK);
    const short = await cli('try', ...base, '--prompt', TASK);

    expect(short).toEqual(long);
  });

  it('writes --out instead of stdout, creating its folder', async () => {
    await makeTry();

    const { code, stdout, stderr } = await cli(
      'let-me-try',
      ...base,
      '--prompt',
      TASK,
      '--out',
      'tries/first.txt',
    );

    expect(code).toBe(0);
    expect(stdout).toBe('');
    const written = await readFile(path.join(root, 'tries', 'first.txt'), 'utf8');
    expect(written).toContain(`=== baseline ===\nANSWER<${TASK}>\n`);
    expect(stderr).toContain(path.join('tries', 'first.txt'));
  });

  it('writes JSON with --json', async () => {
    await makeTry();

    const { code, stdout } = await cli('let-me-try', ...base, '--prompt', TASK, '--json');

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      adapter: './fake.mjs',
      model: 'fake-model',
      provider: null,
      skill: path.join(root, 'skills', 'a', 'SKILL.md'),
      prompt: TASK,
      baseline: [{ answer: `ANSWER<${TASK}>\n` }],
      withSkill: [{ answer: `ANSWER<${withSkillPrompt}>\n` }],
    });
  });

  it('passes --provider to the adapter as its provider setting', async () => {
    await makeTry();
    await writeFile(
      path.join(root, 'provider.mjs'),
      'export default async (prompt, ctx) => `provider=${ctx.settings.provider}`;\n',
    );

    const { stdout } = await cli(
      'let-me-try',
      ...base.slice(0, 2),
      '--adapter',
      './provider.mjs',
      '--model',
      'm',
      '--provider',
      'anthropic',
      '--prompt',
      TASK,
    );

    expect(stdout).toContain('=== baseline ===\nprovider=anthropic\n');
    expect(stdout.split('\n')[0]).toContain('(m, provider anthropic)');
  });

  it('prints a section per rep with --reps', async () => {
    await makeTry();

    const { code, stdout } = await cli('let-me-try', ...base, '--prompt', TASK, '--reps', '2');

    expect(code).toBe(0);
    const headers = stdout.split('\n').filter((line) => line.startsWith('==='));
    expect(headers).toEqual([
      '=== baseline 1/2 ===',
      '=== baseline 2/2 ===',
      '=== with skill 1/2 ===',
      '=== with skill 2/2 ===',
    ]);
  });

  it('exits 1 when a call fails, with its error in its section, keeping the other', async () => {
    await makeTry();
    const argv = ['--skill', 'skills/a', '--adapter', './fake.mjs', '--model', 'fail-with-skill'];

    const { code, stdout } = await cli('let-me-try', ...argv, '--prompt', TASK);

    expect(code).toBe(1);
    expect(stdout).toContain(`=== baseline ===\nANSWER<${TASK}>\n`);
    expect(stdout).toContain('=== with skill ===\n[ERROR: fake model is down]\n');
  });

  it('exits 1 and still writes --out when a call fails', async () => {
    await makeTry();
    const argv = ['--skill', 'skills/a', '--adapter', './fake.mjs', '--model', 'fail-with-skill'];

    const { code, stdout } = await cli('let-me-try', ...argv, '--prompt', TASK, '--out', 'o.txt');

    expect(code).toBe(1);
    expect(stdout).toBe('');
    const written = await readFile(path.join(root, 'o.txt'), 'utf8');
    expect(written).toContain('[ERROR: fake model is down]');
  });

  it.each([
    [[...base], 'needs a prompt'],
    [[...base, '--prompt', 'a', '--prompt-file', 'p.txt'], 'not both'],
    [base.slice(2).concat('--prompt', TASK), 'needs --skill'],
    [base.slice(0, 4).concat('--prompt', TASK), 'needs --model'],
    [[...base, '--prompt', TASK, 'a'], 'takes no skill names'],
    [[...base, '--prompt', TASK, '--timeout', '0'], '--timeout must be a positive integer'],
    [[...base, '--prompt', TASK, '--timeout', 'soon'], '--timeout must be a positive integer'],
    [[...base, '--prompt', TASK, '--reps', '0'], '--reps must be a positive integer'],
    [[...base, '--prompt', ''], 'the prompt is empty'],
    [[...base, '--prompt', TASK, '--config', 'x.yaml'], 'unknown option --config'],
    [[...base, '--prompt', '--json'], '--prompt needs a value'],
  ])('%j exits 2', async (argv, message) => {
    await makeTry();

    const { code, stdout, stderr } = await cli('let-me-try', ...argv);

    expect(code).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toContain(message);
    expect(stderr).toContain('skill-be --help');
  });

  it('exits 2 when the skill folder has no SKILL.md', async () => {
    await makeTry();
    await mkdir(path.join(root, 'skills', 'empty'));

    const { code, stderr } = await cli(
      'let-me-try',
      ...base.slice(2),
      '--skill',
      'skills/empty',
      '--prompt',
      TASK,
    );

    expect(code).toBe(2);
    expect(stderr).toContain(path.join(root, 'skills', 'empty', 'SKILL.md'));
  });

  it('exits 2 when the prompt file cannot be read', async () => {
    await makeTry();

    const { code, stderr } = await cli('let-me-try', ...base, '--prompt-file', 'missing.txt');

    expect(code).toBe(2);
    expect(stderr).toContain(path.join(root, 'missing.txt'));
  });

  it('exits 2 for an unknown adapter', async () => {
    await makeTry();

    const { code, stderr } = await cli(
      'let-me-try',
      ...base.slice(0, 2),
      '--adapter',
      'no-such-adapter',
      '--model',
      'm',
      '--prompt',
      TASK,
    );

    expect(code).toBe(2);
    expect(stderr).toContain('unknown adapter "no-such-adapter"');
  });

  it('exits 2 when the CLI cannot start', { timeout: 30_000 }, async () => {
    await makeTry();
    const empty = path.join(root, 'empty-path');
    await mkdir(empty);
    vi.stubEnv('PATH', empty);

    const { code, stdout, stderr } = await cli(
      'let-me-try',
      ...base.slice(0, 2),
      '--model',
      'claude-sonnet-5-5',
      '--prompt',
      TASK,
    );

    expect(code).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toContain('could not start');
  });

  it('writes nothing once told to stop', async () => {
    await makeTry();
    const stopped = new AbortController();
    stopped.abort();
    let stdout = '';

    const code = await main(['let-me-try', ...base, '--prompt', TASK, '--out', 'o.txt'], {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: () => {} },
      cwd: root,
      signal: stopped.signal,
    });

    expect(code).toBe(130);
    expect(stdout).toBe('');
    expect(existsSync(path.join(root, 'o.txt'))).toBe(false);
  });

  it('is in the help, with its alias and options', async () => {
    const { stdout } = await cli('--help');

    expect(stdout).toContain('let-me-try (alias: try)');
    for (const option of ['--skill', '--model', '--adapter', '--provider', '--prompt-file']) {
      expect(stdout).toContain(option);
    }
    for (const option of ['--timeout', '--out', '--json']) expect(stdout).toContain(option);
  });
});

describe('usage', () => {
  it('--keep-deps is rejected by verify', async () => {
    const { code, stderr } = await cli('verify', '--keep-deps');

    expect(code).toBe(2);
    expect(stderr).toContain('unknown option --keep-deps for "verify"');
  });

  it('lists --keep-deps', async () => {
    const { stdout } = await cli('--help');

    expect(stdout).toContain(
      '  --keep-deps        run, triage: keeps the installed test packages in .skill-be/deps for ' +
        'the next run',
    );
  });

  it('is the help the README shows', async () => {
    const { stdout } = await cli('--help');
    const readme = (await readFile(new URL('../README.md', import.meta.url), 'utf8')).replace(
      /\r\n/g,
      '\n',
    );

    expect(readme).toContain(`\n\`\`\`\n${stdout}\`\`\`\n`);
  });

  const helps = [
    ['--help'],
    ['-h'],
    ['help'],
    ['run', '--help'],
    ['try', '--help'],
    ['try', '--prompt', 'x', '-h'],
    // A value never starts with "--", so this is the help, not a prompt.
    ['try', '--prompt', '--help'],
  ];
  it.each(helps)('%s prints the usage', async (...a) => {
    const { code, stdout } = await cli(...a);

    expect(code).toBe(0);
    expect(stdout).toMatch(/^Usage: skill-be <command>/);
    for (const name of ['run', 'verify', 'check', 'triage']) expect(stdout).toContain(name);
  });

  it.each([
    [[], 'no command'],
    [['bench'], 'unknown command "bench"'],
    [['run', '--fast'], 'unknown option --fast'],
    [['verify', '--reps', '1'], 'unknown option --reps'],
    [['run', '--reps'], '--reps needs a value'],
    [['run', '--reps', '0'], '--reps must be a positive integer'],
    [['run', '--concurrency', 'many'], '--concurrency must be a positive integer'],
    [['verify', 'a'], 'verify takes no skill names'],
    [['run', '--html=yes'], '--html takes no value'],
    [['verify', '--html'], 'unknown option --html'],
  ])('%j exits 2', async (argv, message) => {
    const { code, stderr } = await cli(...argv);

    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(stderr).toContain('skill-be --help');
  });

  it('exits 2 when the config file is missing', async () => {
    const { code, stderr } = await cli('verify', '--config', 'nowhere.yaml');

    expect(code).toBe(2);
    expect(stderr).toContain(path.join(root, 'nowhere.yaml'));
    expect(stderr).toContain('cannot read the config file');
  });
});
