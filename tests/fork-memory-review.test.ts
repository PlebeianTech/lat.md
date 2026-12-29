import { spawn, execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import * as impact from '../src/cli/impact.js';
import * as callers from '../src/knowledge/callers.js';
import { registerReviewCommand } from '../src/cli/fork-review.js';
import { lookupReview } from '../src/fork/memory/review.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
import { rmDirBestEffort } from './util.js';
let home: string, scope: MemoryScope;
const target = 'a.ts#go';
const deadline = () => Date.now() + 15000;
function fixture(name: string) {
  const root = join(home, name);
  mkdirSync(join(root, 'lat.md'), { recursive: true });
  writeFileSync(join(root, 'a.ts'), 'export function go() {}');
  writeFileSync(
    join(root, 'lat.md/rule.md'),
    '# Rule\n\nPrivate excerpt [[a.ts#go]]',
  );
  return resolveScope(root)!;
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'review-'));
  vi.stubEnv('HOME', home);
  scope = fixture('one');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmDirBestEffort(home);
});
it('calls loadImpactIndex only once across five concurrent cold reviews', async () => {
  const log = join(home, 'builds');
  const barrier = join(home, 'barrier');
  const jobs = Array.from(
    { length: 5 },
    (_, i) =>
      new Promise<string>((resolve, reject) => {
        const script = `
 import './src/cli/impact.ts';
 import {lookupReview} from './src/fork/memory/review.ts';
 import {appendFileSync,existsSync,writeFileSync} from 'node:fs';
 import {setTimeout as sleep} from 'node:timers/promises';
 writeFileSync('${barrier}${i}','');
 while(!existsSync('${barrier}')) await sleep(10);
 const result=await lookupReview(${JSON.stringify(scope)},'${target}',Date.now()+15000,()=>appendFileSync('${log}','build\\n'));
 console.log(JSON.stringify(result));`;
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', script],
          { timeout: 50000 },
        );
        let out = '',
          err = '';
        child.stdout.on('data', (c) => (out += c));
        child.stderr.on('data', (c) => (err += c));
        child.on('exit', (code) =>
          code === 0 ? resolve(out) : reject(new Error(err)),
        );
      }),
  );
  const until = Date.now() + 30000;
  while (Date.now() < until && !jobs.every((_, i) => existsSync(barrier + i)))
    await sleep(10);
  writeFileSync(barrier, '');
  const results = await Promise.all(jobs);
  expect(readFileSync(log, 'utf8')).toBe('build\n');
  expect(new Set(results).size).toBe(1);
  expect(results[0]).toContain('lat.md/rule#Rule');
  expect(results[0]).not.toContain('Private excerpt');
}, 60000);
it('drops a build when the working tree changes under the owner', async () => {
  const edit = () =>
    writeFileSync(
      join(scope.root, 'lat.md/rule.md'),
      '# Changed\n\n[[a.ts#go]]',
    );
  expect(await lookupReview(scope, target, deadline(), edit)).toBeUndefined();
  const build = vi.fn();
  expect(
    (await lookupReview(scope, target, deadline(), build))?.direct[0].section
      .id,
  ).toBe('lat.md/rule#Changed');
  await lookupReview(scope, target, deadline(), build);
  await lookupReview(fixture('two'), target, deadline(), build);
  expect(build).toHaveBeenCalledTimes(2);
});
it('skips work after deadline and does not cache build failures', async () => {
  const build = vi.fn();
  expect(
    await lookupReview(scope, target, Date.now() - 1, build),
  ).toBeUndefined();
  expect(build).not.toHaveBeenCalled();
  expect(
    await lookupReview(scope, target, deadline(), () => {
      throw new Error('failure');
    }),
  ).toBeUndefined();
  expect(await lookupReview(scope, target, deadline(), build)).toBeDefined();
  expect(build).toHaveBeenCalledOnce();
});
it('separates the callers option while reusing the plain review', async () => {
  const build = vi.fn();
  await lookupReview(scope, target, deadline(), build);
  await lookupReview(scope, target, deadline(), build, true);
  await lookupReview(scope, target, deadline(), build);
  expect(build).toHaveBeenCalledTimes(2);
});
it('shares the explicit CLI lookup and keeps excerpts out of storage', async () => {
  const run = (home: string) =>
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'src/cli/index.ts',
        '--dir',
        scope.root,
        'review',
        target,
      ],
      { env: { ...process.env, HOME: home }, encoding: 'utf8' },
    );
  const output = run(home);
  expect(output).toContain('Private excerpt');
  const build = vi.fn();
  expect(await lookupReview(scope, target, deadline(), build)).toBeDefined();
  expect(build).not.toHaveBeenCalled();
  expect(
    readFileSync(join(scope.dir, 'working.db')).includes('Private excerpt'),
  ).toBe(false);
  expect(run(scope.root)).toEqual(output);
}, 60000);

it('loads one graph on a cold caller review and asks again on a warm hit', async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  writeFileSync(join(scope.root, 'b.ts'), 'export function start() {}');
  writeFileSync(
    join(scope.root, 'lat.md/caller.md'),
    '# Caller\n\n[[b.ts#start]]',
  );
  const loads = vi.spyOn(impact, 'loadImpactIndex');
  const provider = vi.spyOn(callers, 'lookupCallers').mockResolvedValue({
    status: 'ok',
    callers: new Map([[target, [{ file: 'b.ts', name: 'start', line: 1 }]]]),
  });
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  async function review() {
    const program = new Command().option('--dir <path>');
    registerReviewCommand(program);
    await program.parseAsync(
      ['--dir', scope.root, 'review', target, '--callers'],
      { from: 'user' },
    );
    return out.mock.calls.at(-1)![0];
  }
  expect(await review()).toContain('[via caller]');
  expect(loads).toHaveBeenCalledOnce();
  provider.mockResolvedValueOnce({ status: 'ok', callers: new Map() });
  expect(await review()).toContain('No callers reported');
  expect(loads).toHaveBeenCalledOnce();
  expect(await review()).toContain('[via caller]');
  expect(loads).toHaveBeenCalledTimes(2);
  expect(provider).toHaveBeenCalledTimes(3);
});

it.each([
  ['a.ts#absent', 'no matching symbol'],
  ['a.ts#App#start', 'ambiguous symbol'],
])('loads a single graph for cold review of %s', async (query, message) => {
  writeFileSync(
    join(scope.root, 'a.ts'),
    'class App { get start() { return 1; } set start(v:number) {} }',
  );
  const loads = vi.spyOn(impact, 'loadImpactIndex');
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('exit');
  });
  try {
    const program = new Command().option('--dir <path>');
    registerReviewCommand(program);
    await expect(
      program.parseAsync(['--dir', scope.root, 'review', query], {
        from: 'user',
      }),
    ).rejects.toThrow('exit');
    expect(error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(loads).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
  }
});

it('reloads a cold review graph if the documents change during a build', async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const load = impact.loadImpactIndex;
  const loads = vi
    .spyOn(impact, 'loadImpactIndex')
    .mockImplementationOnce(async (...args) => {
      const index = await load(...args);
      writeFileSync(
        join(scope.root, 'lat.md/rule.md'),
        '# New rule\n\n[[a.ts#go]]',
      );
      return index;
    });
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const program = new Command().option('--dir <path>');
  registerReviewCommand(program);
  await program.parseAsync(['--dir', scope.root, 'review', target], {
    from: 'user',
  });
  expect(out).toHaveBeenCalledWith(
    expect.stringContaining('lat.md/rule#New rule'),
  );
  expect(loads).toHaveBeenCalledTimes(2);
});
