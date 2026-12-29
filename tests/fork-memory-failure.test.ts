import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lookupFailure } from '../src/fork/memory/failure.js';
import { runPipeline } from '../src/fork/memory/pipeline.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
import { makeFact, type Observation } from '../src/fork/memory/facts.js';
import { withDb } from '../src/fork/memory/db.js';
import { appendFact } from '../src/fork/memory/journal.js';

let home: string;
let scope: MemoryScope;
const identity = { provider: 'claude' as const, sessionId: 'session' };
const failed = {
  kind: 'exit' as const,
  exitCode: 1,
  errorKey: 'TS1234',
  path: 'test.js',
  revision: '123abcd',
};
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gliary-failure-')));
  vi.stubEnv('HOME', home);
  const root = join(home, 'project');
  mkdirSync(root);
  writeFileSync(join(root, 'test.js'), 'abc');
  writeFileSync(join(root, 'unrelated.js'), 'abc');
  scope = resolveScope(root, identity)!;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function event(eventId: string, observation: Observation = failed) {
  return {
    eventId,
    observation,
    scope,
    identity,
    subjects: ['test.js', 'TS1234'],
  };
}

function record(id: string, observation: Observation, age = 1000) {
  const now = Date.now() - age;
  const fact = makeFact(scope, id, now, observation)!;
  expect(
    withDb(scope, Date.now() + 1000, (db) => appendFact(db, scope, fact, now)),
  ).toBeTruthy();
}

it('uses journal evidence after restart with no index, excluding this execution and its replay', async () => {
  record('previous', failed);
  const { stdout: text } = await promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import {runPipeline} from './src/fork/memory/pipeline.ts';
    import {lookupFailure} from './src/fork/memory/failure.ts';
    const result = await runPipeline({event:JSON.parse(process.argv[1]),deadline:Date.now()+3000,bytes:2048,extensions:[lookupFailure]});
    process.stdout.write(result.text);
    result.ack();
  `,
      JSON.stringify(event('next')),
    ],
    { encoding: 'utf8' },
  );
  expect(text.match(/TS1234/g)).toHaveLength(1);
  expect(text).not.toMatch(/lat history|fixed|because/i);
  const replay = () =>
    runPipeline({
      event: event('next'),
      deadline: Date.now() + 2000,
      bytes: 2048,
      extensions: [lookupFailure],
    });
  expect((await replay()).text).toBe('');
  rmSync(join(scope.dir, 'working.db'));
  expect((await replay()).text).toBe('');
}, 30000);

it('requires a matching subject and known failure, and dates subsequent passes separately', async () => {
  record('wrong', { ...failed, errorKey: 'TS12' }, 4000);
  record('unrelated', { ...failed, path: 'unrelated.js' }, 3000);
  record('prior', failed, 2000);
  record('passed', {
    kind: 'exit',
    exitCode: 0,
    path: 'test.js',
    revision: failed.revision,
  });
  const lookup = (observation: Observation) =>
    lookupFailure({
      scope,
      event: event('current', observation),
      deadline: Date.now() + 2000,
    });
  expect(lookup({ ...failed, exitCode: null })).toEqual([]);
  expect(lookup({ ...failed, exitCode: 0 })).toEqual([]);
  expect(lookup({ ...failed, errorKey: 'E404' })).toEqual([]);
  const matches = lookup(failed);
  expect(matches.map((item) => 'fact' in item && item.fact.eventId)).toEqual([
    'prior',
    'passed',
  ]);
  const result = await runPipeline({
    event: event('current'),
    bytes: 2048,
    deadline: Date.now() + 2000,
    extensions: [lookupFailure],
  });
  expect(result.text).toContain('TS1234');
  expect(result.text).not.toMatch(/resolved|fix|because|lat history/i);
});

it('ignores expired journal rows even when their scope and error match', () => {
  record('stale', failed, 2 * 86400_000);
  expect(
    lookupFailure({
      scope,
      event: event('current'),
      deadline: Date.now() + 2000,
    }),
  ).toEqual([]);
});

it('adds a private expansion reference only after explicit indexing, and drops it on revocation', async () => {
  const { enableHistory, disableHistory } =
    await import('../src/fork/memory/consent.js');
  const { searchHistory, readHistory } =
    await import('../src/fork/memory/catalog.js');
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
  const dir = join(
    home,
    '.claude',
    'projects',
    scope.root.replace(/[^a-zA-Z0-9]/g, '-'),
  );
  mkdirSync(dir, { recursive: true });
  const row = (type: string, content: object) =>
    JSON.stringify({
      type,
      cwd: scope.root,
      sessionId: identity.sessionId,
      timestamp: new Date(Date.now() - 5000).toISOString(),
      message: { role: type, content: [content] },
    });
  writeFileSync(
    join(dir, 'session.jsonl'),
    [
      row('assistant', {
        type: 'tool_use',
        id: 'indexed',
        name: 'Bash',
        input: { command: 'node test.js' },
      }),
      row('user', {
        type: 'tool_result',
        tool_use_id: 'indexed',
        is_error: true,
        content: 'Exit code 1\nerror TS1234 SECRET',
      }),
    ].join('\n') + '\n',
  );
  const lookup = () =>
    lookupFailure({
      scope,
      event: event('current'),
      deadline: Date.now() + 2000,
    });
  expect(lookup()).toEqual([]);
  enableHistory(scope, 'claude');
  expect(lookup()).toEqual([]);
  const { hits, sources } = searchHistory(scope, {
    source: 'claude',
    error: 'TS1234',
  });
  expect(hits, JSON.stringify(sources)).toHaveLength(1);
  record('indexed', failed);
  expect(lookup()).toHaveLength(1);
  rmSync(join(scope.dir, 'working.db'));
  const result = await runPipeline({
    event: event('current'),
    deadline: Date.now() + 2000,
    bytes: 2048,
    extensions: [lookupFailure],
  });
  expect(result.text).toContain('lat history read ' + hits[0].id);
  expect(result.text).not.toContain('SECRET');
  expect(readHistory(scope, hits[0].id).hits).toHaveLength(1);
  result.ack();
  disableHistory(scope, 'claude');
  expect(lookup()).toEqual([]);
});
