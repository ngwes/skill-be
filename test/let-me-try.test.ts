import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AdapterError, type Adapter, type AdapterContext } from '../src/adapters/index.js';
import { DEFAULT_WITH_SKILL_TEMPLATE } from '../src/config.js';
import {
  failedCalls,
  letMeTry,
  renderJson,
  renderText,
  type TryDeps,
  type TryRequest,
} from '../src/let-me-try.js';
import { ConfigError } from '../src/types.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'skill-be-try-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const SKILL_TEXT = '# Option\n\nUse `Option.from(value)` for a value that may be missing.\n';
const TASK = 'Read the port from the environment, 8080 when it is not set.';

/** `skills/option/SKILL.md` under the temp root; its folder. */
async function writeSkill(text = SKILL_TEXT): Promise<string> {
  const dir = path.join(root, 'skills', 'option');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), text);
  return dir;
}

function request(skillDir: string, overrides: Partial<TryRequest> = {}): TryRequest {
  return {
    skillDir,
    settings: { adapter: 'fake', id: 'fake-model' },
    prompt: TASK,
    reps: 1,
    timeoutSeconds: 120,
    cwd: root,
    ...overrides,
  };
}

type Call = { prompt: string; ctx: AdapterContext };

/** An adapter that records its calls and answers with `answer(prompt)`. */
function recording(answer: (prompt: string) => string | Promise<string> = (p) => `ANSWER<${p}>`) {
  const calls: Call[] = [];
  const adapter: Adapter = async (prompt, ctx) => {
    calls.push({ prompt, ctx });
    return answer(prompt);
  };
  return { calls, adapter };
}

const deps = (adapter: Adapter): TryDeps => ({ adapterFor: async () => adapter, log: () => {} });

const isWithSkill = (prompt: string): boolean => prompt.includes('--- LIBRARY DOCS ---');

describe('letMeTry', () => {
  it('sends the task alone, and the task in the default template with SKILL.md', async () => {
    const dir = await writeSkill();
    const { calls, adapter } = recording();

    const tried = await letMeTry(request(dir), deps(adapter));

    const prompts = calls.map((call) => call.prompt);
    expect(prompts).toHaveLength(2);
    expect(prompts).toContain(TASK);
    const expected = DEFAULT_WITH_SKILL_TEMPLATE.replace('{{skill}}', SKILL_TEXT).replace(
      '{{task}}',
      TASK,
    );
    expect(prompts).toContain(expected);
    expect(expected).toContain(`--- LIBRARY DOCS ---\n${SKILL_TEXT}\n--- END LIBRARY DOCS ---`);
    expect(expected.endsWith(`Task: ${TASK}`)).toBe(true);
    expect(tried.baseline).toEqual([{ answer: `ANSWER<${TASK}>` }]);
    expect(tried.withSkill).toEqual([{ answer: `ANSWER<${expected}>` }]);
    expect(failedCalls(tried)).toBe(0);
  });

  it('reads SKILL.md as run does, without its byte order mark', async () => {
    const dir = await writeSkill(`﻿${SKILL_TEXT}`);
    const { calls, adapter } = recording();

    await letMeTry(request(dir), deps(adapter));

    const withSkill = calls.map((call) => call.prompt).find(isWithSkill) as string;
    expect(withSkill).toContain(`--- LIBRARY DOCS ---\n${SKILL_TEXT}`);
    expect(withSkill).not.toContain('﻿');
  });

  it('calls the adapter with the settings, the timeout and the working directory', async () => {
    const dir = await writeSkill();
    const { calls, adapter } = recording();
    const settings = { adapter: 'pi-cli', id: 'claude-sonnet-5-5', provider: 'anthropic' };
    let resolved: unknown;

    await letMeTry(request(dir, { settings, timeoutSeconds: 30 }), {
      adapterFor: async (asked) => {
        resolved = asked;
        return adapter;
      },
      log: () => {},
    });

    expect(resolved).toEqual(settings);
    for (const call of calls) {
      expect(call.ctx).toEqual({ settings, timeoutMs: 30_000, cwd: root });
    }
  });

  it('records a failed call as its error and keeps the other answers', async () => {
    const dir = await writeSkill();
    const { adapter } = recording((prompt) => {
      if (isWithSkill(prompt)) throw new AdapterError('fake (m) timed out after 120s', 'timeout');
      return 'the baseline answer';
    });

    const tried = await letMeTry(request(dir), deps(adapter));

    expect(tried.baseline).toEqual([{ answer: 'the baseline answer' }]);
    expect(tried.withSkill).toEqual([{ error: 'fake (m) timed out after 120s' }]);
    expect(failedCalls(tried)).toBe(1);
  });

  it.each([
    ['a CLI that cannot start', new AdapterError('fake could not start: ENOENT', 'spawn')],
    ['a config error', new ConfigError('the fake adapter needs a "provider" setting')],
  ])('rejects on %s instead of recording it', async (_, error) => {
    const dir = await writeSkill();
    const adapter: Adapter = async () => {
      throw error;
    };

    await expect(letMeTry(request(dir), deps(adapter))).rejects.toBe(error);
  });

  it('is a config error when the folder has no SKILL.md, before any call', async () => {
    const dir = path.join(root, 'skills', 'empty');
    await mkdir(dir, { recursive: true });
    const { calls, adapter } = recording();

    const attempt = letMeTry(request(dir), deps(adapter));

    await expect(attempt).rejects.toThrow(ConfigError);
    await expect(attempt).rejects.toThrow(path.join(dir, 'SKILL.md'));
    expect(calls).toHaveLength(0);
  });

  it('makes reps answers per arm, in rep order', async () => {
    const dir = await writeSkill();
    let n = 0;
    const { calls, adapter } = recording((prompt) => `${isWithSkill(prompt) ? 'S' : 'B'}${++n}`);

    const tried = await letMeTry(request(dir, { reps: 3 }), deps(adapter));

    expect(calls).toHaveLength(6);
    expect(tried.baseline).toHaveLength(3);
    expect(tried.withSkill).toHaveLength(3);
    const order = (answers: typeof tried.baseline): number[] =>
      answers.map((a) => Number(('answer' in a ? a.answer : '').slice(1)));
    for (const arm of [tried.baseline, tried.withSkill]) {
      expect(order(arm)).toEqual([...order(arm)].sort((a, b) => a - b));
    }
  });

  it('runs the two arms side by side, never more than two calls at once', async () => {
    const dir = await writeSkill();
    let active = 0;
    let most = 0;
    const adapter: Adapter = async (prompt) => {
      active++;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return prompt;
    };

    await letMeTry(request(dir, { reps: 3 }), deps(adapter));

    expect(most).toBe(2);
  });

  it('resolves the adapter by name against the working directory', async () => {
    const dir = await writeSkill();
    await writeFile(
      path.join(root, 'echo-adapter.mjs'),
      'export default async (prompt, ctx) => `${ctx.settings.id}:${prompt}`;\n',
    );

    const tried = await letMeTry(
      request(dir, { settings: { adapter: './echo-adapter.mjs', id: 'm' } }),
      { log: () => {} },
    );

    expect(tried.baseline).toEqual([{ answer: `m:${TASK}` }]);
  });

  it('is a config error for an unknown adapter', async () => {
    const dir = await writeSkill();

    await expect(
      letMeTry(request(dir, { settings: { adapter: 'no-such-adapter', id: 'm' } }), {
        log: () => {},
      }),
    ).rejects.toThrow(ConfigError);
  });

  it('logs a line per call', async () => {
    const dir = await writeSkill();
    const lines: string[] = [];
    const { adapter } = recording();

    await letMeTry(request(dir), { adapterFor: async () => adapter, log: (l) => lines.push(l) });

    expect(lines.some((line) => /baseline/.test(line))).toBe(true);
    expect(lines.some((line) => /with skill/.test(line))).toBe(true);
  });
});

describe('renderText', () => {
  const tried = {
    adapter: 'claude-cli',
    model: 'claude-sonnet-5-5',
    provider: null,
    skill: path.join(tmpdir(), 'skills', 'option', 'SKILL.md'),
    prompt: TASK,
    baseline: [{ answer: 'without the skill\n' }],
    withSkill: [{ answer: 'with the skill' }],
  };
  const show = (file: string): string => `shown/${path.basename(file)}`;

  it('prints a header, then a section per arm', () => {
    expect(renderText(tried, show)).toBe(
      [
        'skill-be let-me-try: claude-cli (claude-sonnet-5-5), skill option (shown/SKILL.md)',
        '',
        '=== baseline ===',
        'without the skill',
        '',
        '=== with skill ===',
        'with the skill',
        '',
      ].join('\n'),
    );
  });

  it('numbers the sections with reps, baselines first', () => {
    const text = renderText(
      {
        ...tried,
        baseline: [{ answer: 'b1' }, { answer: 'b2' }],
        withSkill: [{ answer: 's1' }, { answer: 's2' }],
      },
      show,
    );

    expect(text).toContain(
      '=== baseline 1/2 ===\nb1\n\n=== baseline 2/2 ===\nb2\n\n' +
        '=== with skill 1/2 ===\ns1\n\n=== with skill 2/2 ===\ns2\n',
    );
  });

  it('puts a failed call\'s error in its section', () => {
    const text = renderText({ ...tried, withSkill: [{ error: 'claude-cli timed out' }] }, show);

    expect(text).toContain('=== with skill ===\n[ERROR: claude-cli timed out]\n');
    expect(text).toContain('=== baseline ===\nwithout the skill\n');
  });

  it('names the provider when there is one', () => {
    const text = renderText({ ...tried, adapter: 'pi-cli', provider: 'anthropic' }, show);

    expect(text.split('\n')[0]).toBe(
      'skill-be let-me-try: pi-cli (claude-sonnet-5-5, provider anthropic), skill option ' +
        '(shown/SKILL.md)',
    );
  });
});

describe('renderJson', () => {
  it('writes the call, the prompt and each arm\'s answers or errors', () => {
    const tried = {
      adapter: 'claude-cli',
      model: 'm',
      provider: null,
      skill: '/skills/option/SKILL.md',
      prompt: TASK,
      baseline: [{ answer: 'b' }],
      withSkill: [{ error: 'boom' }],
    };

    const json = renderJson(tried);

    expect(json.endsWith('}\n')).toBe(true);
    expect(JSON.parse(json)).toEqual(tried);
  });
});
