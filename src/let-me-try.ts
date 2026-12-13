/**
 * `skill-be let-me-try`: one prompt sent to one model twice, alone (baseline) and with a skill,
 * and both answers as they came back. Nothing is graded and nothing is written under the results
 * directory: it is a quick look, not a benchmark.
 */

import path from 'node:path';
import { Option, TryAsync } from '@ngwes/mini-fp';
import { isConfigProblem, resolveAdapter, type Adapter } from './adapters/index.js';
import { armPrompts } from './code-tests/contract.js';
import { DEFAULT_WITH_SKILL_TEMPLATE } from './config.js';
import { createLimiter } from './limiter.js';
import { readIfPresent } from './suite.js';
import { ConfigError, type AdapterSettings, type Scenario } from './types.js';

export type TryRequest = {
  /** Absolute path of the folder holding the `SKILL.md`. */
  skillDir: string;
  settings: AdapterSettings;
  /** The task, sent as it is: the baseline prompt. */
  prompt: string;
  /** Answers per arm. */
  reps: number;
  timeoutSeconds: number;
  /** The working directory: adapter module paths resolve against it, and adapters receive it. */
  cwd: string;
};

export type TryDeps = {
  /** Resolves the adapter; `resolveAdapter` against the working directory by default. */
  adapterFor?: (settings: AdapterSettings) => Promise<Adapter>;
  /** Receives one progress line at a time; stderr by default. */
  log?: (line: string) => void;
};

/** What one call gave: the model's answer, or why there is none. */
export type Answer = { answer: string } | { error: string };

/** The `--json` output, as it is written. */
export type Tried = {
  adapter: string;
  model: string;
  provider: string | null;
  /** Absolute path of the `SKILL.md`. */
  skill: string;
  prompt: string;
  /** One per rep, in rep order. */
  baseline: Answer[];
  withSkill: Answer[];
};

/**
 * Two calls at once is enough for the arms of one rep to run side by side, without loading a
 * CLI's rate limit with every rep at once.
 */
const CONCURRENCY = 2;

/**
 * Sends `reps` baseline and `reps` with-skill calls: the prompts `run` sends for a scenario with
 * this task and no output contract, with the default template. A call that fails is recorded as
 * its error. A `ConfigError`, or a CLI that cannot start, rejects instead: it says nothing about
 * the skill (see `isConfigProblem`).
 *
 * @throws ConfigError, before any call, when the folder has no `SKILL.md` or the adapter is
 * unknown.
 */
export async function letMeTry(request: TryRequest, deps: TryDeps = {}): Promise<Tried> {
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const adapterFor =
    deps.adapterFor ??
    ((settings: AdapterSettings) => resolveAdapter(settings.adapter, request.cwd));
  const { settings, reps } = request;

  const skillPath = path.join(request.skillDir, 'SKILL.md');
  const skillText = (await readIfPresent(skillPath)).match(
    (text) => text,
    () => {
      throw new ConfigError(`no SKILL.md in the skill folder: ${skillPath} does not exist`);
    },
  );
  const adapter = await adapterFor(settings);

  const scenario: Scenario = {
    id: 'let-me-try',
    critical: false,
    prompt: request.prompt,
    criteria: [],
    output: null,
    tests: [],
  };
  const prompts = armPrompts(DEFAULT_WITH_SKILL_TEMPLATE, skillText, scenario);

  const limit = createLimiter(CONCURRENCY);
  const timeoutMs = request.timeoutSeconds * 1000;
  const call = (prompt: string, label: string): Promise<Answer> => {
    const t0 = Date.now();
    return TryAsync.runAsync(() =>
      limit(() => adapter(prompt, { settings, timeoutMs, cwd: request.cwd })),
    ).match<Answer>(
      (answer) => {
        log(`  ${label}: answered (${seconds(Date.now() - t0)})`);
        return { answer };
      },
      (error) => {
        if (isConfigProblem(error)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        log(`  ${label}: failed — ${message}`);
        return { error: message };
      },
    );
  };

  log(
    `let-me-try: ${reps * 2} call(s) to ${settings.adapter} (${settings.id}), ` +
      `skill ${skillName(skillPath)}`,
  );
  // Rep by rep, both arms each time, so the limiter runs the two arms of a rep side by side.
  const pairs = Array.from({ length: reps }, (_, r) => [
    call(prompts.baseline, sectionName('baseline', r, reps)),
    call(prompts.withSkill, sectionName('with skill', r, reps)),
  ]);
  const answers = await Promise.all(pairs.map((pair) => Promise.all(pair)));

  return {
    adapter: settings.adapter,
    model: settings.id,
    provider: typeof settings.provider === 'string' ? settings.provider : null,
    skill: skillPath,
    prompt: request.prompt,
    baseline: answers.map(([baseline]) => baseline as Answer),
    withSkill: answers.map(([, withSkill]) => withSkill as Answer),
  };
}

/** How many calls gave no answer. */
export function failedCalls(tried: Tried): number {
  return [...tried.baseline, ...tried.withSkill].filter((answer) => 'error' in answer).length;
}

/**
 * The answers as text: a header naming the call, then a section per arm and rep, every baseline
 * first. A failed call's section holds `[ERROR: <why>]`, as `run`'s output files do.
 */
export function renderText(tried: Tried, show: (file: string) => string): string {
  const model = Option.from(tried.provider).match(
    (provider) => `${tried.model}, provider ${provider}`,
    () => tried.model,
  );
  const header =
    `skill-be let-me-try: ${tried.adapter} (${model}), ` +
    `skill ${skillName(tried.skill)} (${show(tried.skill)})`;
  const sections = (arm: string, answers: Answer[]): string[] =>
    answers.map((answer, r) => {
      const body =
        'answer' in answer ? answer.answer.replace(/\s+$/, '') : `[ERROR: ${answer.error}]`;
      return `=== ${sectionName(arm, r, answers.length)} ===\n${body}\n`;
    });
  return [
    `${header}\n`,
    ...sections('baseline', tried.baseline),
    ...sections('with skill', tried.withSkill),
  ].join('\n');
}

export function renderJson(tried: Tried): string {
  return `${JSON.stringify(tried, null, 2)}\n`;
}

/** `baseline` with one rep, `baseline 2/3` with several. */
function sectionName(arm: string, rep: number, reps: number): string {
  return reps === 1 ? arm : `${arm} ${rep + 1}/${reps}`;
}

/** The skill's name: its folder's. */
function skillName(skillPath: string): string {
  return path.basename(path.dirname(skillPath));
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}
