import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { withDb } from '../src/fork/memory/db.js';
import { expandSubjects } from '../src/fork/memory/links.js';
import { autoReview } from '../src/fork/memory/auto-review.js';
import {
  buildReadReviewAdvice,
  reviewAdviceForPostToolUse,
} from '../src/fork/read-review-advice.js';
import { runPipeline } from '../src/fork/memory/pipeline.js';
import { resolveScope } from '../src/fork/memory/scope.js';
import { rmDirBestEffort } from './util.js';

let root: string, home: string;
const target = 'a.ts#App#go';
const write = (file: string, text: string) =>
  writeFileSync(join(root, file), text);
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'auto-'));
  vi.stubEnv('HOME', home);
  root = join(home, 'repo');
  mkdirSync(join(root, 'lat.md/tests'), { recursive: true });
  write('a.ts', 'class App {\n go() {}\n stop() {}\n}');
  write('lat.md/rule.md', '# Rule\n\nPrivate excerpt [[a.ts#App#go]]');
  write('lat.md/tests/in.md', '# Tests\n\n[[rule#Rule]]');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmDirBestEffort(home);
});
function input(childId = 'child') {
  const identity = { provider: 'claude' as const, sessionId: 'test', childId };
  const scope = resolveScope(root, identity)!;
  const read = {
    cwd: root,
    filePath: join(root, 'a.ts'),
    firstLine: 2,
    lineCount: 1,
    sessionId: 'test',
  };
  return {
    scope,
    event: { scope, identity, read, subjects: ['a.ts'], eventId: 'read' },
    deadline: Date.now() + 5000,
  };
}
async function read(childId?: string) {
  const result = await runPipeline({
    ...input(childId),
    bytes: 2000,
    extensions: [autoReview],
  });
  result.ack();
  return result.text;
}
it('delivers nested references independently per recipient and revision after a manual hint', async () => {
  const { event } = input();
  expect(await buildReadReviewAdvice(event.read)).toContain(target);
  expect(await buildReadReviewAdvice(event.read)).toBeNull();
  const evidence = await autoReview(input());
  expect(evidence).toContainEqual(
    expect.objectContaining({
      target,
      section: 'lat.md/rule#Rule',
      path: 'lat.md/rule.md',
      line: 1,
      test: false,
    }),
  );
  const text = await read();
  expect(text).toContain('lat review "a.ts#App#go"');
  expect(text).toContain('lat.md/tests/in#Tests');
  expect(text).not.toContain('Private excerpt');
  expect(await read()).toBe('');
  expect(await read('sibling')).toContain('lat.md/rule#Rule');
  write('lat.md/rule.md', '# Changed\n\n[[a.ts#App#go]]');
  expect(await read()).toContain('lat.md/rule#Changed');
});
it('skips expired lookups, ambiguous accessors and unsupported reads', async () => {
  const request = input();
  expect(await autoReview({ ...request, deadline: Date.now() - 1 })).toEqual(
    [],
  );
  expect(
    await autoReview({
      ...request,
      event: { ...request.event, read: undefined },
    }),
  ).toEqual([]);
  write('a.ts', 'class App {\n get go() {return 1}\n set go(n:number) {}\n}');
  expect(await autoReview(request)).toEqual([]);
  expect(await buildReadReviewAdvice(request.event.read)).toBeNull();
  expect(
    await reviewAdviceForPostToolUse(
      {
        tool_name: 'Bash',
        tool_input: { path: 'a.ts' },
        cwd: root,
        session_id: 'test',
      },
      'codex',
    ),
  ).toBeNull();
});
it('returns by the extension deadline when a provider stalls', async () => {
  const review = await import('../src/fork/memory/review.js');
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const lookup = vi.spyOn(review, 'lookupReview').mockImplementation(() => {
    started();
    return new Promise(() => {});
  });
  const request = input();
  try {
    await buildReadReviewAdvice(request.event.read);
    vi.useFakeTimers();
    const pending = autoReview({ ...request, deadline: Date.now() + 100 });
    await entered;
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toEqual([]);
    expect(lookup).toHaveBeenCalledOnce();
  } finally {
    lookup.mockRestore();
    vi.useRealTimers();
  }
});

it('never launches a slow graph scanner on a cold short hook', () => {
  const marker = join(home, 'started');
  writeFileSync(
    join(home, 'rg'),
    '#!/bin/sh\ntouch "$HOME/started"\nexec sleep 1\n',
    { mode: 0o755 },
  );
  const script = `
    import {autoReview} from './src/fork/memory/auto-review.ts';
    import {readReviewTarget} from './src/fork/read-review-advice.ts';
    import './src/cli/impact.ts';
    const request = ${JSON.stringify(input())};
    if (!await readReviewTarget(request.event.read)) throw Error('missing target');
    console.log(JSON.stringify(await autoReview({...request, deadline: Date.now()+400})));
  `;
  const output = execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        _LAT_DISABLE_RG: '',
        HOME: home,
        PATH: home + ':' + process.env.PATH,
      },
    },
  );
  expect(existsSync(marker)).toBe(false);
  expect(JSON.parse(output)).toContainEqual(
    expect.objectContaining({ section: 'lat.md/rule#Rule' }),
  );
}, 20000);

it('keeps document-only results separate from a full review of source comments', async () => {
  const { lookupReview } = await import('../src/fork/memory/review.js');
  write('a.ts', 'class App {\n go() {\n  // @lat: [[notes#Notes]]\n }\n}');
  write('lat.md/notes.md', '# Notes');
  const { scope } = input();
  const build = vi.fn();
  const short = () => lookupReview(scope, target, Date.now() + 400, build);
  expect((await short())?.direct.map((x) => x.section.id)).toEqual([
    'lat.md/rule#Rule',
  ]);
  expect((await short())?.specs[0].section.id).toBe('lat.md/tests/in#Tests');
  expect(build).toHaveBeenCalledOnce();
  const full = await lookupReview(scope, target, Date.now() + 5000, build);
  expect(full?.direct.map((x) => x.section.id)).toContain('lat.md/notes#Notes');
  expect(await short()).toEqual(full);
  expect(build).toHaveBeenCalledTimes(2);
});

it('reuses only the current provider or explicit CLI review on short hooks', async () => {
  const { lookupReview } = await import('../src/fork/memory/review.js');
  const request = input();
  const short = () => autoReview({ ...request, deadline: Date.now() + 400 });
  // Beyond the hook's discovery budget, only an authorized cache hit can match.
  write('lat.md/large.md', '# Large\n\n' + 'z'.repeat(40 * 1024));
  await lookupReview(
    resolveScope(root, { provider: 'codex' })!,
    target,
    Date.now() + 5000,
  );
  const related = () =>
    withDb(request.scope, Date.now() + 1000, (db) =>
      expandSubjects(db, request.scope, ['a.ts'], 5, Date.now() + 1000),
    );
  expect(await short()).toEqual([]);
  expect(related()).toEqual(['a.ts']);
  await lookupReview(resolveScope(root)!, target, Date.now() + 5000);
  expect(related()).toContain('lat.md/rule#Rule');
  expect(await short()).toContainEqual(
    expect.objectContaining({ section: 'lat.md/rule#Rule' }),
  );
  write('lat.md/rule.md', '# Changed\n\n[[a.ts#App#go]]');
  expect(await short()).toEqual([]);
});
