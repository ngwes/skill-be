import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  Either,
  Option,
  Try,
  TryAsync,
  foldAsync,
  sequenceValidate,
  traverseEither,
} from '@ngwes/mini-fp';
import { all, check, fail, firstProblem, pass, valueOrThrow, type Checked } from './checked.js';
import { discoverTests } from './code-tests/discover.js';
import { ConfigError, type Config, type Scenario, type SkillSuite } from './types.js';

type Skill = { name: string; skillPath: string; skillText: string };

type Loaded = { suites: SkillSuite[]; warnings: string[] };

/**
 * Pairs every skill folder (one holding a `SKILL.md`) with its eval file `<evals>/<skill>.json`.
 * A skill with no eval file is skipped with a warning. `only` limits the run to the named skills.
 */
export async function loadSuites(config: Config, only?: string[]): Promise<Loaded> {
  const skills = await findSkills(config.skills);
  const selected = select(skills, only ?? [], config.skills);

  return foldAsync<Skill, Loaded>(
    selected,
    { suites: [], warnings: [] },
    async ({ suites, warnings }, skill) => {
      const evalPath = path.join(config.evals, `${skill.name}.json`);
      return (await readIfPresent(evalPath)).matchAsync<Loaded>(
        async (evalText) => {
          const scenarios = scenariosOf(evalText, evalPath);
          const code = await codeTestsOf(config, skill.name, scenarios);
          return { suites: [...suites, { ...skill, evalPath, scenarios, ...code }], warnings };
        },
        () => ({ suites, warnings: [...warnings, `skill "${skill.name}" has no eval file`] }),
      );
    },
  );
}

type CodeTests = Pick<SkillSuite, 'testFiles' | 'codeFiles' | 'packageList'>;

const NO_CODE_TESTS: CodeTests = { testFiles: {}, codeFiles: [], packageList: null };
const DEFAULT_PACKAGE_LIST = 'test-packages.json';

/**
 * The code tests of a skill. A skill without an `output` contract has none, but its test folder is
 * still read, so that a test file for a scenario that lacks a contract is reported. A skill with
 * one needs the `tests` folder of the config and a test file per contract.
 */
async function codeTestsOf(
  config: Config,
  skill: string,
  scenarios: Scenario[],
): Promise<CodeTests> {
  const { tests } = config.codeTests;
  const contracted = scenarios.find((scenario) => scenario.output !== null);

  if (tests === null) {
    if (contracted === undefined) return NO_CODE_TESTS;
    throw new ConfigError(
      `scenario "${contracted.id}" of skill "${skill}" has an "output" contract but "tests" is ` +
        'not set in the config',
    );
  }

  const found = await discoverTests(tests, skill, scenarios);
  if (contracted === undefined) return NO_CODE_TESTS;
  return { ...found, packageList: await packageListOf(config, skill) };
}

/**
 * The package list of a skill with output contracts: the one set for the skill, else the one set
 * for all skills, else `test-packages.json` in the config folder when there is one, else none. A
 * list the config names must exist.
 */
async function packageListOf(config: Config, skill: string): Promise<string | null> {
  const { packages, packagesBySkill } = config.codeTests;
  const own = Object.prototype.hasOwnProperty.call(packagesBySkill, skill)
    ? packagesBySkill[skill]
    : undefined;

  return Option.from(own ?? packages).matchAsync<string | null>(
    async (named) => {
      if (await isFile(named)) return named;
      throw new ConfigError(
        `${named}: the package list does not exist (needed by skill "${skill}")`,
      );
    },
    async () => {
      const fallback = path.join(config.root, DEFAULT_PACKAGE_LIST);
      return (await isFile(fallback)) ? fallback : null;
    },
  );
}

function isFile(file: string): Promise<boolean> {
  return TryAsync.runAsync(() => stat(file)).match<boolean>(
    (info) => info.isFile(),
    (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw new ConfigError(`cannot read ${file} (${(error as Error).message})`);
    },
  );
}

async function findSkills(skillsDir: string): Promise<Skill[]> {
  const names = await TryAsync.runAsync(() => readdir(skillsDir)).onFail((error) => {
    const reason = (error as Error).message;
    throw new ConfigError(`cannot read the skills directory ${skillsDir} (${reason})`);
  });

  return foldAsync<string, Skill[]>(names.sort(), [], async (skills, name) => {
    const skillPath = path.join(skillsDir, name, 'SKILL.md');
    return (await readIfPresent(skillPath)).match(
      (skillText) => [...skills, { name, skillPath, skillText }],
      () => skills,
    );
  });
}

function select(skills: Skill[], only: string[], skillsDir: string): Skill[] {
  if (only.length === 0) return skills;
  const available = skills.map((skill) => skill.name).join(', ') || 'none';
  const known = only.map((name) =>
    skills.some((skill) => skill.name === name)
      ? Either.right<string, string>(name)
      : Either.left<string, string>(
          `unknown skill "${name}" (skills in ${skillsDir}: ${available})`,
        ),
  );
  return valueOrThrow(
    traverseEither(known).map(() => skills.filter((skill) => only.includes(skill.name))),
  );
}

/** The file's text without a byte order mark, or none when there is no such file. */
export function readIfPresent(file: string): Promise<Option<string>> {
  return TryAsync.runAsync(() => readFile(file, 'utf8')).match(
    (text) => Option.some(text.replace(/^﻿/, '')),
    (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return Option.none<string>();
      throw new ConfigError(`cannot read ${file} (${(error as Error).message})`);
    },
  );
}

/** The scenarios of an eval file; a `ConfigError` naming the file when they are not valid. */
function scenariosOf(text: string, file: string): Scenario[] {
  return valueOrThrow(parseScenarios(text).mapLeft((message) => `${file}: ${message}`));
}

function parseScenarios(text: string): Either<string, Scenario[]> {
  return Try.run(() => Option.from<unknown>(JSON.parse(text)))
    .toEither()
    .mapLeft((error) => `invalid JSON (${(error as Error).message})`)
    .bind((data) => firstProblem(scenarioList(data)));
}

/** Every scenario checked, in file order: its own keys, then whether an earlier one has its id. */
function scenarioList(data: Option<unknown>): Checked<Scenario[]> {
  const list = data.match(
    (value) => (isRecord(value) ? value.scenarios : undefined),
    () => undefined,
  );
  if (!Array.isArray(list) || list.length === 0) {
    return fail('"scenarios" must be a non-empty list');
  }

  return sequenceValidate(
    list.map((raw, index) =>
      parseScenario(raw, index).bind((scenario) =>
        check(
          !list.slice(0, index).some((earlier) => isRecord(earlier) && earlier.id === scenario.id),
          scenario,
          () => `duplicate scenario id "${scenario.id}"`,
        ),
      ),
    ),
  );
}

function parseScenario(raw: unknown, index: number): Checked<Scenario> {
  if (!isRecord(raw)) return fail(`"scenarios[${index}]" must be an object`);

  const { id, critical, prompt, criteria, output } = raw;
  return check(
    isNonEmptyString(id),
    id as string,
    () => `scenarios[${index}]: "id" must be a non-empty string`,
  ).bind((id) => {
    const where = `scenario "${id}"`;
    return all<Parsed>({
      id: pass(id),
      critical: check(
        critical === undefined || typeof critical === 'boolean',
        (critical ?? false) as boolean,
        () => `${where}: "critical" must be true or false`,
      ),
      prompt: check(
        isNonEmptyString(prompt),
        prompt as string,
        () => `${where}: "prompt" must be a non-empty string`,
      ),
      criteria:
        criteria === undefined
          ? pass<string[]>([])
          : check(
              Array.isArray(criteria) && criteria.length > 0 && criteria.every(isNonEmptyString),
              criteria as string[],
              () => `${where}: "criteria" must be a non-empty list of non-empty strings`,
            ).map((list) => [...list]),
      output: parseOutput(output, where),
      tests: pass<string[]>([]),
    })
      .bind((scenario) =>
        check(
          scenario.criteria.length > 0 || scenario.output.isSome(),
          scenario,
          () => `${where}: needs "criteria", an "output" contract, or both`,
        ),
      )
      .map((scenario) => ({
        ...scenario,
        output: scenario.output.match<Record<string, string> | null>(
          (contract) => contract,
          () => null,
        ),
      }));
  });
}

/** A scenario as it is checked: a `Validate` cannot hold `null`, so no `output` is a `none`. */
type Parsed = Omit<Scenario, 'output'> & { output: Option<Record<string, string>> };

const FIELD_NAME = /^[A-Za-z_$][\w$]*$/;
const MAX_DESCRIPTION_LENGTH = 200;

/**
 * The `output` contract of a scenario: a mapping of field names (JavaScript identifiers) to their
 * descriptions (non-empty, at most 200 characters), in the eval file's order, with a `result`
 * field. `none` when the scenario declares no contract.
 */
function parseOutput(output: unknown, where: string): Checked<Option<Record<string, string>>> {
  if (output === undefined) return pass(Option.none<Record<string, string>>());
  if (!isRecord(output)) {
    return fail(`${where}: "output" must be a mapping of field names to descriptions`);
  }

  const fields = Object.entries(output).map(([name, description]) =>
    all<{ name: string; description: string }>({
      name: check(
        FIELD_NAME.test(name),
        name,
        () => `${where}: "output.${name}" must be a JavaScript identifier`,
      ),
      description: check(
        isNonEmptyString(description) && description.length <= MAX_DESCRIPTION_LENGTH,
        description as string,
        () =>
          `${where}: "output.${name}" must be a non-empty string of at most ` +
          `${MAX_DESCRIPTION_LENGTH} characters`,
      ),
    }).map((field) => [field.name, field.description] as const),
  );

  return sequenceValidate(fields)
    .map((entries) => Object.fromEntries(entries))
    .bind((contract) =>
      check(
        'result' in contract,
        Option.some(contract),
        () => `${where}: "output" must have a "result" field`,
      ),
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
